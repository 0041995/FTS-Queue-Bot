/**
 * Fatris Page Bridge — shared pure protocol helpers.
 *
 * This module is dependency-free ESM (no chrome.*, DOM, Node or network APIs),
 * so it can be imported directly by Node unit tests. The extension service
 * worker imports it as `./src/protocol.js`; the two content scripts run in
 * classic script worlds where ESM imports are unavailable, so they keep small
 * local copies of the constants and validation logic in sync with this file.
 *
 * Security posture:
 *   - Only eight exact same-origin API paths are allowed: the four V9
 *     `/api/entry-permit/...` endpoints and the four FStar
 *     `/api/fstar-permit/...` endpoints (both are served from fatris.fans).
 *     No absolute URLs, query strings, fragments, trailing slashes or other
 *     paths under either prefix are accepted — this is an exact-match list,
 *     never a prefix rule.
 *   - Only POST is allowed.
 *   - Script-written request headers are limited to `content-type` and (when a
 *     token is supplied) `authorization`. Browser-controlled headers such as
 *     Origin, Referer, User-Agent and Sec-Fetch-* are never set by this code.
 *   - Tokens/cookies/answers are never logged or persisted. Storage is limited
 *     to a whitelisted, size-bounded public page-status object built below.
 */

export const EXTENSION_VERSION = '1.10.0';

/** window.postMessage source tag for page-bridge -> content requests. */
export const EXT_REQUEST_SOURCE = 'fatris-ext:request';
/** window.postMessage source tag for content -> page-bridge responses. */
export const EXT_RESPONSE_SOURCE = 'fatris-ext:response';
/** window.postMessage source tag for content -> page-bridge public state pushes. */
export const EXT_STATE_SOURCE = 'fatris-ext:state';

/** chrome.runtime message types handled by background.js. */
export const FATRIS_PAGE_STATE_MESSAGE = 'FATRIS_PAGE_STATE';
export const FATRIS_GET_STATUS_MESSAGE = 'GET_STATUS';

/** chrome.storage.session key holding the sanitized public page status. */
export const STATUS_STORAGE_KEY = 'fatrisPageStatus';

/** Only POST is permitted. */
export const ALLOWED_API_METHOD = 'POST';

/**
 * The complete, exact allowlist: four V9 entry-permit paths followed by four
 * FStar permit paths. Paths are relative to the page origin and must be passed
 * to fetch() verbatim; any deviation (absolute URL, query, fragment, trailing
 * slash, percent-encoding, prefix match, other path) is rejected. The two
 * prefixes themselves are NOT accepted, only these eight exact strings.
 */
export const ALLOWED_API_PATHS = Object.freeze([
  '/api/entry-permit/challenge',
  '/api/entry-permit/session',
  '/api/entry-permit/permit',
  '/api/entry-permit/captcha/refresh',
  '/api/fstar-permit/challenge',
  '/api/fstar-permit/session',
  '/api/fstar-permit/permit',
  '/api/fstar-permit/captcha/refresh',
]);

/** Response bodies larger than 24 KiB (UTF-8 bytes) are rejected. */
export const MAX_RESPONSE_BYTES = 24 * 1024;

/** Defensive cap for request bodies and tokens crossing the message bridge. */
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;
export const MAX_TOKEN_LENGTH = 8192;

/** page-bridge request timeout (milliseconds). */
export const REQUEST_TIMEOUT_MS = 20_000;

/** Version of the public state schema written to data-fatris-ext. */
export const STATUS_SCHEMA_VERSION = 1;

/** Allowed counter keys in the public state. */
export const STATUS_COUNT_KEYS = Object.freeze([
  'buttons',
  'links',
  'inputs',
  'roleButtons',
  'textareas',
  'canvases',
  'images',
  'dialogs',
  'forms',
]);

/** Allowed readiness keys in the public state. */
export const STATUS_READY_KEYS = Object.freeze([
  'walletButton',
  'connectButton',
  'entryButton',
  'captchaPrompt',
]);

/** Allowed captcha clue keys in the public state. */
export const STATUS_CAPTCHA_KEYS = Object.freeze([
  'textHint',
  'inputPresent',
  'promptPresent',
]);

const MAX_COUNT_VALUE = 1_000_000;
const MAX_STORED_PATH_LENGTH = 512;
const EXTENSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * Exact-match allowlist check for an API path.
 *
 * @param {unknown} path
 * @returns {boolean}
 */
export function isAllowedApiPath(path) {
  return typeof path === 'string' && ALLOWED_API_PATHS.includes(path);
}

/**
 * Validate/normalize an optional bearer token.
 * Returns '' when absent or blank. Never includes the token in an error.
 *
 * @param {unknown} token
 * @returns {string}
 */
export function normalizeToken(token) {
  if (token === undefined || token === null) return '';
  if (typeof token !== 'string') {
    throw new TypeError('token must be a string');
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new TypeError('token is too long');
  }
  if (CONTROL_CHARS_PATTERN.test(token)) {
    throw new TypeError('token contains forbidden control characters');
  }
  return token.trim();
}

