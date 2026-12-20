import { parseApiError, isSessionExpired, FatrisError, ApiError } from '../errors.mjs';
import { validatePermit } from '../chain/guards.mjs';
import { parseCaptchaDetails, normalizeCaptchaResponse } from '../captcha/parse.mjs';

const DEFAULT_MAX_AUTH_RETRIES = 1;
const DEFAULT_MAX_LOGIN_RETRIES = 4;
// 同一钱包在其它浏览器/网页同时登录时，新的 POST /challenge 会让旧 challenge 失效:
// 生产实测(2026-12-20) 旧签名的 /session 返回 401 BAD_LOGIN_SIGNATURE 或 CHALLENGE_EXPIRED。
// 这些错误都属于"重新拿一个全新挑战即可恢复"的登录竞态，不能直接当成授权失败。
const RETRYABLE_LOGIN_CODES = new Set([
  'BAD_LOGIN_SIGNATURE', 'CHALLENGE_EXPIRED', 'INVALID_SIGNATURE', 'SESSION_EXPIRED',
  'CHALLENGE_RESPONSE_INVALID', 'PERMIT_NETWORK_ERROR', 'PAGE_FETCH_FAILED'
]);

export class EntryPermitClient {
  constructor({ baseUrl, profilePaths = { challenge: '/challenge', session: '/session', permit: '/permit', captchaRefresh: '/captcha/refresh' }, walletAddress, wallet, transport, logger = null, maxAuthRetries = DEFAULT_MAX_AUTH_RETRIES, maxLoginRetries = DEFAULT_MAX_LOGIN_RETRIES, loginBackoffBaseMs = 150, loginBackoffMaxMs = 1500, clock = () => Date.now(), captchaManager = null, captchaRefreshBody = null, sleepFn = null } = {}) {
    if (!baseUrl) throw new FatrisError('PERMIT_BASE_URL_REQUIRED', '缺少许可服务 baseUrl');
    if (!walletAddress) throw new FatrisError('WALLET_REQUIRED', '缺少钱包地址');
    if (!wallet || typeof wallet.signMessage !== 'function') throw new FatrisError('WALLET_REQUIRED', '缺少可签名钱包适配器');
    if (!transport || typeof transport.request !== 'function') throw new FatrisError('PERMIT_TRANSPORT_REQUIRED', '缺少许可服务传输层');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.paths = profilePaths;
    this.walletAddress = walletAddress;
    this.wallet = wallet;
    this.transport = transport;
    this.logger = logger;
    this.maxAuthRetries = maxAuthRetries;
    this.maxLoginRetries = Math.max(1, Math.floor(Number(maxLoginRetries) || DEFAULT_MAX_LOGIN_RETRIES));
    this.loginBackoffBaseMs = Math.max(0, Number(loginBackoffBaseMs) || 0);
    this.loginBackoffMaxMs = Math.max(this.loginBackoffBaseMs, Number(loginBackoffMaxMs) || 1500);
    this.sleepFn = typeof sleepFn === 'function' ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
    this.clock = clock;
    this.captchaManager = captchaManager;
    // V9 accepts {} for captcha refresh; FStar requires {room}. The caller can supply the body
    // builder without duplicating the whole challenge/session/permit client.
    this.captchaRefreshBody = typeof captchaRefreshBody === 'function' ? captchaRefreshBody : null;
    this.session = null; // { token, expiresAt } kept in memory only
    this.metrics = { challenges: 0, sessions: 0, permitRequests: 0, sessionRefreshes: 0, captchas: 0, loginRetries: 0 };
  }

  _isRetryableLoginError(err) {
    if (!err) return false;
    if (RETRYABLE_LOGIN_CODES.has(String(err.code || ''))) return true;
    if (err.status === 401 || err.status === 409 || err.status === 425 || err.status === 429) return true;
    if (err.retryable === true) return true;
    const msg = String(err.message || '');
    return /BAD_LOGIN_SIGNATURE|CHALLENGE_EXPIRED|challenge.*(expired|invalid|superseded|replaced)|login/i.test(msg);
  }

  _clearSession(expected = null) {
    if (!this.session) return;
    if (expected && this.session.token !== expected.token) return;
    this.session = null;
  }

