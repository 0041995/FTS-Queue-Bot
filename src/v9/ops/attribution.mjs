/**
 * v1.12.0 封禁归因（基于证据，不猜测）。
 *
 * 证据来源（只使用 fatris.fans 已验证的错误/响应形态 + 传输层事实）:
 *   - nginx 裸 403（非 JSON / HTML 403） vs 应用层 JSON（NOT_FOUND / SESSION_EXPIRED / CAPTCHA_REQUIRED 等）
 *   - 同一代理下多个不同钱包是否同时失败（403 / 应用层拒绝 / 立即 CAPTCHA）
 *   - 换干净代理后同一钱包是否恢复
 *   - 链上 revert 原因（由调用方归类后传入，如钱包级黑名单 revert；推断类信号只作为证据之一，不单独定罪）
 *
 * 判定规则:
 *   1) IP 封禁 / IP 限频：
 *        a) 该代理出现 nginx 裸 403（置信度高，直接判 IP 封禁）；
 *        b) 同一代理下 ≥2 个不同钱包出现失败/403/CAPTCHA，且其中至少一个钱包换到其它代理后成功（恢复证据）。
 *      动作：代理标记 banned/cooldown，停止使用；受影响钱包迁移到新代理（由调用方执行）。
 *   2) 钱包封禁 / 受限：
 *       同一钱包在 ≥2 个“干净代理”（该代理上有其它钱包成功、且未被判 IP 封禁）上仍被应用层拒绝/锁定/链上钱包级 revert，
 *       且该钱包在这些失败之后没有任何成功记录，而其他钱包在同一代理正常。
 *      CAPTCHA_REQUIRED / CAPTCHA_FAILED 永远不作为钱包封禁证据（IP 级信号）。
 *      动作：停用/观察旧钱包，自动建新钱包继续（由调用方执行）。
 *   3) CAPTCHA_REQUIRED：优先按 IP 冷却（代理冷却 + 轮换 + 有限兜底），不误判为钱包封禁。
 *   4) 证据不足 → 不输出任何封禁结论（uncertain），不得据此删除钱包或封禁代理。
 */

export const OUTCOME = Object.freeze({
  SUCCESS: 'success',
  NGINX_403: 'nginx403',
  CAPTCHA_REQUIRED: 'captcha_required',
  CAPTCHA_FAILED: 'captcha_failed',
  RATE_LIMITED: 'rate_limited',       // v1.13.0: HTTP 429 / 限流 → IP 级信号(冷却代理)，不是钱包证据
  APP_ERROR: 'app_error',             // 应用层拒绝(未知/拒绝类 code)：候选证据，需隔离验证才定罪
  WALLET_REJECTED: 'wallet_rejected', // 明确的"钱包被拒"类 code(目前仅合成夹具/未来线上核实后加入)
  REVERT_WALLET: 'revert_wallet',     // 链上钱包级 revert(调用方归类后传入)
  BUSINESS: 'business',               // v1.13.0: 正常业务/竞态结果(轮次变化、许可过期、房间无效、已入场…) —— 永远不是封禁证据
  NETWORK: 'network',
  TRANSIENT: 'transient',
});

