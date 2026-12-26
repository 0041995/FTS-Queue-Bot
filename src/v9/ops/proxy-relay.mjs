/**
 * v1.13.0 本地代理中继（127.0.0.1 随机端口 → 上游代理 HTTP/HTTPS/SOCKS4/4a/5/5h）。
 *
 * 为什么需要它:
 *   - Chrome 的 --proxy-server 不支持在 URL 里带账号密码，也不支持「有认证的 SOCKS5」(会弹认证框，无头模式不可用)。
 *     本地中继对 Chrome 暴露一个无认证的 http://127.0.0.1:<port>，由中继负责向上游代理做
 *     Basic / RFC1929 / SOCKS4 userid 认证。账号密码永远不进 Chrome 命令行/日志。
 *   - 每个代理出口一个独立中继 + 一个独立浏览器进程：钱包的页面加载、许可 API、扩展请求
 *     全部经同一出口 IP，浏览器 TLS/HTTP2 指纹来自真实 Chrome，Node 侧不伪造任何头部。
 *   - 中继统计 (tunnels/failed/lastError) 用于健康检查与归因日志。
 */
import http from 'node:http';
import net from 'node:net';
import { openTunnelThroughProxy, parseProxyEndpoint, requestViaProxy } from './proxy-transport.mjs';

function splitHostPort(authority) {
  const s = String(authority || '').trim();
  if (!s) return null;
  // IPv6: [::1]:443
  if (s.startsWith('[')) {
    const i = s.indexOf(']');
    if (i < 0) return null;
    const host = s.slice(1, i);
    const rest = s.slice(i + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443;
    return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
  }
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: 443 };
  const host = s.slice(0, i), port = Number(s.slice(i + 1));
  return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}

/**
 * Start a local HTTP proxy relay bound to 127.0.0.1 (random free port by default).
 * @param {{ proxyUrl: string, host?: string, port?: number, timeoutMs?: number }} opts
 * @returns {Promise<{host:string, port:number, url:string, stats:object, close:Function}>}
 */
export async function startLocalRelay({ proxyUrl, host = '127.0.0.1', port = 0, timeoutMs = null } = {}) {
  if (!proxyUrl) throw new Error('startLocalRelay 需要 proxyUrl');
  const parsed = parseProxyEndpoint(proxyUrl);          // fail fast on invalid URL
  const effTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : (parsed.timeoutMs || 20000);
  const stats = { tunnels: 0, active: 0, failed: 0, plainRequests: 0, lastError: null, lastErrorAt: 0, startedAt: Date.now(), label: `${parsed.protocol}://${parsed.host}:${parsed.port}` };
  const sockets = new Set();
  const noteErr = (e) => { stats.failed++; stats.lastError = String((e && (e.code || e.message)) || e).slice(0, 160); stats.lastErrorAt = Date.now(); };

  const server = http.createServer((req, res) => {
    // 直接访问中继本身(非代理请求): 给一个最小健康响应
    if (!/^https?:\/\//i.test(String(req.url || ''))) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    // 明文 HTTP 代理请求(absolute-form): 转给 requestViaProxy
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      stats.plainRequests++;
      try {
        const headers = Object.assign({}, req.headers);
        delete headers['proxy-connection'];
        delete headers['proxy-authorization'];
        const r = await requestViaProxy({ proxyUrl, url: req.url, method: req.method, headers, body: Buffer.concat(chunks), timeoutMs: effTimeout });
        const outHeaders = Object.assign({}, r.headers);
        delete outHeaders['transfer-encoding'];
        delete outHeaders['content-encoding'];
        outHeaders['content-length'] = String(Buffer.byteLength(r.text || ''));
        res.writeHead(r.status || 502, outHeaders);
        res.end(r.text || '');
      } catch (e) {
        noteErr(e);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        try { res.end('relay error'); } catch { /* ignore */ }
      }
    });
  });

  server.on('connect', (req, clientSocket, head) => {
    const target = splitHostPort(req.url);
    if (!target) {
      try { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
      return;
    }
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    clientSocket.on('error', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
    stats.tunnels++;
    stats.active++;
    (async () => {
      let upstream = null;
      try {
        upstream = await openTunnelThroughProxy({ proxyUrl, host: target.host, port: target.port, timeoutMs: effTimeout });
        sockets.add(upstream);
        const cleanup = () => { sockets.delete(upstream); stats.active = Math.max(0, stats.active - 1); };
        upstream.once('close', cleanup);
        upstream.once('error', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
        clientSocket.once('close', () => { try { upstream.destroy(); } catch { /* ignore */ } });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: fts-relay/1.0\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } catch (e) {
        noteErr(e);
        try { upstream && upstream.destroy(); } catch { /* ignore */ }
        try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
        stats.active = Math.max(0, stats.active - 1);
      }
    })();
  });

  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
  server.keepAliveTimeout = 5000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const relayPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    host, port: relayPort, url: `http://${host}:${relayPort}`, stats, proxyLabel: stats.label,
    async close() {
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } setTimeout(resolve, 1500); });
    },
  };
}

/**
 * Health check: can we open a TCP tunnel to host:port through this proxy? Returns { ok, latencyMs, error? }.
 * (不做 TLS 握手/不发送任何业务数据，只验证代理可达、认证通过、能连到目标端口。)
 */
export async function probeProxyTunnel({ proxyUrl, host = 'fatris.fans', port = 443, timeoutMs = 8000 } = {}) {
  const t0 = Date.now();
  try {
    const sock = await openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs });
    try { sock.destroy(); } catch { /* ignore */ }
    return { ok: true, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: String((e && (e.code || e.message)) || e).slice(0, 160) };
  }
}

export { splitHostPort as _splitHostPort };