  async _post(subPath, body, token = null) {
    const response = await this.transport.request({ path: subPath, body, token });
    if (!response || typeof response !== 'object') throw new FatrisError('PERMIT_RESPONSE_INVALID', '许可服务没有返回响应');
    const { status, body: payload } = response;
    if (!(status >= 200 && status < 300)) throw parseApiError(status, payload);
    if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new FatrisError('PERMIT_RESPONSE_INVALID', `许可服务 ${subPath} 返回了非对象 JSON（HTTP ${status}）`);
    }
    return payload;
  }

  async createChallenge() {
    this.metrics.challenges++;
    const data = await this._post(this.paths.challenge, { wallet: this.walletAddress });
    if (typeof data.message !== 'string' || data.message.length === 0 || data.message.length > 20000) {
      throw new FatrisError('CHALLENGE_RESPONSE_INVALID', '挑战响应缺少有效的 message');
    }
    this.logger?.info?.('permit_challenge', '已获取登录挑战', { messageLength: data.message.length });
    return data.message;
  }

  // v1.11.0: 登录(挑战→签名→会话)带有限重试 —— 兼容"同一钱包在其它浏览器/网页同时登录"场景:
  // 并发登录会用新 /challenge 覆盖旧挑战(生产实测返回 401 BAD_LOGIN_SIGNATURE / CHALLENGE_EXPIRED)，
  // 这不是授权失败；丢弃旧挑战、换全新挑战重试(最多 maxLoginRetries 次，退避+抖动)。
  async createSession() {
    let lastErr = null;
    for (let attempt = 1; attempt <= this.maxLoginRetries; attempt++) {
      try {
        this.metrics.challenges++;
        const data = await this._post(this.paths.challenge, { wallet: this.walletAddress });
        if (typeof data.message !== 'string' || data.message.length === 0 || data.message.length > 20000) {
          throw new FatrisError('CHALLENGE_RESPONSE_INVALID', '挑战响应缺少有效的 message');
        }
        this.logger?.info?.('permit_challenge', '已获取登录挑战', { messageLength: data.message.length, attempt });
        let signature;
        try {
          signature = await this.wallet.signMessage(data.message);
        } catch (err) {
          if (err?.code) throw err;
          throw new FatrisError('SIGN_FAILED', '登录消息签名失败', { cause: err });
        }
        if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signature)) {
          throw new FatrisError('SIGNATURE_INVALID', '钱包返回的签名格式无效');
        }
        const sess = await this._post(this.paths.session, { wallet: this.walletAddress, signature });
        if (typeof sess.token !== 'string' || sess.token.length < 8) {
          throw new FatrisError('SESSION_RESPONSE_INVALID', '会话响应缺少有效的 token');
        }
        this.metrics.sessions++;
        const rawExpiresAt = Number(sess.expiresAt);
        // FStar returns unix seconds (the portal converts it); V9 uses milliseconds. Normalize both.
        const expiresAt = Number.isFinite(rawExpiresAt) && rawExpiresAt > 0 && rawExpiresAt < 1e12 ? rawExpiresAt * 1000 : rawExpiresAt;
        this.session = { token: sess.token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null };
        this.logger?.info?.('permit_session', '已换取 Bearer 会话', { expiresAt: this.session.expiresAt, attempt });
        return { token: this.session.token, expiresAt: this.session.expiresAt };
      } catch (err) {
        lastErr = err;
        if (!this._isRetryableLoginError(err) || attempt >= this.maxLoginRetries) throw err;
        this.metrics.loginRetries++;
        const delay = Math.min(this.loginBackoffMaxMs, this.loginBackoffBaseMs * attempt) + Math.floor(Math.random() * this.loginBackoffBaseMs);
        const isNetErr = err?.code === 'PERMIT_NETWORK_ERROR' || err?.code === 'PAGE_FETCH_FAILED';
        this.logger?.warn?.('permit_login_retry', isNetErr
          ? '登录请求网络异常，换新挑战重试'
          : '登录挑战被其它浏览器/页面的并发登录覆盖或过期，换新挑战重试', { attempt, maxRetries: this.maxLoginRetries, code: err?.code || null, delayMs: delay });
        this.session = null;
        await this.sleepFn(delay);
      }
    }
    throw lastErr;
  }

  async ensureSession() {
    if (this.session && this.session.expiresAt && this.session.expiresAt - 60000 > this.clock()) return { ...this.session };
    this.session = null;
    return this.createSession();
  }

  async refreshCaptcha(token, room = null) {
    const body = this.captchaRefreshBody && room != null ? this.captchaRefreshBody(Number(room)) : {};
    const data = await this._post(this.paths.captchaRefresh, body, token);
    return normalizeCaptchaResponse(data);
  }

  /**
   * Full official flow: challenge -> personal_sign -> session -> permit (with bounded captcha fallback).
   * A replayed login signature is never reused: SESSION_EXPIRED triggers at most maxAuthRetries
   * fresh challenge+signature pairs. CHALLENGE_EXPIRED is surfaced as a terminal error.
   */
  async getPermit(room, { captchaManager = this.captchaManager } = {}) {
    const roomNumber = Number(room);
    if (!Number.isInteger(roomNumber) || roomNumber < 0 || roomNumber > 255) throw new FatrisError('ROOM_INVALID', '房间号无效');
    let authRetries = 0;
    for (;;) {
      const session = await this.ensureSession();
      try {
        try {
          this.metrics.permitRequests++;
          const data = await this._post(this.paths.permit, { room: roomNumber }, session.token);
          const valid = validatePermit(data, { wallet: this.walletAddress, room: roomNumber });
          this.logger?.info?.('permit_issued', '一次性入场许可已签发', { room: roomNumber, round: valid.permit.round, expiry: valid.permit.expiry });
          return data;
        } catch (err) {
          if (err?.code === 'CAPTCHA_REQUIRED' || err?.code === 'CAPTCHA_FAILED') {
            this.metrics.captchas++;
            if (!captchaManager) throw err;
            let details;
            try { details = parseCaptchaDetails(err.details); } catch { details = await this.refreshCaptcha(session.token, roomNumber); }
            this.logger?.warn?.('permit_captcha_required', 'POST /permit 返回 CAPTCHA_REQUIRED', { room: roomNumber, prompt: details.prompt, imageBytes: details.byteLength });
            return await captchaManager.solve(details, {
              refresh: async () => this.refreshCaptcha(session.token, roomNumber),
              submit: async (answer) => {
                this.metrics.permitRequests++;
                const payload = await this._post(this.paths.permit, { room: roomNumber, captchaId: answer.captchaId, captchaAnswer: answer.captchaAnswer }, session.token);
                const valid = validatePermit(payload, { wallet: this.walletAddress, room: roomNumber });
                this.logger?.info?.('permit_issued', '验证码通过后一次性许可已签发', { room: roomNumber, round: valid.permit.round, expiry: valid.permit.expiry });
                return payload;
              },
            });
          }
          throw err;
        }
      } catch (err) {
        if (isSessionExpired(err) && authRetries < this.maxAuthRetries) {
          authRetries++;
          this.metrics.sessionRefreshes++;
          this._clearSession(session);
          this.logger?.warn?.('permit_session_expired', '会话过期，使用全新挑战重新认证后仅重试一次', { retry: authRetries });
          continue;
        }
        throw err;
      }
    }
  }

  /** Build a permit-independent login session for reverse-order checks/tests. */
  async authenticate() {
    this._clearSession();
    return this.createSession();
  }

  destroy() {
    this._clearSession();
  }
}