const CAPTCHA_KINDS = new Set([OUTCOME.CAPTCHA_REQUIRED, OUTCOME.CAPTCHA_FAILED]);
const WALLET_EVIDENCE_KINDS = new Set([OUTCOME.APP_ERROR, OUTCOME.WALLET_REJECTED, OUTCOME.REVERT_WALLET]);
const IP_FAIL_KINDS = new Set([OUTCOME.NGINX_403, OUTCOME.CAPTCHA_REQUIRED, OUTCOME.CAPTCHA_FAILED, OUTCOME.RATE_LIMITED, OUTCOME.APP_ERROR, OUTCOME.WALLET_REJECTED]);
const CAPTCHA_ERR_CODES = new Set([
  'CAPTCHA_REQUIRED', 'CAPTCHA_FAILED', 'CAPTCHA_PAUSED', 'CAPTCHA_STRATEGY_DISABLED',
  'CAPTCHA_SOLVER_UNAVAILABLE', 'MANUAL_UNAVAILABLE', 'CAPTCHA_MAX_ATTEMPTS',
]);
const TRANSIENT_ERR_CODES = new Set(['PERMIT_NETWORK_ERROR', 'PAGE_FETCH_FAILED', 'PROXY_NETWORK_ERROR', 'PROXY_UNAVAILABLE', 'TIMEOUT']);
const RATE_LIMIT_ERR_CODES = new Set(['RATE_LIMITED', 'RATE_LIMIT', 'TOO_MANY_REQUESTS', 'RATE_LIMIT_EXCEEDED']);
// v1.13.0: 正常业务/竞态/本地校验类 code —— 不是封禁证据(此前被归为 APP_ERROR 会误判成"钱包受限"并触发换钱包!)
const BUSINESS_CODES = new Set([
  'BAD_ROOM', 'ROOM_INVALID', 'ROOM_NOT_FOUND', 'ROOM_FULL', 'ROOM_CLOSED', 'ROOM_DISABLED',
  'ROUND_CHANGED', 'ROUND_MISMATCH', 'ROUND_CLOSED', 'ROUND_ENDED', 'ROUND_NOT_OPEN', 'ROUND_AWAITING_VRF',
  'INVALID_ROUND', 'DAILY_LIMIT', 'DAILY_ROUND_LIMIT', 'DAILY_LIMIT_REACHED', 'LIMIT_REACHED',
  'ALREADY_JOINED', 'ALREADY_ENTERED', 'ALREADY_PLAYED', 'NOT_OPEN', 'NOT_STARTED', 'NOT_ELIGIBLE_ROUND',
  // 本地 validatePermit / 登录竞态 / 配置类(FatrisError)
  'PERMIT_ROUND_MISMATCH', 'PERMIT_EXPIRED', 'PERMIT_INVALID', 'PERMIT_BINDING_MISMATCH',
  'CHALLENGE_EXPIRED', 'BAD_LOGIN_SIGNATURE', 'INVALID_SIGNATURE', 'CHALLENGE_RESPONSE_INVALID', 'SESSION_EXPIRED', 'session_expired',
  'SESSION_RESPONSE_INVALID', 'SIGNATURE_INVALID', 'SIGN_FAILED', 'USER_CANCELLED', 'WALLET_REQUIRED',
  'WALLET_ADDRESS_MISMATCH', 'PROFILE_INVALID', 'ROUND_REQUIRED', 'PERMIT_RESPONSE_INVALID',
  'PERMIT_PATH_NOT_ALLOWED', 'PERMIT_BASE_URL_REQUIRED', 'PERMIT_TRANSPORT_REQUIRED', 'CHALLENGE_RESPONSE_INVALID',
  // 2026-12-26 真实观测: FStar 许可 API 在 Node 最小请求头通道返回 403 {"error":"CLIENT_FORBIDDEN","message":"请通过官方 DApp 浏览器页面参与"}；
  // 受管浏览器页面上下文通道正常签发(fatris.fans/fstar/)。属「客户端通道要求」，不是钱包/IP 封禁证据 → BUSINESS。
  'CLIENT_FORBIDDEN',
]);
const WALLET_REJECT_ERR_CODES = new Set(['WALLET_REJECTED', 'WALLET_BANNED', 'WALLET_BLOCKED', 'WALLET_RESTRICTED', 'WALLET_SUSPENDED', 'ACCOUNT_BANNED', 'ACCOUNT_SUSPENDED']);

/**
 * Classify a raw permit-API response (status + parsed body / raw text).
 * Only response shapes already verified against fatris.fans are recognised; unknown codes are kept verbatim as app_error.
 */
