/**
 * v1.14.0 IP 封禁 → 立即换 IP（纯逻辑，无网络 I/O）。
 *
 * 需求(1.txt #5): 如果 IP 被封，立即通过代理/VPN 换 IP（IP 被封和钱包被封都可以判断，写进脚本），
 * 可以同代理换，也可以切换。
 *
 * 决策优先级(mode=auto):
 *   1) 同代理换 IP：代理配置了 rotateUrl(供应商换 IP 接口) 且距上次换 IP 超过最小间隔 → 调接口换同代理出口 IP；
 *   2) 切换代理：有其它可用代理 → 把受影响钱包迁移到新的干净代理；
 *   3) VPN 换 IP：配置了 VPN_ROTATE_COMMAND(本机 VPN 重拨命令) → 执行命令换本机出口 IP；
 *   4) 以上都不行 → 标记代理 banned，受影响钱包排队等待(绝不再用被封 IP)。
 */

export const IP_ROTATE_MODES = Object.freeze(['auto', 'same', 'switch', 'vpn']);

export function normalizeRotateMode(mode) {
  const s = String(mode || '').trim().toLowerCase();
  return IP_ROTATE_MODES.includes(s) ? s : 'auto';
}

/**
 * @param {object} opts
 * @param {object|null} opts.proxy      proxy entry (has rotateUrl? banned? id)
 * @param {string} [opts.mode]          auto|same|switch|vpn
 * @param {boolean} [opts.hasVpnCommand] VPN_ROTATE_COMMAND configured
 * @param {boolean} [opts.hasOtherProxy] 其它可用代理是否存在
 * @param {number} [opts.attempt]       current attempt (1-based)
 * @param {number} [opts.maxAttempts]
 * @param {number} [opts.now]
 * @param {number} [opts.lastSameRotateAt] last same-proxy rotate timestamp for this proxy
 * @param {number} [opts.minIntervalMs]
 * @returns {{action:'same-proxy'|'switch-proxy'|'vpn'|'give-up', reason:string}}
 */
export function planIpRotation({
  proxy = null, mode = 'auto', hasVpnCommand = false, hasOtherProxy = false,
  attempt = 1, maxAttempts = 2, now = Date.now(), lastSameRotateAt = 0, minIntervalMs = 15000,
} = {}) {
  const m = normalizeRotateMode(mode);
  if (attempt > Math.max(1, Number(maxAttempts) || 1)) return { action: 'give-up', reason: 'max-attempts' };
  const hasRotate = !!(proxy && proxy.rotateUrl);
  const intervalOk = !lastSameRotateAt || (now - lastSameRotateAt) >= Math.max(0, Number(minIntervalMs) || 0);
  const canSame = hasRotate && intervalOk;
  if (m === 'same') {
    if (canSame) return { action: 'same-proxy', reason: 'configured-same-proxy' };
    if (hasOtherProxy) return { action: 'switch-proxy', reason: hasRotate ? 'rotate-interval-wait' : 'no-rotate-url' };
    return { action: 'give-up', reason: hasRotate ? 'rotate-interval-wait' : 'no-rotate-url' };
  }
  if (m === 'switch') {
    if (hasOtherProxy) return { action: 'switch-proxy', reason: 'configured-switch' };
    if (canSame) return { action: 'same-proxy', reason: 'no-other-proxy' };
    if (hasVpnCommand) return { action: 'vpn', reason: 'no-other-proxy' };
    return { action: 'give-up', reason: 'no-alternative' };
  }
  if (m === 'vpn') {
    if (hasVpnCommand) return { action: 'vpn', reason: 'configured-vpn' };
    if (canSame) return { action: 'same-proxy', reason: 'no-vpn-command' };
    if (hasOtherProxy) return { action: 'switch-proxy', reason: 'no-vpn-command' };
    return { action: 'give-up', reason: 'no-vpn-command' };
  }
  // auto: 同代理换 IP 最快(出口 IP 变、钱包不用迁移) → 切换代理 → VPN
  if (canSame) return { action: 'same-proxy', reason: 'auto-same-proxy' };
  if (hasOtherProxy) return { action: 'switch-proxy', reason: 'auto-switch-proxy' };
  if (hasVpnCommand) return { action: 'vpn', reason: 'auto-vpn' };
  if (hasRotate && !intervalOk) return { action: 'give-up', reason: 'rotate-interval-wait' };
  return { action: 'give-up', reason: 'no-alternative' };
}

/** Parse exit IP from common IP-echo responses: {"ip":"1.2.3.4"} / {"origin":"1.2.3.4"} / plain text. */
export function parseExitIpResponse(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try {
    const j = JSON.parse(s);
    const v = j && (j.ip || j.origin || j.address || j.query);
    if (typeof v === 'string') {
      const first = v.split(',')[0].trim();
      if (/^[0-9a-fA-F:.]{3,45}$/.test(first)) return first;
    }
  } catch { /* plain text */ }
  const m = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(s);
  if (m) return m[1];
  if (/^[0-9a-fA-F:]{3,45}$/.test(s)) return s;
  return null;
}

export function isExitIpChanged(prevIp, nextIp) {
  const a = String(prevIp || '').trim();
  const b = String(nextIp || '').trim();
  if (!b) return false;
  if (!a) return true;          // 之前不知道旧 IP：新探测到可用出口 IP 即视为可继续
  return a !== b;
}

/** Per-target rotation bookkeeping (min interval / attempts / history). Pure logic with injected clock. */
export class IpRotationTracker {
  constructor({ minIntervalMs = 15000, maxAttempts = 2, now = () => Date.now() } = {}) {
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.maxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.state = new Map();   // key -> { lastAt, attempts, lastAction, lastReason, lastPrevIp, lastNewIp, history: [] }
    this.stats = { attempts: 0, successes: 0, failures: 0, byAction: {} };
  }
  _get(key) {
    let s = this.state.get(key);
    if (!s) { s = { lastAt: 0, attempts: 0, lastAction: null, lastReason: null, lastPrevIp: null, lastNewIp: null, history: [] }; this.state.set(key, s); }
    return s;
  }
  snapshot(key) { return this._get(key); }
  canAttempt(key, now = this.now()) {
    const s = this._get(key);
    return s.attempts < this.maxAttempts && (now - s.lastAt) >= this.minIntervalMs;
  }
  lastSameRotateAt(key) { return this._get(key).lastAt || 0; }
  begin(key, { action, reason, prevIp = null } = {}) {
    const now = this.now();
    const s = this._get(key);
    s.lastAt = now; s.attempts++; s.lastAction = action; s.lastReason = reason; s.lastPrevIp = prevIp;
    this.stats.attempts++;
    this.stats.byAction[action] = (this.stats.byAction[action] || 0) + 1;
    return s;
  }
  finish(key, { ok, newIp = null, detail = '' } = {}) {
    const now = this.now();
    const s = this._get(key);
    s.lastNewIp = newIp;
    s.history.push({ at: now, action: s.lastAction, ok: !!ok, prevIp: s.lastPrevIp, newIp, detail: String(detail || '').slice(0, 160) });
    if (s.history.length > 20) s.history.shift();
    if (ok) { this.stats.successes++; s.attempts = 0; } else { this.stats.failures++; }
    return s;
  }
  reset(key) { this.state.delete(key); }
}
