/**
 * Fatris Page Bridge — MAIN-world content script, injected at document_start.
 *
 * Exposes a small, frozen page-context API used by the system script (CDP):
 *
 *   window.__fatrisExt.request(path, { method: 'POST', body?, token? })
 *     -> Promise<{ status, ok, body }>
 *   window.__fatrisExt.getState()
 *     -> public state object written by content.js to
 *        document.documentElement.dataset.fatrisExt (or a safe fallback)
 *
 * The bridge itself never calls fetch and never touches chrome.*. It validates
 * the exact path allowlist / POST-only rule, then posts a tagged message with
 * a random correlation id to the isolated-world content script, which performs
 * the same-origin fetch and replies with a tagged response.
 *
 * NOTE: content scripts are classic scripts, so constants and tiny validators
 * here intentionally mirror src/protocol.js (which cannot be imported in a
 * MAIN-world classic script without exposing it to the page).
 */
(() => {
  'use strict';

  const VERSION = '1.13.0';
  const REQUEST_SOURCE = 'fatris-ext:request';
  const RESPONSE_SOURCE = 'fatris-ext:response';
  const STATE_SOURCE = 'fatris-ext:state';
  const ALLOWED_PATHS = Object.freeze([
    '/api/entry-permit/challenge',
    '/api/entry-permit/session',
    '/api/entry-permit/permit',
    '/api/entry-permit/captcha/refresh',
    '/api/fstar-permit/challenge',
    '/api/fstar-permit/session',
    '/api/fstar-permit/permit',
    '/api/fstar-permit/captcha/refresh',
  ]);
  const MAX_RESPONSE_BYTES = 24 * 1024;
  const MAX_REQUEST_BODY_BYTES = 256 * 1024;
  const MAX_TOKEN_LENGTH = 8192;
  const REQUEST_TIMEOUT_MS = 20_000;
  const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
  const ERROR_CODE_PATTERN = /^EXT_[A-Z0-9_]{1,64}$/;
  const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

  // Avoid re-installing a duplicate API if the script is evaluated twice.
  try {
    const existing = window.__fatrisExt;
    if (
      existing &&
      existing.version === VERSION &&
      typeof existing.request === 'function' &&
      typeof existing.getState === 'function'
    ) {
      return;
    }
  } catch {
    // Ignore a hostile/broken getter and continue installing our own API.
  }

  /** @type {Map<string, { resolve: Function, reject: Function, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  let requestCounter = 0;
  let lastState = null;

  function bridgeError(code, message) {
    const error = new Error(message);
    error.name = 'FatrisBridgeError';
    error.code = code;
    return error;
  }

  function randomHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function makeRequestId() {
    try {
      const cryptoObj = globalThis.crypto;
      if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
        return cryptoObj.randomUUID();
      }
      if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        cryptoObj.getRandomValues(bytes);
        return `r-${randomHex(bytes)}`;
      }
    } catch {
      // Fall through to a non-crypto unique id.
    }
    requestCounter += 1;
    return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${requestCounter}`;
  }

  function utf8ByteLength(text) {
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
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function isAllowedPath(path) {
    return typeof path === 'string' && ALLOWED_PATHS.includes(path);
  }

  function cleanLocalPath() {
    try {
      const p = window.location.pathname;
      if (typeof p === 'string' && p.startsWith('/') && !p.startsWith('//')) {
        return p.slice(0, 512) || '/';
      }
    } catch {
      // Ignore and use root.
    }
    return '/';
  }

  function fallbackState() {
    return {
      schemaVersion: 1,
      bestEffort: true,
      available: false,
      extensionId: null,
      updatedAt: 0,
      path: cleanLocalPath(),
      ready: { walletButton: false, connectButton: false, entryButton: false, captchaPrompt: false },
      counts: {
        buttons: 0,
        links: 0,
        inputs: 0,
        roleButtons: 0,
        textareas: 0,
        canvases: 0,
        images: 0,
        dialogs: 0,
        forms: 0,
      },
      captcha: { detected: false, textHint: false, inputPresent: false, promptPresent: false },
    };
  }

  // A page script could overwrite data-fatris-ext, so the bridge only trusts
  // JSON that parses to a plain object; otherwise it falls back to the latest
  // state broadcast or an explicit `available:false` fallback.
  function getState() {
    try {
      const root = document.documentElement;
      const raw = root && root.dataset ? root.dataset.fatrisExt : undefined;
      if (typeof raw === 'string' && raw.length > 0) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Fall through to the last broadcast / fallback.
    }
    if (lastState && typeof lastState === 'object' && !Array.isArray(lastState)) {
      try {
        return structuredClone(lastState);
      } catch {
        return lastState;
      }
    }
    return fallbackState();
  }

  /**
   * Same-origin request helper.
   * @param {string} path one of the eight exact allowlisted paths (V9 + FStar)
   * @param {{ method?: 'POST', body?: unknown, token?: string }} [options]
   * @returns {Promise<{ status: number, ok: boolean, body: any }>}
   */
  function request(path, options = {}) {
    return new Promise((resolve, reject) => {
      try {
        if (!isAllowedPath(path)) {
          throw bridgeError('EXT_DISALLOWED_PATH', 'API path is not in the allowlist');
        }
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
          throw bridgeError('EXT_INVALID_REQUEST', 'options must be an object');
        }
        const method = options.method === undefined ? 'POST' : options.method;
        if (method !== 'POST') {
          throw bridgeError('EXT_METHOD_NOT_ALLOWED', 'Only POST requests are allowed');
        }

        let token = '';
        if (options.token !== undefined && options.token !== null) {
          if (
            typeof options.token !== 'string' ||
            options.token.length > MAX_TOKEN_LENGTH ||
            CONTROL_CHARS_PATTERN.test(options.token)
          ) {
            throw bridgeError('EXT_INVALID_TOKEN', 'token must be a short string without control characters');
          }
          token = options.token.trim();
        }

        let bodyText;
        if (options.body !== undefined) {
          if (typeof options.body === 'string') {
            bodyText = options.body;
          } else {
            try {
              bodyText = JSON.stringify(options.body);
            } catch {
              throw bridgeError('EXT_INVALID_BODY', 'body must be JSON-serializable');
            }
            if (typeof bodyText !== 'string') {
              throw bridgeError('EXT_INVALID_BODY', 'body must be JSON-serializable');
            }
          }
          if (utf8ByteLength(bodyText) > MAX_REQUEST_BODY_BYTES) {
            throw bridgeError('EXT_BODY_TOO_LARGE', 'Request body exceeds the 256 KiB bridge limit');
          }
        }

        const id = makeRequestId();
        if (!REQUEST_ID_PATTERN.test(id)) {
          throw bridgeError('EXT_INTERNAL_ERROR', 'Could not allocate a request id');
        }

        const message = { source: REQUEST_SOURCE, id, path, method: 'POST' };
        if (token !== '') message.token = token;
        if (bodyText !== undefined) message.bodyText = bodyText;

        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(bridgeError('EXT_TIMEOUT', `Request timed out after ${REQUEST_TIMEOUT_MS}ms`));
        }, REQUEST_TIMEOUT_MS);

        pending.set(id, { resolve, reject, timer });

        try {
          window.postMessage(message, '*');
        } catch {
          pending.delete(id);
          clearTimeout(timer);
          throw bridgeError('EXT_BRIDGE_ERROR', 'Could not post request to the content script');
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  function handleResponse(data) {
    const id = data.id;
    if (typeof id !== 'string' || !REQUEST_ID_PATTERN.test(id)) return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);

    if (typeof data.error === 'string' && data.error !== '') {
      const code = ERROR_CODE_PATTERN.test(data.error) ? data.error : 'EXT_BRIDGE_ERROR';
      entry.reject(bridgeError(code, 'Page-context request failed'));
      return;
    }

    const status = data.status;
    if (typeof status !== 'number' || !Number.isFinite(status) || status <= 0) {
      entry.reject(bridgeError('EXT_BRIDGE_ERROR', 'Malformed response from the content script'));
      return;
    }

    const bodyText = typeof data.bodyText === 'string' ? data.bodyText : '';
    if (utf8ByteLength(bodyText) > MAX_RESPONSE_BYTES) {
      entry.reject(bridgeError('EXT_RESPONSE_TOO_LARGE', 'Response body exceeds the 24 KiB limit'));
      return;
    }

    let body = null;
    if (bodyText.length > 0) {
      try {
        body = JSON.parse(bodyText);
      } catch {
        // Keep non-JSON error pages as raw text (HTTP status still available).
        body = bodyText;
      }
    }

    entry.resolve({ status, ok: data.ok === true, body });
  }

  function onWindowMessage(event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.source === STATE_SOURCE) {
      const state = data.state;
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        lastState = state;
      }
      return;
    }

    if (data.source !== RESPONSE_SOURCE) return;
    handleResponse(data);
  }

  window.addEventListener('message', onWindowMessage);

  const api = Object.freeze({ version: VERSION, request, getState });
  try {
    Object.defineProperty(window, '__fatrisExt', {
      value: api,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    try {
      window.__fatrisExt = api;
    } catch {
      // A hostile page may have locked the property; nothing more we can do.
    }
  }
})();
