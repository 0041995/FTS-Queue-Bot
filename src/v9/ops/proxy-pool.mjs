/**
 * v1.12.0 多代理池（纯逻辑，无网络 I/O）。
 *
 * 设计依据（已确认事实）:
 *   - 发证网关不是纯 TLS 白名单；机房 IP 下补齐浏览器头可返回 200；
 *   - 单机房 IP 短时间窗累计约 6–8 次 permit 会触发 CAPTCHA_REQUIRED（IP 级频控，不是钱包/headless 特征）。
 * 因此每一个代理出口按「每代理安全容量 C（默认 6，保守） + 滑动时间窗」做令牌计数：
 *   - 达到 C 后本窗口内不再发证（自动冷却/轮换到其它代理，由 AffinityScheduler 决定）；
 *   - 被 nginx 裸 403 / 多钱包同代理同时失败 → 标记 banned（带冷却时间与证据）；
 *   - CAPTCHA_REQUIRED → 代理冷却（不判钱包）。
 *
 * 所有日志/快照只使用 label（protocol://host:port），不输出带凭证的原始 URL。
 */
import crypto from 'node:crypto';
import { parseProxyUrl } from '../network/proxy.mjs';

export const DEFAULT_PROXY_CAPACITY = 6;
export const DEFAULT_PROXY_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_PROXY_COOLDOWN_MS = 5 * 60 * 1000;
export const DEFAULT_PROXY_BAN_COOLDOWN_MS = 60 * 60 * 1000;
export const PROXY_TYPES = Object.freeze(['residential', 'datacenter', 'mobile', 'unknown']);

export function maskProxyRaw(raw) {
  const s = String(raw || '').trim();
  try {
    const u = new URL(s);
    const host = u.hostname + (u.port ? ':' + u.port : '');
    return `${u.protocol}//${u.username || u.password ? '***@' : ''}${host}`;
  } catch {
    return s.replace(/\/\/[^/@]*@/, '//***@').slice(0, 80);
  }
}

function normalizeType(t) {
  const s = String(t || '').trim().toLowerCase();
  if (s === 'residential' || s === 'res' || s === '住宅') return 'residential';
  if (s === 'datacenter' || s === 'dc' || s === 'idc' || s === '机房') return 'datacenter';
  if (s === 'mobile' || s === 'mobile4g' || s === '移动') return 'mobile';
  return 'unknown';
}

/** Stable, credential-free proxy id derived from protocol|host|port. */
export function proxyIdFor(rawUrl) {
  let parsed;
  try { parsed = parseProxyUrl(String(rawUrl)); } catch { return null; }
  return 'px_' + crypto.createHash('sha256')
    .update(`${parsed.protocol}|${parsed.host}|${parsed.port}`)
    .digest('hex').slice(0, 10);
}

/**
 * Accepts a string ("http://user:pass@host:port") or an object
 *   { url, type: 'residential'|'datacenter', region: 'sg', label?, rpcNodes?: [url] }
 * Returns null for empty input, or { error } for an invalid URL (never throws).
 */
