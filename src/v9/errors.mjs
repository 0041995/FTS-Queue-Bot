export const KNOWN_API_ERRORS = Object.freeze({
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  CHALLENGE_EXPIRED: 'CHALLENGE_EXPIRED',
  CAPTCHA_REQUIRED: 'CAPTCHA_REQUIRED',
  NOT_FOUND: 'not_found',
});

export class FatrisError extends Error {
  constructor(code, message, { details = undefined, retryable = false, cause = undefined, pausedUntil = undefined } = {}) {
    super(String(message || code));
    this.name = 'FatrisError';
    this.code = String(code || 'FATRIS_ERROR');
    this.details = details;
    this.retryable = Boolean(retryable);
    if (cause !== undefined) this.cause = cause;
    if (pausedUntil !== undefined) this.pausedUntil = pausedUntil;
  }
}

export class ConfigError extends FatrisError {
  constructor(message, errors = []) {
    super('CONFIG_INVALID', message, { details: { errors } });
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

export class ApiError extends FatrisError {
  constructor({ code, message, status, details, retryable = false }) {
    super(code || `HTTP_${status || 0}`, message || 'API request failed', { details, retryable });
    this.name = 'ApiError';
    this.status = status;
  }
}

export class UserCancelledError extends FatrisError {
  constructor(message = 'user cancelled') {
    super('USER_CANCELLED', message);
    this.name = 'UserCancelledError';
  }
}

export class CaptchaRequiredError extends FatrisError {
  constructor(details, message = 'CAPTCHA_REQUIRED') {
    super(KNOWN_API_ERRORS.CAPTCHA_REQUIRED, message, { details });
    this.name = 'CaptchaRequiredError';
  }
}

export class CaptchaPausedError extends FatrisError {
  constructor(message, { attempts = 0, pausedUntil = null, reason = 'max_attempts' } = {}) {
    super('CAPTCHA_PAUSED', message, { details: { attempts, reason }, pausedUntil });
    this.name = 'CaptchaPausedError';
    this.attempts = attempts;
    this.pausedUntil = pausedUntil;
    this.reason = reason;
  }
}

/**
 * Translate the documented error contract {error, message, details?} without inventing codes.
 * Unknown server codes are preserved verbatim. HTTP_* is only a transport-level label when the
 * server did not provide a business code.
 */
export function parseApiError(status, body) {
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return new ApiError({ code: `HTTP_${status || 0}`, message: 'invalid error response body', status, retryable: status >= 500 || status === 429 });
  }
  const rawCode = typeof parsed.error === 'string' && parsed.error ? parsed.error : null;
  const message = typeof parsed.message === 'string' && parsed.message ? parsed.message : (rawCode || `HTTP ${status}`);
  const details = parsed.details;
  const retryable = rawCode === 'SESSION_EXPIRED' || rawCode === 'CAPTCHA_REQUIRED' || status >= 500;
  const code = rawCode || `HTTP_${status || 0}`;
  if (rawCode === KNOWN_API_ERRORS.CAPTCHA_REQUIRED) return new CaptchaRequiredError(details, message);
  if (rawCode === KNOWN_API_ERRORS.NOT_FOUND) return new ApiError({ code: 'not_found', message, status, details, retryable: false });
  return new ApiError({ code, message, status, details, retryable });
}

export function publicError(err) {
  if (!err) return null;
  return {
    code: typeof err.code === 'string' ? err.code : 'ERROR',
    message: String(err.message || err.code || 'error').slice(0, 400),
  };
}

export function isSessionExpired(err) {
  // V9 uses SESSION_EXPIRED; the FStar portal treats HTTP 401 as an expired 24h session.
  return Boolean(err) && (err.code === 'SESSION_EXPIRED' || err.code === 'session_expired' || err.status === 401);
}

export function isChallengeExpired(err) {
  return Boolean(err) && err.code === 'CHALLENGE_EXPIRED';
}

export function isCaptchaRequired(err) {
  return Boolean(err) && err.code === 'CAPTCHA_REQUIRED';
}

export function isUserRejected(err) {
  return Boolean(err) && (err.code === 4001 || err.code === 'ACTION_REJECTED' || err.code === 'USER_REJECTED' || /user (rejected|denied)/i.test(String(err.message || '')));
}

const NONCE_ERROR_RE = /(nonce too low|nonce has already been used|nonce is too low|replacement transaction underpriced|already known|nonce.*expired)/i;
export function isNonceError(err) {
  return Boolean(err) && (NONCE_ERROR_RE.test(String(err?.shortMessage || err?.message || '')) || err?.code === 'NONCE_EXPIRED' || err?.code === 'REPLACEMENT_UNDERPRICED');
}

export function normalizeWalletError(err) {
  if (!err) return new FatrisError('UNKNOWN_WALLET_ERROR', 'wallet error');
  const code = err.code;
  if (code === 4001 || code === 'ACTION_REJECTED' || /user (rejected|denied|cancel)/i.test(String(err.message || ''))) {
    return new FatrisError('USER_REJECTED', '用户拒绝了钱包请求', { cause: err });
  }
  if (code === 4100) return new FatrisError('UNAUTHORIZED', '钱包账户未授权', { cause: err });
  if (code === 4902 || code === 'UNRECOGNIZED_CHAIN') return new FatrisError('CHAIN_NOT_ADDED', '钱包中尚未添加 BSC 网络', { cause: err });
  if (code === -32002) return new FatrisError('WALLET_REQUEST_PENDING', '钱包已有待处理请求', { retryable: true, cause: err });
  if (code === 4200) return new FatrisError('WALLET_METHOD_UNSUPPORTED', '钱包不支持该方法', { cause: err });
  return new FatrisError('WALLET_ERROR', String(err.message || '钱包错误').slice(0, 300), { cause: err });
}
