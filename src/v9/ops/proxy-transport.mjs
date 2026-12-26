/**
 * v1.12.0 代理出口传输层：HTTP / HTTPS / SOCKS4 / SOCKS4a / SOCKS5 / SOCKS5h。
 * v1.13.0: 补齐常见协议与参数（默认端口、SOCKS4/4a、HTTPS 代理 TLS 选项、超时/SNI 等）。
 *
 * 只负责把一次 HTTP(S) 请求经指定代理发出，返回 { status, headers, text }；不伪造 TLS 指纹，
 * 也不依赖伪造 TLS。用于许可 API 的 Node 侧传输与本地代理中继（受管浏览器路径走真实浏览器代理）。
 *
 * 错误对象带 code: 'PROXY_CONNECT_FAILED' | 'PROXY_AUTH_FAILED' | 'ETIMEDOUT' | 'ECONNREFUSED' 等。
 */
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { FatrisError } from '../errors.mjs';

export const PROXY_DEFAULT_PORTS = Object.freeze({ http: 80, https: 443, socks4: 1080, socks4a: 1080, socks5: 1080, socks5h: 1080 });
export const PROXY_PROTOCOLS = Object.freeze(Object.keys(PROXY_DEFAULT_PORTS));

function urlBool(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v === undefined || v === null ? '' : v).trim().toLowerCase());
}

/**
 * Parse any supported proxy URL / object for this transport.
 * 支持: http:// https:// socks4:// socks4a:// socks5:// socks5h://，均可带 user:pass@（socks4 用 userid）。
 * 常见参数（URL 查询串或对象字段）: timeoutMs/timeout、tlsInsecure/insecure(https 代理自签证书)、sni。
 * 端口可省略（按协议默认 80/443/1080）。
 */
export function parseProxyEndpoint(raw) {
  let input = raw;
  let extra = {};
  if (raw && typeof raw === 'object') {
    extra = raw;
    input = raw.url || raw.proxy || raw.server || '';
    if (input && typeof input === 'object') input = input.url || input.server || '';
  }
  let u;
  try { u = new URL(String(input)); } catch { throw new FatrisError('PROXY_URL_INVALID', '代理 URL 无效'); }
  const protocol = u.protocol.replace(':', '').toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) throw new FatrisError('PROXY_URL_INVALID', `代理协议不受支持: ${protocol}（支持 ${PROXY_PROTOCOLS.join('/')}）`);
  if (!u.hostname) throw new FatrisError('PROXY_URL_INVALID', '代理 URL 缺少主机');
  const port = u.port ? Number(u.port) : PROXY_DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new FatrisError('PROXY_URL_INVALID', '代理端口无效');
  // URL 里的用户名/密码优先；对象里也允许 username/user 与 password/pass 显式给出
  const username = u.username ? decodeURIComponent(u.username) : (extra.username !== undefined && extra.username !== null ? String(extra.username) : (extra.user !== undefined && extra.user !== null ? String(extra.user) : null));
  const password = u.password ? decodeURIComponent(u.password) : (extra.password !== undefined && extra.password !== null ? String(extra.password) : (extra.pass !== undefined && extra.pass !== null ? String(extra.pass) : null));
  const q = u.searchParams;
  const timeoutRaw = extra.timeoutMs ?? extra.timeout ?? q.get('timeoutMs') ?? q.get('timeout');
  const timeoutMs = Number(timeoutRaw);
  const tlsInsecure = urlBool(extra.tlsInsecure ?? extra.insecure ?? q.get('tlsInsecure') ?? q.get('insecure'));
  const sni = extra.sni ? String(extra.sni) : (q.get('sni') || null);
  return {
    protocol, host: u.hostname, port, username, password,
    hasCredentials: Boolean(username !== null || password !== null),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : null,
    tlsInsecure, sni,
  };
}

function proxyErr(message, code) {
  const e = new Error(message);
  e.code = code;
  e.proxyError = true;
  return e;
}