export function normalizeProxyEntry(entry) {
  if (entry === null || entry === undefined) return null;
  const isObj = typeof entry === 'object';
  const raw = isObj ? (entry.url || entry.proxy || entry.server) : entry;
  if (!raw || !String(raw).trim()) return null;
  let p;
  try {
    p = parseProxyUrl(String(raw).trim());
  } catch (e) {
    return { error: e.code || 'PROXY_URL_INVALID', label: maskProxyRaw(raw), type: isObj ? normalizeType(entry.type) : 'unknown', region: null };
  }
  const type = normalizeType(isObj ? entry.type : '');
  const regionRaw = isObj ? (entry.region || entry.geo || '') : '';
  const region = String(regionRaw || '').trim().toLowerCase() || null;
  const rpcNodes = isObj && Array.isArray(entry.rpcNodes) ? entry.rpcNodes.map(String).filter(Boolean) : null;
  // v1.13.0: 常见代理连接参数（URL 查询串或对象字段）: timeoutMs/timeout、tlsInsecure/insecure、sni
  let q = null;
  try { q = new URL(String(raw).trim()).searchParams; } catch { q = null; }
  const pick = (a, b) => (a !== undefined && a !== null && a !== '' ? a : b);
  const timeoutRaw = isObj ? pick(pick(entry.timeoutMs, entry.timeout), q && pick(q.get('timeoutMs'), q.get('timeout'))) : (q && pick(q.get('timeoutMs'), q.get('timeout')));
  const timeoutNum = Number(timeoutRaw);
  const timeoutMs = Number.isFinite(timeoutNum) && timeoutNum > 0 ? Math.floor(timeoutNum) : null;
  const boolRaw = isObj ? pick(pick(entry.tlsInsecure, entry.insecure), q && pick(q.get('tlsInsecure'), q.get('insecure'))) : (q && pick(q.get('tlsInsecure'), q.get('insecure')));
  const tlsInsecure = ['1', 'true', 'yes', 'on'].includes(String(boolRaw || '').trim().toLowerCase());
  const sni = (isObj && entry.sni) ? String(entry.sni) : (q && q.get('sni')) || null;
  // v1.14.0: 同代理换 IP 接口(供应商 rotate URL，可带一次性 token) + 换 IP 后等待时间。rotateUrl 含凭证/密钥，绝不进日志/快照。
  const rotateRaw = isObj ? pick(entry.rotateUrl, entry.rotateURL || entry.rotate) : null;
  const rotateUrl = rotateRaw ? String(rotateRaw).trim() : null;
  const rotateDelayNum = Number(isObj ? pick(entry.rotateDelayMs, q && q.get('rotateDelayMs')) : (q && q.get('rotateDelayMs')));
  const rotateDelayMs = Number.isFinite(rotateDelayNum) && rotateDelayNum >= 0 ? Math.floor(rotateDelayNum) : null;
  return {
    id: proxyIdFor(raw),
    url: String(raw).trim(),
    protocol: p.protocol,
    host: p.host,
    port: p.port,
    username: p.username,
    password: p.password,
    hasCredentials: p.hasCredentials,
    label: `${p.protocol}://${p.host}:${p.port}`,
    type,
    region,
    rpcNodes,
    name: isObj && entry.name ? String(entry.name).slice(0, 40) : null,
    timeoutMs, tlsInsecure, sni,
    rotateUrl,
    rotateDelayMs,
  };
}

export class ProxyPool {
  /**
   * @param {object} opts
   * @param {number} [opts.capacity=6]   per-proxy safe permit capacity in one sliding window (C)
   * @param {number} [opts.windowMs]     sliding window length
   * @param {number} [opts.cooldownMs]   cooldown after CAPTCHA / failure threshold
   * @param {number} [opts.banCooldownMs] cooldown after an IP-ban verdict
   * @param {number} [opts.maxFailures=3] consecutive transport failures before auto cooldown
   * @param {Function} [opts.now]
   */
  constructor({
    capacity = DEFAULT_PROXY_CAPACITY,
    windowMs = DEFAULT_PROXY_WINDOW_MS,
    cooldownMs = DEFAULT_PROXY_COOLDOWN_MS,
    banCooldownMs = DEFAULT_PROXY_BAN_COOLDOWN_MS,
    maxFailures = 3,
    now = () => Date.now(),
  } = {}) {
    this.capacity = Math.max(1, Math.floor(Number(capacity) || DEFAULT_PROXY_CAPACITY));
    this.windowMs = Math.max(1000, Number(windowMs) || DEFAULT_PROXY_WINDOW_MS);
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.banCooldownMs = Math.max(0, Number(banCooldownMs) || 0);
    this.maxFailures = Math.max(1, Math.floor(Number(maxFailures) || 3));
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.proxies = new Map();
    this.invalid = [];
  }

