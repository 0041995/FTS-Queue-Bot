/**
 * Fatris Page Bridge — isolated-world content script, document_start.
 *
 * Responsibilities:
 *   1. Message bridge: receive tagged window.postMessage requests from
 *      page-bridge.js, validate them, perform the same-origin fetch, and post
 *      back a tagged response { ok, status, bodyText } (or an error code).
 *      Only the eight exact permit paths (four V9 /api/entry-permit/... and
 *      four FStar /api/fstar-permit/...) + POST are accepted.
 *      Script-written fetch headers are ONLY `content-type: application/json`
 *      and, when a token is supplied, `authorization: Bearer <token>`.
 *      credentials is 'same-origin'; Origin/Referer/User-Agent/Sec-Fetch-*
 *      are left to the browser and never set here.
 *   2. Best-effort page state probe: generic DOM counts + readiness/captcha
 *      clues written as public JSON to document.documentElement.dataset
 *      .fatrisExt (attribute data-fatris-ext), broadcast to page-bridge, and
 *      reported to background.js as {type:'FATRIS_PAGE_STATE', state}.
 *
 * Never logs, stores or puts into the DOM: tokens, cookies, captcha answers,
 * request bodies or raw page text. `dataset.fatrisExt` contains only the
 * bounded booleans/counters/path described below.
 *
 * Content scripts are classic scripts, so the small validators here mirror
 * src/protocol.js and page-bridge.js without importing them.
 */