export function classifyPermitOutcome({ status = 0, body = null, errorCode = null, networkError = false } = {}) {
  if (networkError) return { kind: OUTCOME.NETWORK, status: 0, code: null };
  const bodyIsObject = body !== null && typeof body === 'object' && !Array.isArray(body);
  const code = errorCode || (bodyIsObject && typeof body.error === 'string' ? body.error : null);
  if (status >= 200 && status < 300) return { kind: OUTCOME.SUCCESS, status, code: null };
  const isHtml = typeof body === 'string' && /<html|<!doctype|<body|<title|nginx/i.test(body);
  // nginx 裸 403: 非 JSON（HTML/空/纯文本）或没有应用层 error code 的 403
  if (status === 403 && (!bodyIsObject || isHtml) && !code) return { kind: OUTCOME.NGINX_403, status, code: null };
  if (code === 'CAPTCHA_REQUIRED') return { kind: OUTCOME.CAPTCHA_REQUIRED, status, code };
  if (code === 'CAPTCHA_FAILED') return { kind: OUTCOME.CAPTCHA_FAILED, status, code };
  if (status >= 500) return { kind: OUTCOME.TRANSIENT, status, code };
  if (status === 429 || (code && RATE_LIMIT_ERR_CODES.has(code))) return { kind: OUTCOME.RATE_LIMITED, status, code };
  if (status === 403 && code && /CAPTCHA/i.test(code)) return { kind: OUTCOME.CAPTCHA_REQUIRED, status, code };
  if (code && WALLET_REJECT_ERR_CODES.has(code)) return { kind: OUTCOME.WALLET_REJECTED, status, code };
  if (code && BUSINESS_CODES.has(code)) return { kind: OUTCOME.BUSINESS, status, code };
  return { kind: OUTCOME.APP_ERROR, status, code: code || null };
}

/**
 * Classify a thrown error from EntryPermitClient / transport (ApiError has .status & .code; FatrisError has .code).
 * Returns { kind, status, code }.
 */
export function classifyPermitError(err) {
  if (!err) return { kind: OUTCOME.NETWORK, status: 0, code: null };
  const code = String(err.code || '');
  const status = Number(err.status || 0);
  if (CAPTCHA_ERR_CODES.has(code)) return { kind: OUTCOME.CAPTCHA_REQUIRED, status: status || 403, code };
  if (TRANSIENT_ERR_CODES.has(code) || err.code === 'NETWORK_ERROR') return { kind: OUTCOME.NETWORK, status, code: code || null };
  if (/^HTTP_5\d\d$/.test(code) || status >= 500) return { kind: OUTCOME.TRANSIENT, status, code: code || null };
  if (status === 429 || RATE_LIMIT_ERR_CODES.has(code)) return { kind: OUTCOME.RATE_LIMITED, status: status || 429, code: code || null };
  // nginx 裸 403: parseApiError 对非 JSON 响应体给的是 HTTP_403 + "invalid error response body"（没有应用层 error code）
  if (status === 403 && /^HTTP_\d+$/.test(code)) return { kind: OUTCOME.NGINX_403, status, code: 'HTTP_403' };
  if (WALLET_REJECT_ERR_CODES.has(code)) return { kind: OUTCOME.WALLET_REJECTED, status, code };
  if (BUSINESS_CODES.has(code)) return { kind: OUTCOME.BUSINESS, status, code };
  if (status === 403) return { kind: OUTCOME.APP_ERROR, status, code: code || null };
  if (status === 401 || status === 400 || status === 404 || status === 409) return { kind: OUTCOME.APP_ERROR, status, code: code || null };
  // 本地/客户端错误(非服务端拒绝): 不构成任何封禁证据
  if (/^(PERMIT_|SESSION_|CHALLENGE_|SIGN|WALLET_|PAGE_|ROOM_)/.test(code) && !status) return { kind: OUTCOME.BUSINESS, status, code };
  if (/^HTTP_4\d\d$/.test(code)) return { kind: OUTCOME.APP_ERROR, status, code };
  return { kind: OUTCOME.NETWORK, status, code: code || null };
}

function uniq(arr) { return [...new Set(arr)]; }
function lc(s) { return String(s || '').toLowerCase(); }

export class BanAttributor {
  constructor({
    windowMs = 15 * 60 * 1000,
    minWalletsForIpBan = 2,
    minProxiesForWalletBan = 2,
    maxEvents = 4000,
    now = () => Date.now(),
  } = {}) {
    this.windowMs = Math.max(1000, Number(windowMs) || 15 * 60 * 1000);
    this.minWalletsForIpBan = Math.max(2, Math.floor(Number(minWalletsForIpBan) || 2));
    this.minProxiesForWalletBan = Math.max(2, Math.floor(Number(minProxiesForWalletBan) || 2));
    this.maxEvents = Math.max(100, Math.floor(Number(maxEvents) || 4000));
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.events = [];
    this.evaluations = 0;
  }