  add(entry) {
    const norm = normalizeProxyEntry(entry);
    if (!norm) return null;
    if (norm.error) { this.invalid.push({ label: norm.label, error: norm.error }); return null; }
    const existing = this.proxies.get(norm.id);
    if (existing) {
      // Metadata refresh only; usage counters/cooldowns are preserved.
      existing.type = norm.type; existing.region = norm.region; existing.label = norm.label;
      existing.rpcNodes = norm.rpcNodes; existing.name = norm.name;
      existing.rotateUrl = norm.rotateUrl; existing.rotateDelayMs = norm.rotateDelayMs;
      existing.timeoutMs = norm.timeoutMs; existing.tlsInsecure = norm.tlsInsecure; existing.sni = norm.sni;
      return existing;
    }
    const state = {
      ...norm,
      addedAt: this.now(),
      failures: 0, successes: 0, latencyMs: 0,
      windowPermits: [], captchaEvents: [],
      cooldownUntil: 0,
      banned: false, bannedAt: 0, banReason: null,
      captchaCount: 0, permitCount: 0, lastError: null,
      exitIp: null, lastExitIp: null, lastRotatedAt: 0, rotations: 0,
    };
    this.proxies.set(norm.id, state);
    return state;
  }

  addMany(entries) {
    for (const e of entries || []) this.add(e);
    return this;
  }

  get(id) { return this.proxies.get(id) || null; }
  has(id) { return this.proxies.has(id); }
  list() { return [...this.proxies.values()]; }
  get size() { return this.proxies.size; }

  _prune(p, now) {
    if (p.windowPermits.length && now - p.windowPermits[0] >= this.windowMs) {
      p.windowPermits = p.windowPermits.filter((t) => now - t < this.windowMs);
    }
    if (p.captchaEvents.length && now - p.captchaEvents[0] >= this.windowMs) {
      p.captchaEvents = p.captchaEvents.filter((t) => now - t < this.windowMs);
    }
  }

  permitsInWindow(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return 0;
    this._prune(p, now);
    return p.windowPermits.length;
  }

  remaining(id, now = this.now()) {
    return Math.max(0, this.capacity - this.permitsInWindow(id, now));
  }

  /**
   * v1.13.0: 封禁不是永久 —— 达到 banCooldownMs 后自动解封(住宅/轮换代理的出口 IP 可能已变)。
   * 解封后首个请求若仍被封会立即再次 markBanned(新的冷却窗口)。
   */
  _maybeUnban(p, now) {
    if (p.banned && p.bannedAt && this.banCooldownMs > 0 && now - p.bannedAt >= this.banCooldownMs) {
      p.banned = false; p.bannedAt = 0; p.banReason = null; p.cooldownUntil = 0; p.failures = 0;
      return true;
    }
    return false;
  }

  /** usable = not banned, cooldown over, and window still has permit capacity. */
  isUsable(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return false;
    this._maybeUnban(p, now);
    if (p.banned) return false;
    if (p.cooldownUntil > now) return false;
    return this.permitsInWindow(id, now) < this.capacity;
  }

  /** Usable and not at capacity (alias used by callers that check "can accept permits"). */
  canAccept(id, now = this.now()) { return this.isUsable(id, now); }

  usableIds(now = this.now()) {
    return this.list().filter((p) => this.isUsable(p.id, now)).map((p) => p.id);
  }

  /** Reserve one permit slot in this proxy's sliding window. False = must queue/rotate. */
  tryAcquirePermit(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return false;
    this._maybeUnban(p, now);
    if (p.banned) return false;
    if (p.cooldownUntil > now) return false;
    this._prune(p, now);
    if (p.windowPermits.length >= this.capacity) return false;
    p.windowPermits.push(now);
    p.permitCount++;
    return true;
  }

  onSuccess(id, { latencyMs = null } = {}) {
    const p = this.get(id);
    if (!p) return;
    p.successes++;
    p.failures = 0;
    p.lastError = null;
    if (latencyMs !== null && Number.isFinite(Number(latencyMs))) {
      p.latencyMs = Math.round(p.latencyMs ? p.latencyMs * 0.7 + Number(latencyMs) * 0.3 : Number(latencyMs));
    }
  }

  onFailure(id, kind = 'failure') {
    const p = this.get(id);
    if (!p) return null;
    p.failures++;
    p.lastError = String(kind).slice(0, 120);
    if (p.failures >= this.maxFailures) {
      p.cooldownUntil = Math.max(p.cooldownUntil, this.now() + this.cooldownMs);
    }
    return p.cooldownUntil;
  }