/** Transport for Node/undici (Termux / CDP-only fallback). Only explicit minimal headers are set. */
export function createNodeTransport({ baseUrl, fetchImpl = fetch, timeoutMs = 20000, headersBuilder = null } = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  return {
    kind: 'node',
    async request({ path, body, token = null }) {
      const headers = headersBuilder ? headersBuilder({ path, body, token }) : (await import('../http/headers.mjs')).buildMinimalHeaders({ token });
      let response;
      try {
        response = await fetchImpl(`${base}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new FatrisError('PERMIT_NETWORK_ERROR', `许可服务网络错误：${err.message}`, { cause: err, retryable: true });
      }
      const text = await response.text();
      let payload = text;
      try { payload = text ? JSON.parse(text) : {}; } catch { /* keep text for error diagnostics */ }
      return { status: response.status, body: payload };
    },
  };
}

/** Transport adapter that delegates to the real page context (or extension helper) via CDP. */
export function createPageTransport({ pageAdapter, mode = 'auto' } = {}) {
  if (!pageAdapter || typeof pageAdapter.postPermitApi !== 'function') throw new FatrisError('PAGE_TRANSPORT_INVALID', 'pageAdapter 缺少 postPermitApi');
  return {
    kind: 'page',
    async request({ path, body, token = null }) {
      const res = await pageAdapter.postPermitApi({ path, body, token, preferExtension: mode === 'auto' });
      return { status: res.status, body: res.body };
    },
  };
}

export { ApiError };