  record(evt = {}) {
    const e = {
      ts: Number.isFinite(Number(evt.ts)) ? Number(evt.ts) : this.now(),
      wallet: lc(evt.wallet),
      proxyId: evt.proxyId ? String(evt.proxyId) : null,
      channel: evt.channel ? String(evt.channel) : 'v9',
      kind: String(evt.kind || OUTCOME.NETWORK),
      code: evt.code ? String(evt.code).slice(0, 80) : null,
      status: Number(evt.status) || 0,
      detail: evt.detail ? String(evt.detail).slice(0, 300) : null,
    };
    this.events.push(e);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    return e;
  }

  /** Events newer than `now - windowMs` (and never in the future beyond a small skew). */
  recent(now = this.now(), windowMs = this.windowMs) {
    return this.events.filter((e) => now - e.ts <= windowMs && e.ts <= now + 5000);
  }

  /**
   * Run all attribution rules over the recent evidence window.
   * Returns { chained: [...], ipBans: [...], walletBans: [...], captchaCooldowns: [...], verdicts: [...] }
   */
  evaluate({ now = this.now(), windowMs = this.windowMs } = {}) {
    this.evaluations++;
    const evs = this.recent(now, windowMs);
    const ipBans = [];
    const walletBans = [];
    const captchaCooldowns = [];
    const verdicts = [];
    const seenIp = new Set();

    // ---- Rule 1a: nginx bare 403 on a proxy → IP ban, high confidence ----
    const byProxy = new Map();
    for (const e of evs) {
      if (!e.proxyId) continue;
      if (!byProxy.has(e.proxyId)) byProxy.set(e.proxyId, []);
      byProxy.get(e.proxyId).push(e);
    }
    for (const [proxyId, list] of byProxy) {
      const nginx = list.filter((e) => e.kind === OUTCOME.NGINX_403);
      if (nginx.length) {
        const v = {
          scope: 'ip', proxyId, reason: 'nginx403', confidence: 'high',
          wallets: uniq(nginx.map((e) => e.wallet).filter(Boolean)),
          evidence: nginx.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status, code: e.code })),
          decidedAt: now,
        };
        ipBans.push(v); verdicts.push(v); seenIp.add(proxyId);
      }
    }

    // ---- Rule 1b: multi-wallet failures on one proxy + recovery on another proxy ----
    for (const [proxyId, list] of byProxy) {
      if (seenIp.has(proxyId)) continue;
      const bad = list.filter((e) => IP_FAIL_KINDS.has(e.kind) && e.wallet);
      const badWallets = uniq(bad.map((e) => e.wallet));
      if (badWallets.length < this.minWalletsForIpBan) continue;
      // recovery evidence: one of the failed wallets succeeded on a different proxy at/after its failure
      const recovered = badWallets.some((w) => {
        const firstBad = Math.min(...bad.filter((e) => e.wallet === w).map((e) => e.ts));
        return evs.some((e) => e.wallet === w && e.kind === OUTCOME.SUCCESS && e.proxyId && e.proxyId !== proxyId && e.ts >= firstBad);
      });
      if (!recovered) continue;
      const v = {
        scope: 'ip', proxyId, reason: 'multi-wallet-failure+recovery-on-clean-proxy', confidence: 'high',
        wallets: badWallets,
        evidence: bad.slice(0, 8).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status, code: e.code })),
        decidedAt: now,
      };
      ipBans.push(v); verdicts.push(v); seenIp.add(proxyId);
    }

    // ---- Rule 2: wallet-level restriction — same wallet rejected on ≥N clean proxies while others succeed there ----
    // A proxy is "clean" if some other wallet succeeded on it inside the window and it has no IP verdict.
    const proxiesWithSuccess = new Map(); // proxyId -> Set(wallet)
    for (const e of evs) {
      if (e.kind !== OUTCOME.SUCCESS || !e.proxyId || !e.wallet) continue;
      if (!proxiesWithSuccess.has(e.proxyId)) proxiesWithSuccess.set(e.proxyId, new Set());
      proxiesWithSuccess.get(e.proxyId).add(e.wallet);
    }
    const byWallet = new Map();
    for (const e of evs) {
      if (!e.wallet) continue;
      if (!byWallet.has(e.wallet)) byWallet.set(e.wallet, []);
      byWallet.get(e.wallet).push(e);
    }
    for (const [wallet, list] of byWallet) {
      const failEvs = list.filter((e) => WALLET_EVIDENCE_KINDS.has(e.kind) && e.proxyId && !seenIp.has(e.proxyId));
      if (!failEvs.length) continue;
      const firstFail = Math.min(...failEvs.map((e) => e.ts));
      // if the wallet recovered anywhere after failing, it is not wallet-banned
      if (list.some((e) => e.kind === OUTCOME.SUCCESS && e.ts >= firstFail)) continue;
      const cleanProxies = uniq(failEvs.filter((e) => {
        const winners = proxiesWithSuccess.get(e.proxyId);
        return winners && [...winners].some((w) => w !== wallet);
      }).map((e) => e.proxyId));
      if (cleanProxies.length < this.minProxiesForWalletBan) continue;
      const v = {
        scope: 'wallet', wallet, reason: 'rejected-on-multiple-clean-proxies-others-ok', confidence: 'high',
        proxies: cleanProxies,
        evidence: failEvs.filter((e) => cleanProxies.includes(e.proxyId)).slice(0, 8)
          .map((e) => ({ ts: e.ts, proxyId: e.proxyId, kind: e.kind, status: e.status, code: e.code })),
        decidedAt: now,
      };
      walletBans.push(v); verdicts.push(v);
    }

    // ---- Rule 3: CAPTCHA / 429 限流事件 → IP 冷却信号(绝不是钱包封禁证据) ----
    const rateLimitCooldowns = [];
    for (const [proxyId, list] of byProxy) {
      const caps = list.filter((e) => CAPTCHA_KINDS.has(e.kind));
      if (caps.length) {
        captchaCooldowns.push({
          scope: 'captcha', proxyId, action: 'cooldown_proxy',
          wallets: uniq(caps.map((e) => e.wallet).filter(Boolean)),
          count: caps.length,
          evidence: caps.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind })),
          decidedAt: now,
        });
      }
      const rl = list.filter((e) => e.kind === OUTCOME.RATE_LIMITED);
      if (rl.length) {
        rateLimitCooldowns.push({
          scope: 'rate_limit', proxyId, action: 'cooldown_proxy',
          wallets: uniq(rl.map((e) => e.wallet).filter(Boolean)),
          count: rl.length,
          evidence: rl.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status })),
          decidedAt: now,
        });
      }
    }

    const verdictKeys = verdicts.map(verdictKey);
    return { now, windowMs, ipBans, walletBans, captchaCooldowns, rateLimitCooldowns, verdicts, verdictKeys, evaluatedEvents: evs.length };
  }
}

export function verdictKey(v) {
  if (!v) return '';
  if (v.scope === 'ip') return `ip|${v.proxyId}|${v.reason}`;
  if (v.scope === 'wallet') return `wallet|${v.wallet}|${v.reason}`;
  if (v.scope === 'captcha') return `captcha|${v.proxyId}`;
  return `${v.scope}|${v.reason || ''}`;
}

export function describeVerdict(v) {
  if (!v) return '';
  if (v.scope === 'ip') return `IP 封禁/限频 代理=${v.proxyId} 原因=${v.reason} 置信度=${v.confidence} 涉及钱包=${(v.wallets || []).length} 证据=${JSON.stringify(v.evidence || [])}`;
  if (v.scope === 'wallet') return `钱包受限 钱包=${String(v.wallet).slice(0, 10)}… 原因=${v.reason} 置信度=${v.confidence} 干净代理=${(v.proxies || []).join(',')} 证据=${JSON.stringify(v.evidence || [])}`;
  return JSON.stringify(v);
}