/**
 * Serialize a request body. Strings are treated as already-serialized JSON and
 * passed through verbatim; all other values go through JSON.stringify.
 * `undefined` means "no body". Error messages never include the body.
 *
 * @param {unknown} body
 * @returns {string | undefined}
 */
export function serializeRequestBody(body) {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return body;
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    throw new TypeError('body must be JSON-serializable');
  }
  if (typeof text !== 'string') {
    throw new TypeError('body must be JSON-serializable');
  }
  return text;
}

/**
 * UTF-8 byte length without relying on TextEncoder/Buffer.
 *
 * @param {string} text
 * @returns {number}
 */
export function utf8ByteLength(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        // Lone high surrogate is encoded as U+FFFD (3 bytes).
        bytes += 3;
      }
    } else {
      // BMP character or lone low surrogate (encoded as U+FFFD).
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * The ONLY script-authored request headers: JSON content type plus an
 * Authorization bearer header when a non-empty token was supplied.
 * Origin/Referer/User-Agent/Sec-Fetch-* are intentionally absent and must be
 * left to the browser.
 *
 * @param {unknown} [token]
 * @returns {Record<string, string>}
 */
export function buildFetchHeaders(token) {
  const headers = { 'content-type': 'application/json' };
  const normalized = normalizeToken(token);
  if (normalized !== '') {
    headers.authorization = `Bearer ${normalized}`;
  }
  return headers;
}

/**
 * Build the fetch init for an allowlisted permit API request.
 *
 * @param {{ body?: unknown, token?: unknown, method?: unknown }} [options]
 * @returns {{ method: 'POST', credentials: 'same-origin', headers: Record<string, string>, body?: string }}
 */
export function buildFetchInit(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('buildFetchInit expects an options object');
  }
  const { body, token, method = 'POST' } = options;
  if (method !== ALLOWED_API_METHOD) {
    throw new TypeError('only POST is allowed');
  }
  const init = {
    method: ALLOWED_API_METHOD,
    credentials: 'same-origin',
    headers: buildFetchHeaders(token),
  };
  const bodyText = serializeRequestBody(body);
  if (bodyText !== undefined) init.body = bodyText;
  return init;
}

function safeBoolean(value) {
  return value === true;
}

function safeCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_COUNT_VALUE, Math.floor(value));
}

function sanitizePathname(value) {
  if (typeof value !== 'string') return '/';
  if (CONTROL_CHARS_PATTERN.test(value)) return '/';
  // Never retain query strings or fragments (they may carry credentials).
  let path = value.split(/[?#]/, 1)[0];
  if (path.includes('\\') || !path.startsWith('/') || path.startsWith('//')) return '/';
  if (path.length > MAX_STORED_PATH_LENGTH) path = path.slice(0, MAX_STORED_PATH_LENGTH);
  return path === '' ? '/' : path;
}

function safeTimestamp(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(8_640_000_000_000_000, Math.floor(value));
}

/**
 * Build a fresh, strictly whitelisted, public-only status object suitable for
 * chrome.storage.session / GET_STATUS. Unknown keys (token, cookie, answer,
 * headers, raw bodies, arbitrary page text, ...) are dropped by construction.
 * The same helper is applied by background.js before persisting anything.
 *
 * @param {unknown} state
 * @param {number} [now]
 * @returns {{
 *   schemaVersion: 1,
 *   bestEffort: true,
 *   available: boolean,
 *   extensionId: string | null,
 *   updatedAt: number,
 *   receivedAt: number,
 *   path: string,
 *   ready: Record<'walletButton'|'connectButton'|'entryButton'|'captchaPrompt', boolean>,
 *   counts: Record<string, number>,
 *   captcha: { detected: boolean, textHint: boolean, inputPresent: boolean, promptPresent: boolean }
 * }}
 */
export function sanitizeStatusForStorage(state, now = Date.now()) {
  const source = state !== null && typeof state === 'object' && !Array.isArray(state) ? state : {};
  const sourceReady = source.ready !== null && typeof source.ready === 'object' ? source.ready : {};
  const sourceCounts = source.counts !== null && typeof source.counts === 'object' ? source.counts : {};
  const sourceCaptcha = source.captcha !== null && typeof source.captcha === 'object' ? source.captcha : {};
  const receivedAt = typeof now === 'number' && Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
  const updatedAt = safeTimestamp(source.updatedAt, receivedAt);

  const ready = {};
  for (const key of STATUS_READY_KEYS) ready[key] = safeBoolean(sourceReady[key]);

  const counts = {};
  for (const key of STATUS_COUNT_KEYS) counts[key] = safeCount(sourceCounts[key]);

  const captcha = { detected: false, textHint: false, inputPresent: false, promptPresent: false };
  for (const key of STATUS_CAPTCHA_KEYS) captcha[key] = safeBoolean(sourceCaptcha[key]);
  captcha.detected = captcha.textHint || captcha.inputPresent || captcha.promptPresent;

  const extensionId =
    typeof source.extensionId === 'string' && EXTENSION_ID_PATTERN.test(source.extensionId)
      ? source.extensionId
      : null;

  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    bestEffort: true,
    available: safeBoolean(source.available),
    extensionId,
    updatedAt,
    receivedAt,
    path: sanitizePathname(source.path),
    ready,
    counts,
    captcha,
  };
}