class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.ended = false;
    this.error = null;
    this._onData = (d) => { this.buf = Buffer.concat([this.buf, d]); this._flush(); };
    this._onErr = (e) => { this.error = e; this._flush(); };
    this._onClose = () => { this.ended = true; this._flush(); };
    socket.on('data', this._onData);
    socket.on('error', this._onErr);
    socket.on('close', this._onClose);
  }
  _flush() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length >= w.n) {
        this.waiters.shift();
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        w.resolve(out);
      } else if (this.error) { this.waiters.shift(); w.reject(this.error); }
      else if (this.ended) { this.waiters.shift(); w.reject(proxyErr('代理连接已关闭', 'ECONNRESET')); }
      else break;
    }
  }
  read(n) {
    if (this.buf.length >= n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return Promise.resolve(out);
    }
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.reject(proxyErr('代理连接已关闭', 'ECONNRESET'));
    return new Promise((resolve, reject) => this.waiters.push({ n, resolve, reject }));
  }
  detach() {
    this.socket.removeListener('data', this._onData);
    this.socket.removeListener('error', this._onErr);
    this.socket.removeListener('close', this._onClose);
    if (this.buf.length) { try { this.socket.unshift(this.buf); } catch { /* ignore */ } }
    this.buf = Buffer.alloc(0);
  }
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => { sock.destroy(); reject(proxyErr(`连接代理超时 ${host}:${port}`, 'ETIMEDOUT')); }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); resolve(sock); });
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** SOCKS5 handshake (RFC 1928 + RFC 1929 user/pass) then CONNECT to host:port by domain name. */
export async function socks5Connect({ proxyHost, proxyPort, username = null, password = null, host, port, timeoutMs = 15000 }) {
  const sock = await connectTcp(proxyHost, proxyPort, timeoutMs);
  const reader = new SocketReader(sock);
  try {
    const methods = [0x00];
    if (username !== null || password !== null) methods.push(0x02);
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
    const [ver, method] = await reader.read(2);
    if (ver !== 0x05) throw proxyErr('SOCKS5 握手版本错误', 'PROXY_CONNECT_FAILED');
    if (method === 0x02) {
      const u = Buffer.from(String(username || ''), 'utf8');
      const p = Buffer.from(String(password || ''), 'utf8');
      sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const [av, st] = await reader.read(2);
      if (av !== 0x01 || st !== 0x00) throw proxyErr('SOCKS5 用户名密码认证失败', 'PROXY_AUTH_FAILED');
    } else if (method !== 0x00) {
      throw proxyErr('SOCKS5 代理不接受可用的认证方式', 'PROXY_AUTH_FAILED');
    }
    const hb = Buffer.from(String(host), 'utf8');
    const portBuf = Buffer.from([(Number(port) >> 8) & 0xff, Number(port) & 0xff]);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]), hb, portBuf]));
    const head = await reader.read(4);
    if (head[0] !== 0x05) throw proxyErr('SOCKS5 响应版本错误', 'PROXY_CONNECT_FAILED');
    if (head[1] !== 0x00) throw proxyErr(`SOCKS5 CONNECT 失败 rep=${head[1]}`, 'PROXY_CONNECT_FAILED');
    let len = 0;
    if (head[3] === 0x01) len = 4;
    else if (head[3] === 0x03) { const l = await reader.read(1); len = l[0]; }
    else if (head[3] === 0x04) len = 16;
    else throw proxyErr('SOCKS5 响应地址类型错误', 'PROXY_CONNECT_FAILED');
    if (len) await reader.read(len);
    await reader.read(2);
    reader.detach();
    return sock;
  } catch (e) {
    try { sock.destroy(); } catch { /* ignore */ }
    throw e;
  }
}