  /** CAPTCHA_REQUIRED is an IP-level rate signal → cool the proxy down, never the wallet. */
  onCaptcha(id, { cooldownMs = this.cooldownMs } = {}) {
    const p = this.get(id);
    if (!p) return 0;
    const now = this.now();
    p.captchaEvents.push(now);
    p.captchaCount++;
    p.cooldownUntil = Math.max(p.cooldownUntil, now + Math.max(0, Number(cooldownMs) || 0));
    return p.cooldownUntil;
  }

  markCooldown(id, ms = this.cooldownMs) {
    const p = this.get(id);
    if (!p) return 0;
    p.cooldownUntil = Math.max(p.cooldownUntil, this.now() + Math.max(0, Number(ms) || 0));
    return p.cooldownUntil;
  }

  markBanned(id, reason = 'ip-ban') {
    const p = this.get(id);
    if (!p) return null;
    const now = this.now();
    p.banned = true;
    p.bannedAt = now;
    p.banReason = String(reason || 'ip-ban').slice(0, 200);
    p.cooldownUntil = Math.max(p.cooldownUntil, now + this.banCooldownMs);
    return p;
  }

  unban(id) {
    const p = this.get(id);
    if (!p) return null;
    p.banned = false; p.bannedAt = 0; p.banReason = null; p.cooldownUntil = 0; p.failures = 0;
    return p;
  }

  /** v1.14.0: 记录代理体检延迟（ms），供亲和调度按速度优先排序。 */
  setLatency(id, latencyMs) {
    const p = this.get(id);
    if (!p) return null;
    const v = Number(latencyMs);
    if (Number.isFinite(v) && v >= 0) p.latencyMs = Math.floor(v);
    return p;
  }

  /** v1.14.0: 记录经代理探测到的出口 IP。 */
  setExitIp(id, ip) {
    const p = this.get(id);
    if (!p) return null;
    const s = String(ip || '').trim();
    if (!s) return p;
    if (p.exitIp && p.exitIp !== s) p.lastExitIp = p.exitIp;
    p.exitIp = s;
    return p;
  }

  /** v1.14.0: 同代理换 IP 成功（新出口 IP 已验证）→ 清 ban/冷却并记录历史，可立即恢复使用。 */
  markRotated(id, { exitIp = null, now = this.now() } = {}) {
    const p = this.get(id);
    if (!p) return null;
    const prev = p.exitIp;
    p.rotations = (p.rotations || 0) + 1;
    p.lastRotatedAt = now;
    if (exitIp) { p.lastExitIp = prev && prev !== exitIp ? prev : p.lastExitIp; p.exitIp = String(exitIp); }
    else if (prev) { p.lastExitIp = prev; }
    p.banned = false; p.bannedAt = 0; p.banReason = null; p.cooldownUntil = 0; p.failures = 0; p.lastError = null;
    // 换 IP 后是新出口，时间窗发证计数清零（旧 IP 的窗口计数不再适用）
    p.windowPermits = []; p.captchaEvents = [];
    return p;
  }

  /** Credential-free snapshot for logs / UI / alerts. */
  snapshot(now = this.now()) {
    const proxies = this.list().map((p) => {
      this._prune(p, now);
      this._maybeUnban(p, now);
      return {
        id: p.id, label: p.label, type: p.type, region: p.region,
        usable: this.isUsable(p.id, now), banned: p.banned, banReason: p.banReason, bannedAt: p.bannedAt || null,
        cooldownUntil: p.cooldownUntil > now ? p.cooldownUntil : 0,
        inWindow: p.windowPermits.length, remaining: Math.max(0, this.capacity - p.windowPermits.length),
        latencyMs: p.latencyMs, failures: p.failures, successes: p.successes,
        captchaCount: p.captchaCount, permitCount: p.permitCount,
        exitIp: p.exitIp || null, lastExitIp: p.lastExitIp || null,
        hasRotateUrl: Boolean(p.rotateUrl), rotations: p.rotations || 0, lastRotatedAt: p.lastRotatedAt || 0,
      };
    });
    return {
      capacity: this.capacity, windowMs: this.windowMs,
      total: proxies.length, usable: proxies.filter((x) => x.usable).length,
      banned: proxies.filter((x) => x.banned).length,
      proxies, invalid: this.invalid.slice(),
    };
  }
}
