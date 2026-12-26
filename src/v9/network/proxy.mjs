import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { FatrisError } from '../errors.mjs';

const PROXY_DEFAULT_PORTS = { http: 80, https: 443, socks4: 1080, socks4a: 1080, socks5: 1080, socks5h: 1080 };

export function parseProxyUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new FatrisError('PROXY_URL_INVALID', '代理 URL 无效'); }
  const protocol = u.protocol.replace(':', '').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROXY_DEFAULT_PORTS, protocol)) throw new FatrisError('PROXY_URL_INVALID', `代理协议不受支持: ${protocol}（支持 http/https/socks4/socks4a/socks5/socks5h）`);
  if (!u.hostname) throw new FatrisError('PROXY_URL_INVALID', '代理 URL 缺少主机');
  const port = u.port ? Number(u.port) : PROXY_DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new FatrisError('PROXY_URL_INVALID', '代理端口无效');
  const username = u.username ? decodeURIComponent(u.username) : null;
  const password = u.password ? decodeURIComponent(u.password) : null;
  // v1.13.0: SOCKS 也允许带认证（本地中继负责认证；Chrome 只连中继）。socks4 只用 userid。
  return {
    raw: String(raw),
    protocol,
    host: u.hostname,
    port,
    username,
    password,
    hasCredentials: Boolean(username !== null || password !== null),
    server: `${protocol.startsWith('socks') ? 'socks5' : 'http'}://${u.hostname}:${port}`,
    label: `${protocol}://${u.hostname}:${port}`,
  };
}

function basicAuth(username, password) {
  return 'Basic ' + Buffer.from(`${username || ''}:${password || ''}`).toString('base64');
}

/** Reachability check for HTTP(S) proxies. SOCKS is accepted without an active check. */
export async function checkProxyReachability(proxyUrl, targetUrl, { timeoutMs = 8000 } = {}) {
  const proxy = parseProxyUrl(proxyUrl);
  let target;
  try { target = new URL(targetUrl); } catch { throw new FatrisError('PROXY_HEALTHCHECK_INVALID', '代理健康检查 URL 无效'); }
  if (proxy.protocol.startsWith('socks')) return { checked: false, ok: null, reason: 'socks-check-unsupported' };
  if (proxy.protocol === 'https') {
    // HTTPS proxies are uncommon for Chrome --proxy-server; we only verify TCP reachability.
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host: proxy.host, port: proxy.port });
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('proxy connect timeout')); }, timeoutMs);
      socket.once('connect', () => { clearTimeout(timer); socket.end(); resolve(); });
      socket.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
    return { checked: true, ok: true, status: null, label: proxy.label };
  }
  if (target.protocol === 'https:') {
    const status = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: proxy.host, port: proxy.port });
      let settled = false;
      let buf = '';
      const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); fn(v); };
      const timer = setTimeout(() => finish(reject, new Error('proxy CONNECT timeout')), timeoutMs);
      socket.once('connect', () => {
        const lines = [`CONNECT ${target.hostname}:${target.port || 443} HTTP/1.1`, `Host: ${target.hostname}:${target.port || 443}`];
        if (proxy.hasCredentials) lines.push(`Proxy-Authorization: ${basicAuth(proxy.username, proxy.password)}`);
        socket.write(lines.join('\r\n') + '\r\n\r\n');
      });
      socket.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        const m = buf.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        if (m) finish(resolve, Number(m[1]));
      });
      socket.once('error', (err) => finish(reject, err));
      socket.once('close', () => { if (!settled) finish(reject, new Error('proxy closed before response')); });
    });
    if (status !== 200) throw new Error(`proxy CONNECT returned ${status}`);
    return { checked: true, ok: true, status, label: proxy.label };
  }
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'GET',
      path: target.href,
      headers: {
        Host: target.host,
        ...(proxy.hasCredentials ? { 'Proxy-Authorization': basicAuth(proxy.username, proxy.password) } : {}),
      },
      timeout: timeoutMs,
    }, (res) => { res.resume(); resolve(res.statusCode || 0); });
    req.once('timeout', () => req.destroy(new Error('proxy HTTP timeout')));
    req.once('error', reject);
    req.end();
  });
  if (!(status >= 200 && status < 500)) throw new Error(`proxy returned HTTP ${status}`);
  if (status === 407) throw new Error('proxy authentication required (407)');
  return { checked: true, ok: true, status, label: proxy.label };
}

/**
 * Decide proxy or direct. In default mode a failed proxy check logs a warning and continues direct.
 * In strict mode it throws, and no direct connection is attempted.
 */
export async function resolveProxy({ config, instanceProxyUrl = null, logger = null, checkProxy = checkProxyReachability } = {}) {
  const raw = instanceProxyUrl || config.proxy?.defaultUrl || null;
  if (!raw) return { mode: 'direct', proxy: null, warning: null };
  let parsed;
  try {
    parsed = parseProxyUrl(raw);
  } catch (err) {
    if (config.proxy.strict || !config.proxy.fallbackToDirect) throw err;
    logger?.warn?.('proxy_config_invalid', '代理配置无效，按默认策略降级直连', { errorCode: err.code || 'PROXY_URL_INVALID' });
    return { mode: 'direct-fallback', proxy: null, warning: 'proxy-config-invalid' };
  }
  try {
    const health = await checkProxy(raw, config.proxy.healthcheckUrl, { timeoutMs: config.proxy.healthcheckTimeoutMs });
    if (health.checked === false) {
      logger?.warn?.('proxy_not_checked', 'SOCKS 代理未做主动健康检查，直接交给浏览器尝试', { proxy: parsed.label });
    }
    return { mode: 'proxy', proxy: { server: parsed.server, username: parsed.username, password: parsed.password, label: parsed.label }, checked: health.checked, warning: null };
  } catch (err) {
    if (config.proxy.strict || !config.proxy.fallbackToDirect) {
      logger?.error?.('proxy_failed_strict', '代理不可用，严格模式停止启动', { proxy: parsed.label, errorCode: err.code || 'PROXY_UNAVAILABLE' });
      throw new FatrisError('PROXY_UNAVAILABLE', `代理不可用（严格模式）：${parsed.label}`, { cause: err });
    }
    logger?.warn?.('proxy_failed_direct_fallback', '代理不可用，降级直连并告警', { proxy: parsed.label, error: String(err.message || err).slice(0, 160) });
    return { mode: 'direct-fallback', proxy: null, warning: 'proxy-unavailable-direct-used' };
  }
}