/** SOCKS4 / SOCKS4a CONNECT（RFC/SOCKS4A 公开规范；userId 走 username 字段，无密码）。 */
export async function socks4Connect({ proxyHost, proxyPort, userId = null, host, port, timeoutMs = 15000, useDomain = false }) {
  const sock = await connectTcp(proxyHost, proxyPort, timeoutMs);
  const reader = new SocketReader(sock);
  try {
    const portBuf = Buffer.from([(Number(port) >> 8) & 0xff, Number(port) & 0xff]);
    const uid = Buffer.from(String(userId || ''), 'utf8');
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host));
    let ipBuf = m ? Buffer.from(m.slice(1).map(Number)) : null;
    let domainPart = Buffer.alloc(0);
    // 主机名不是 IPv4（或显式 socks4a）→ SOCKS4a：DSTIP=0.0.0.1，域名跟在 USERID NUL 之后
    if (!ipBuf || useDomain) {
      ipBuf = Buffer.from([0, 0, 0, 1]);
      domainPart = Buffer.concat([Buffer.from(String(host), 'utf8'), Buffer.from([0])]);
    }
    sock.write(Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, ipBuf, uid, Buffer.from([0]), domainPart]));
    const head = await reader.read(8);
    if (head[0] !== 0x00 && head[0] !== 0x04) throw proxyErr('SOCKS4 响应版本错误', 'PROXY_CONNECT_FAILED');
    if (head[1] !== 0x5a) {
      const code = head[1] === 0x5c || head[1] === 0x5d ? 'PROXY_AUTH_FAILED' : 'PROXY_CONNECT_FAILED';
      throw proxyErr(`SOCKS4 CONNECT 被拒绝 cd=0x${Number(head[1]).toString(16)}`, code);
    }
    reader.detach();
    return sock;
  } catch (e) {
    try { sock.destroy(); } catch { /* ignore */ }
    throw e;
  }
}

/** HTTP CONNECT tunnel through an HTTP(S) proxy. */
export async function httpConnectTunnel({ proxy, host, port, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}`, Connection: 'keep-alive' };
    if (proxy.hasCredentials) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${proxy.username || ''}:${proxy.password || ''}`).toString('base64');
    const lib = proxy.protocol === 'https' ? https : http;
    const opts = { host: proxy.host, port: proxy.port, method: 'CONNECT', path: `${host}:${port}`, headers, timeout: timeoutMs };
    if (proxy.protocol === 'https') {
      if (proxy.tlsInsecure) opts.rejectUnauthorized = false;
      if (proxy.sni) opts.servername = proxy.sni;
    }
    const req = lib.request(opts);
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; fn(v); };
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) { try { socket.destroy(); } catch { /* ignore */ } done(reject, proxyErr(`代理 CONNECT 返回 ${res.statusCode}`, res.statusCode === 407 ? 'PROXY_AUTH_FAILED' : 'PROXY_CONNECT_FAILED')); return; }
      if (head && head.length) { try { socket.unshift(head); } catch { /* ignore */ } }
      done(resolve, socket);
    });
    req.once('timeout', () => { req.destroy(); done(reject, proxyErr('代理 CONNECT 超时', 'ETIMEDOUT')); });
    req.once('error', (e) => done(reject, e));
    req.end();
  });
}

/** Open a raw TCP tunnel to host:port through any supported proxy (http/https/socks4/4a/5/5h). */
export async function openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs = 15000 } = {}) {
  const proxy = parseProxyEndpoint(proxyUrl);
  const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : (proxy.timeoutMs || 15000);
  if (proxy.protocol === 'socks5' || proxy.protocol === 'socks5h') {
    return socks5Connect({ proxyHost: proxy.host, proxyPort: proxy.port, username: proxy.username, password: proxy.password, host, port, timeoutMs: t });
  }
  if (proxy.protocol === 'socks4' || proxy.protocol === 'socks4a') {
    return socks4Connect({ proxyHost: proxy.host, proxyPort: proxy.port, userId: proxy.username, host, port, timeoutMs: t, useDomain: proxy.protocol === 'socks4a' });
  }
  return httpConnectTunnel({ proxy, host, port, timeoutMs: t });
}

function normalizeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[String(k).toLowerCase()] = v;
  return out;
}