(() => {
  'use strict';

  const VERSION = '1.14.0';
  const REQUEST_SOURCE = 'fatris-ext:request';
  const RESPONSE_SOURCE = 'fatris-ext:response';
  const STATE_SOURCE = 'fatris-ext:state';
  const PAGE_STATE_MESSAGE = 'FATRIS_PAGE_STATE';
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
  const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
  const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;
  const CAPTCHA_TEXT_PATTERN = /验证码|captcha/i;
  const MAX_COUNT_VALUE = 1_000_000;
  const MAX_SCANNED_TEXT_LENGTH = 500_000;

  /*
   * Best-effort candidate selectors. The live /dapp/game DOM is not under our
   * control and may change at any time, so these are deliberately heuristic
   * lists: a `ready.*` flag means "at least one candidate matched a visible
   * element", never a guarantee that the element is the real target.
   * Add/extend candidates here if the page UI changes.
   */
  const READY_SELECTORS = Object.freeze({
    walletButton: Object.freeze([
      ':is(button, [role="button"], a)[data-testid*="wallet" i]',
      '[data-testid="rk-account-button"]',
      ':is(button, [role="button"], a)[data-testid*="account" i]',
      ':is(button, [role="button"], a)[aria-label*="wallet" i]',
      ':is(button, [role="button"], a)[aria-label*="钱包"]',
      ':is(button, [role="button"], a)[aria-label*="账户"]',
      ':is(button, [role="button"], a)[title*="wallet" i]',
      ':is(button, [role="button"], a)[title*="钱包"]',
      'button[id*="wallet" i]',
      'button[id*="account" i]',
      ':is(button, [role="button"], a)[class*="wallet" i]',
    ]),
    connectButton: Object.freeze([
      ':is(button, [role="button"], a)[data-testid*="connect" i]',
      '[data-testid="rk-connect-button"]',
      ':is(button, [role="button"], a)[aria-label*="connect" i]',
      ':is(button, [role="button"], a)[aria-label*="连接钱包"]',
      ':is(button, [role="button"], a)[aria-label*="连接"]',
      ':is(button, [role="button"], a)[title*="connect" i]',
      ':is(button, [role="button"], a)[title*="连接钱包"]',
      ':is(button, [role="button"], a)[title*="连接"]',
      ':is(button, [role="button"], a)[id*="connect" i]',
      ':is(button, [role="button"], a)[class*="connect" i]',
    ]),
    entryButton: Object.freeze([
      ':is(button, [role="button"], a)[data-testid*="entry" i]',
      ':is(button, [role="button"], a)[data-testid*="enter" i]',
      ':is(button, [role="button"], a)[data-testid*="join" i]',
      ':is(button, [role="button"], a)[data-testid*="start" i]',
      ':is(button, [role="button"], a)[data-testid*="play" i]',
      ':is(button, [role="button"], a)[aria-label*="进入"]',
      ':is(button, [role="button"], a)[aria-label*="开始"]',
      ':is(button, [role="button"], a)[aria-label*="入场"]',
      ':is(button, [role="button"], a)[aria-label*="参与"]',
      ':is(button, [role="button"], a)[aria-label*="enter" i]',
      ':is(button, [role="button"], a)[aria-label*="entry" i]',
      ':is(button, [role="button"], a)[aria-label*="join" i]',
      ':is(button, [role="button"], a)[aria-label*="start" i]',
      ':is(button, [role="button"], a)[aria-label*="play" i]',
      ':is(button, [role="button"], a)[title*="进入"]',
      ':is(button, [role="button"], a)[title*="开始"]',
      ':is(button, [role="button"], a)[title*="入场"]',
      ':is(button, [role="button"], a)[title*="参与"]',
      ':is(button, [role="button"], a)[title*="enter" i]',
      ':is(button, [role="button"], a)[title*="join" i]',
      ':is(button, [role="button"], a)[title*="start" i]',
      ':is(button, [role="button"], a)[title*="play" i]',
      ':is(button, [role="button"], a)[id*="entry" i]',
      ':is(button, [role="button"], a)[id*="enter" i]',
      ':is(button, [role="button"], a)[id*="join" i]',
      ':is(button, [role="button"], a)[id*="start" i]',
      ':is(button, [role="button"], a)[id*="play" i]',
      ':is(button, [role="button"], a)[class*="entry" i]',
      ':is(button, [role="button"], a)[class*="join" i]',
    ]),
    captchaPrompt: Object.freeze([
      'input[name*="captcha" i]',
      'input[id*="captcha" i]',
      'input[placeholder*="验证码"]',
      'input[placeholder*="captcha" i]',
      'input[aria-label*="验证码"]',
      'input[aria-label*="captcha" i]',
      'textarea[name*="captcha" i]',
      '[data-testid*="captcha" i]',
      '[id*="captcha" i]',
      '[class*="captcha" i]',
      'iframe[src*="captcha" i]',
      'iframe[title*="captcha" i]',
      'iframe[title*="验证码"]',
      'img[src*="captcha" i]',
      'img[alt*="captcha" i]',
      'img[alt*="验证码"]',
      '[aria-label*="captcha" i]',
      '[aria-label*="验证码"]',
      '[title*="captcha" i]',
      '[title*="验证码"]',
      '[aria-label*="人机验证"]',
      '[aria-label*="安全验证"]',
      '[title*="人机验证"]',
      '[title*="安全验证"]',
    ]),
  });

  const READY_QUERIES = Object.freeze(
    Object.fromEntries(Object.entries(READY_SELECTORS).map(([key, list]) => [key, list.join(',')])),
  );

  /* Raw DOM counts (hidden/template nodes included); keys are part of the public schema. */
  const COUNT_SELECTORS = Object.freeze({
    buttons: 'button',
    links: 'a',
    inputs: 'input',
    roleButtons: '[role="button"]',
    textareas: 'textarea',
    canvases: 'canvas',
    images: 'img',
    dialogs: 'dialog, [role="dialog"], [aria-modal="true"]',
    forms: 'form',
  });

  const CAPTCHA_INPUT_SELECTOR = 'input[name*="captcha" i]';

  // ---------------------------------------------------------------------------
  // Small validation / encoding helpers (mirrors of src/protocol.js)
  // ---------------------------------------------------------------------------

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

  function makeErrorResponse(id, code, status = 0) {
    return {
      source: RESPONSE_SOURCE,
      id,
      ok: false,
      status: typeof status === 'number' && Number.isFinite(status) && status > 0 ? Math.floor(status) : 0,
      bodyText: '',
      error: code,
    };
  }

  // ---------------------------------------------------------------------------
  // Same-origin fetch helper
  // ---------------------------------------------------------------------------

  async function readResponseTextLimited(response, limit) {
    try {
      const headers = response.headers;
      const contentLength = headers && typeof headers.get === 'function' ? headers.get('content-length') : null;
      if (typeof contentLength === 'string' && /^\d+$/.test(contentLength) && Number(contentLength) > limit) {
        try {
          if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
        } catch {
          // Body may already be locked/disturbed; the limit decision still stands.
        }
        return { ok: false, tooLarge: true, text: '' };
      }
    } catch {
      // Header inspection is best-effort; enforce the limit while reading below.
    }

    if (
      response.body &&
      typeof response.body.getReader === 'function' &&
      typeof TextDecoder === 'function'
    ) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let totalBytes = 0;
      let text = '';
      try {
        for (;;) {
          const chunk = await reader.read();
          if (!chunk || chunk.done) break;
          const value = chunk.value;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > limit) {
              try {
                await reader.cancel();
              } catch {
                // Ignore cancellation failures.
              }
              return { ok: false, tooLarge: true, text: '' };
            }
            text += decoder.decode(value, { stream: true });
          }
        }
        text += decoder.decode();
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore release failures.
        }
      }
      if (utf8ByteLength(text) > limit) return { ok: false, tooLarge: true, text: '' };
      return { ok: true, tooLarge: false, text };
    }

    // Fallback for environments without a readable stream body.
    const text = await response.text();
    if (utf8ByteLength(text) > limit) return { ok: false, tooLarge: true, text: '' };
    return { ok: true, tooLarge: false, text };
  }

  /**
   * Validate a bridge request and execute it. Returns a response message
   * (never throws for expected conditions; never contains the token/body).
   */
  async function performRequest(data, id) {
    if (!isAllowedPath(data.path)) return makeErrorResponse(id, 'EXT_INVALID_REQUEST');
    if (data.method !== 'POST') return makeErrorResponse(id, 'EXT_INVALID_REQUEST');

    let token = '';
    if (data.token !== undefined && data.token !== null) {
      if (
        typeof data.token !== 'string' ||
        data.token.length > MAX_TOKEN_LENGTH ||
        CONTROL_CHARS_PATTERN.test(data.token)
      ) {
        return makeErrorResponse(id, 'EXT_INVALID_REQUEST');
      }
      token = data.token.trim();
    }

    let bodyText;
    if (data.bodyText !== undefined) {
      if (typeof data.bodyText !== 'string') return makeErrorResponse(id, 'EXT_INVALID_REQUEST');
      if (utf8ByteLength(data.bodyText) > MAX_REQUEST_BODY_BYTES) {
        return makeErrorResponse(id, 'EXT_INVALID_REQUEST');
      }
      bodyText = data.bodyText;
    }

    // Only these headers are script-authored. Origin/Referer/User-Agent/
    // Sec-Fetch-* are intentionally left for the browser to generate.
    const headers = { 'content-type': 'application/json' };
    if (token !== '') headers.authorization = `Bearer ${token}`;

    // Path is the exact allowlisted relative path; no URL construction here.
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      headers,
    };
    if (bodyText !== undefined) init.body = bodyText;

    let response;
    try {
      response = await fetch(data.path, init);
    } catch {
      // Do not include the thrown error text: it may contain request details.
      return makeErrorResponse(id, 'EXT_NETWORK_ERROR', 0);
    }

    const status = typeof response.status === 'number' && Number.isFinite(response.status) ? response.status : 0;

    let read;
    try {
      read = await readResponseTextLimited(response, MAX_RESPONSE_BYTES);
    } catch {
      return makeErrorResponse(id, 'EXT_RESPONSE_READ_ERROR', status);
    }
    if (!read || read.ok !== true) {
      return makeErrorResponse(id, 'EXT_RESPONSE_TOO_LARGE', status);
    }

    return {
      source: RESPONSE_SOURCE,
      id,
      ok: response.ok === true,
      status,
      bodyText: read.text,
    };
  }

  async function handleRequestMessage(data) {
    const id = data.id;
    if (typeof id !== 'string' || !REQUEST_ID_PATTERN.test(id)) return;

    let response;
    try {
      response = await performRequest(data, id);
    } catch {
      response = makeErrorResponse(id, 'EXT_INTERNAL_ERROR', 0);
    }

    try {
      window.postMessage(response, '*');
    } catch {
      // Page is going away; nothing else to do.
    }
  }

  // ---------------------------------------------------------------------------
  // Best-effort page state probe
  // ---------------------------------------------------------------------------

  function getExtensionId() {
    try {
      if (typeof chrome !== 'undefined' && chrome && chrome.runtime && typeof chrome.runtime.id === 'string') {
        return chrome.runtime.id;
      }
    } catch {
      // Extension context may have been invalidated.
    }
    return null;
  }

  function safePathname() {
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

  function isVisibleElement(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (el.hidden === true) return false;
      if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]')) return false;
    } catch {
      // Fall through to layout checks.
    }

    try {
      const rects = el.getClientRects();
      if (!rects || rects.length === 0) return false;
    } catch {
      return false;
    }

    try {
      const view = el.ownerDocument && el.ownerDocument.defaultView;
      const style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : null;
      if (style) {
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        if (style.opacity === '0') return false;
      }
    } catch {
      // Layout existence is enough when computed style is unavailable.
    }
    return true;
  }

  function hasVisibleMatch(selector) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch {
      return false;
    }
    for (let i = 0; i < nodes.length; i += 1) {
      if (isVisibleElement(nodes[i])) return true;
    }
    return false;
  }

  function visibleTextHasCaptchaHint() {
    try {
      const body = document.body;
      if (!body) return false;
      const raw = typeof body.innerText === 'string' ? body.innerText : (body.textContent || '');
      return CAPTCHA_TEXT_PATTERN.test(raw.slice(0, MAX_SCANNED_TEXT_LENGTH));
    } catch {
      return false;
    }
  }

  function probeState() {
    const ready = {};
    for (const key of Object.keys(READY_SELECTORS)) {
      ready[key] = hasVisibleMatch(READY_QUERIES[key]);
    }

    const counts = {};
    for (const [key, selector] of Object.entries(COUNT_SELECTORS)) {
      let count = 0;
      try {
        count = document.querySelectorAll(selector).length;
      } catch {
        count = 0;
      }
      counts[key] = Math.min(MAX_COUNT_VALUE, Math.max(0, Math.floor(count)));
    }

    let inputPresent = false;
    try {
      inputPresent = document.querySelector(CAPTCHA_INPUT_SELECTOR) !== null;
    } catch {
      inputPresent = false;
    }
    const textHint = visibleTextHasCaptchaHint();
    const promptPresent = ready.captchaPrompt === true;

    return {
      schemaVersion: 1,
      bestEffort: true,
      available: true,
      extensionId: getExtensionId(),
      updatedAt: Date.now(),
      path: safePathname(),
      ready: {
        walletButton: ready.walletButton === true,
        connectButton: ready.connectButton === true,
        entryButton: ready.entryButton === true,
        captchaPrompt: promptPresent,
      },
      counts,
      captcha: {
        detected: textHint || inputPresent || promptPresent,
        textHint,
        inputPresent,
        promptPresent,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Publishing: dataset + page-bridge broadcast + background notification
  // ---------------------------------------------------------------------------

  let lastState = null;
  let lastSignature = '';
  let updateTimer = null;

  function stateSignature(state) {
    // updatedAt alone is not a meaningful change; do not spam storage/badges.
    const comparable = { ...state };
    delete comparable.updatedAt;
    return JSON.stringify(comparable);
  }

  function ensureDataset(state) {
    try {
      const root = document.documentElement;
      if (!root || !root.dataset) return;
      const text = JSON.stringify(state);
      if (root.dataset.fatrisExt !== text) root.dataset.fatrisExt = text;
    } catch {
      // A hostile page may freeze DOM attributes; retry on the next probe.
    }
  }

  function broadcastState(state) {
    try {
      window.postMessage({ source: STATE_SOURCE, state }, '*');
    } catch {
      // Ignore postMessage failures.
    }
  }

  function notifyBackground(state) {
    try {
      if (typeof chrome === 'undefined' || !chrome || !chrome.runtime) return;
      if (typeof chrome.runtime.sendMessage !== 'function') return;
      const maybe = chrome.runtime.sendMessage({ type: PAGE_STATE_MESSAGE, state });
      if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {});
    } catch {
      // Service worker unavailable or extension context invalidated.
    }
  }

  function publishState() {
    let state;
    try {
      state = probeState();
    } catch {
      return lastState;
    }
    const signature = stateSignature(state);

    if (lastState !== null && signature === lastSignature) {
      // Unchanged: keep the original updatedAt, but repair the dataset if
      // something removed/tampered with it.
      ensureDataset(lastState);
      return lastState;
    }

    lastState = state;
    lastSignature = signature;
    ensureDataset(state);
    broadcastState(state);
    notifyBackground(state);
    return state;
  }

  function scheduleStateUpdate() {
    if (updateTimer !== null) return;
    updateTimer = setTimeout(() => {
      updateTimer = null;
      publishState();
    }, 150);
  }

  function installStateObserver() {
    try {
      if (typeof MutationObserver !== 'function') return;
      const target = document.documentElement || document;
      const observer = new MutationObserver(scheduleStateUpdate);
      observer.observe(target, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        // data-fatris-ext is deliberately absent: our own writes must not loop.
        attributeFilter: [
          'class',
          'style',
          'hidden',
          'aria-hidden',
          'disabled',
          'name',
          'role',
          'href',
          'src',
          'alt',
          'aria-label',
          'title',
          'placeholder',
        ],
      });
    } catch {
      // Polling and lifecycle events still keep state reasonably fresh.
    }
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  window.addEventListener('message', (event) => {
    // Only accept messages this window posted to itself, tagged with our
    // request source. Anything from an iframe/other window is ignored.
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== REQUEST_SOURCE) return;
    void handleRequestMessage(data);
  });

  installStateObserver();
  publishState();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => publishState(), { once: true });
  }
  window.addEventListener('load', () => publishState(), { once: true });
  window.addEventListener('popstate', scheduleStateUpdate);
  window.addEventListener('hashchange', scheduleStateUpdate);

  // Safety net for SPA URL/visibility changes that fire no mutation we watch.
  setInterval(() => publishState(), 1000);

  // Keep the version constant referenced for parity with page-bridge/protocol.
  void VERSION;
})();