/** Send one HTTP request over an already-tunneled socket (plain or TLS depending on target). */
function requestOverSocket({ socket, isHttps, host, port, path, method, headers, body, timeoutMs, servername }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let tlsSock = null;
    const timer = setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
      try { tlsSock && tlsSock.destroy(); } catch { /* ignore */ }
      done(reject, proxyErr('代理请求超时', 'ETIMEDOUT'));
    }, timeoutMs);
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    let conn;
    if (isHttps) {
      tlsSock = tls.connect({ socket, servername: servername || host, ALPNProtocols: ['http/1.1'] });
      tlsSock.once('error', (e) => done(reject, e));
      conn = () => tlsSock;
    } else {
      conn = () => socket;
    }
    const lib = isHttps ? https : http;
    let req;
    try {
      req = lib.request({ host, port, path, method, headers, createConnection: conn, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const out = { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }; try { socket.destroy(); } catch { /* ignore */ } try { tlsSock && tlsSock.destroy(); } catch { /* ignore */ } done(resolve, out); });
        res.on('error', (e) => done(reject, e));
      });
    } catch (e) { done(reject, e); return; }
    req.once('error', (e) => done(reject, e));
    req.end(body);
  });
}

/**
 * Send a single HTTP(S) request through a proxy.
 * @returns {Promise<{status:number, headers:object, text:string}>}
 */
export async function requestViaProxy({ proxyUrl, url, method = 'POST', headers = {}, body = '', timeoutMs = null } = {}) {
  const proxy = parseProxyEndpoint(proxyUrl);      // throws FatrisError(PROXY_URL_INVALID) on malformed URL
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : (proxy.timeoutMs || 20000);
  timeoutMs = effectiveTimeout;
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const host = target.hostname;
  const port = Number(target.port || (isHttps ? 443 : 80));
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined || body === null ? '' : String(body), 'utf8');
  const reqHeaders = normalizeHeaders(headers);
  reqHeaders.host = target.host;
  reqHeaders['content-length'] = String(bodyBuf.length);
  if (!reqHeaders.connection) reqHeaders.connection = 'close';   // 每次请求后关闭隧道, 不留 keep-alive 悬挂连接
  const path = (target.pathname || '/') + (target.search || '');

  if (proxy.protocol.startsWith('socks')) {
    const socket = await openTunnelThroughProxy({ proxyUrl: proxyUrl, host, port, timeoutMs });
    return requestOverSocket({ socket, isHttps, host, port, path, method, headers: reqHeaders, body: bodyBuf, timeoutMs, servername: host });
  }

  // HTTP / HTTPS proxy
  if (!isHttps) {
    // plain HTTP target: absolute-form request to the proxy
    return new Promise((resolve, reject) => {
      const h = { ...reqHeaders };
      if (proxy.hasCredentials) h['proxy-authorization'] = 'Basic ' + Buffer.from(`${proxy.username || ''}:${proxy.password || ''}`).toString('base64');
      const lib = proxy.protocol === 'https' ? https : http;
      const opts = { host: proxy.host, port: proxy.port, method, path: target.href, headers: h };
      if (proxy.protocol === 'https') { if (proxy.tlsInsecure) opts.rejectUnauthorized = false; if (proxy.sni) opts.servername = proxy.sni; }
      let settled = false;
      const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
      const timer = setTimeout(() => { try { req.destroy(); } catch { /* ignore */ } done(reject, proxyErr('代理请求超时', 'ETIMEDOUT')); }, timeoutMs);
      const req = lib.request(opts, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => done(resolve, { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (e) => done(reject, e));
      });
      req.once('error', (e) => done(reject, e));
      req.end(bodyBuf);
    });
  }
  const socket = await httpConnectTunnel({ proxy, host, port, timeoutMs });
  return requestOverSocket({ socket, isHttps: true, host, port, path, method, headers: reqHeaders, body: bodyBuf, timeoutMs, servername: host });
}

/** fetch-compatible helper bound to a proxy URL. */
export function createProxyFetch({ proxyUrl, timeoutMs = 20000 } = {}) {
  return async function proxyFetch(url, init = {}) {
    const r = await requestViaProxy({
      proxyUrl, url, method: init.method || 'GET', headers: init.headers || {}, body: init.body ?? '',
      timeoutMs: init.timeoutMs || timeoutMs,
    });
    return { status: r.status, headers: r.headers, text: async () => r.text };
  };
}
