import { FatrisError } from '../errors.mjs';
import { buildEnvironmentInitScript } from '../environment/profiles.mjs';
import { sleep } from '../util.mjs';
import { isAllowedPermitPath, joinPermitUrl } from '../http/headers.mjs';

/**
 * Element-level page adapter over CDP. It never waits for networkidle or the load event.
 * Readiness is decided solely by the target element's existence/visibility/enabled state.
 */
export class PageAdapter {
  constructor({ cdp, sessionId, targetId, config, logger = null, proxyCredentials = null, baseUrl = null, defaultTimeoutMs = 15000 } = {}) {
    if (!cdp || !sessionId) throw new FatrisError('PAGE_ADAPTER_INVALID', 'PageAdapter 需要 CDP session');
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.config = config;
    this.logger = logger;
    this.proxyCredentials = proxyCredentials;
    this.baseUrl = baseUrl || config?.network?.permitBaseUrl || '';
    this.timeoutMs = defaultTimeoutMs;
    this.extensionId = null;
    this.pageUrl = null;
    this.initialized = false;
    this._offs = [];
    this._dialogHandled = false;
  }

  async init() {
    if (this.initialized) return this;
    await this.cdp.send('Page.enable', {}, this.sessionId);
    await this.cdp.send('Runtime.enable', {}, this.sessionId);
    this.initialized = true;
    if (this.proxyCredentials) await this._installProxyAuth();
    return this;
  }

  async _installProxyAuth() {
    const creds = this.proxyCredentials;
    // Only invoked when the proxy URL actually carried credentials. Chrome's proxy auth prompt
    // is surfaced through Fetch.authRequired; handle it without ever logging the credentials.
    this.cdp.onSession(this.sessionId, 'Fetch.requestPaused', (params) => {
      this.cdp.send('Fetch.continueRequest', { requestId: params.requestId }, this.sessionId).catch(() => {});
    });
    this.cdp.onSession(this.sessionId, 'Fetch.authRequired', (params) => {
      const isProxy = params.authChallenge?.source === 'Proxy';
      if (isProxy && creds.username != null) {
        this.cdp.send('Fetch.continueWithAuth', {
          requestId: params.requestId,
          authChallengeResponse: { response: 'ProvideCredentials', username: creds.username, password: creds.password ?? '' },
        }, this.sessionId).catch(() => {});
      } else {
        this.cdp.send('Fetch.continueWithAuth', { requestId: params.requestId, authChallengeResponse: { response: 'CancelAuth' } }, this.sessionId).catch(() => {});
      }
    });
    await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests: true }, this.sessionId);
  }

  async evaluate(expression, { awaitPromise = false, returnByValue = true, timeoutMs = this.timeoutMs, userGesture = false } = {}) {
    let result;
    try {
      result = await this.cdp.send('Runtime.evaluate', {
        expression: String(expression),
        awaitPromise,
        returnByValue,
        userGesture,
        allowUnsafeEvalBlockedByCSP: false,
      }, this.sessionId, { timeoutMs });
    } catch (err) {
      throw err; // CDP errors already carry method + timeout info
    }
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page script exception';
      const details = { description: String(desc).slice(0, 500) };
      if (result.exceptionDetails.exception?.className) details.className = result.exceptionDetails.exception.className;
      throw new FatrisError('PAGE_SCRIPT_ERROR', `页面脚本执行失败：${details.className || 'Error'}`, { details });
    }
    return result.result?.value;
  }

  onEvent(method, handler) {
    const off = this.cdp.onSession(this.sessionId, method, handler);
    this._offs.push(off);
    return off;
  }

  async applyEnvironment(env, { fullVersion = null } = {}) {
    if (!env) return;
    try {
      const bits = String(fullVersion || `${env.chromeMajor}.0.0.0`).split('.');
      const major = String(bits[0]);
      const platformVersion = env.kind === 'windows' ? '10.0.0' : env.kind === 'termux' ? '6.1.0' : '6.8.0';
      const metadata = {
        brands: [
          { brand: 'Chromium', version: major },
          { brand: 'Google Chrome', version: major },
          { brand: 'Not_A Brand', version: '24' },
        ],
        fullVersionList: [
          { brand: 'Chromium', version: fullVersion || `${major}.0.0.0` },
          { brand: 'Google Chrome', version: fullVersion || `${major}.0.0.0` },
          { brand: 'Not_A Brand', version: '24.0.0.0' },
        ],
        fullVersion: fullVersion || `${major}.0.0.0`,
        platform: env.platformLabel,
        platformVersion,
        architecture: env.architecture,
        model: '',
        mobile: false,
        bitness: '64',
        wow64: false,
      };
      const steps = [
        ['Emulation.setUserAgentOverride', { userAgent: env.userAgent, acceptLanguage: env.locale, platform: env.platform, userAgentMetadata: metadata }],
        ['Emulation.setLocaleOverride', { locale: env.locale }],
        ['Emulation.setTimezoneOverride', { timezoneId: env.timezone }],
        ['Emulation.setDeviceMetricsOverride', {
          width: env.viewport.width,
          height: env.viewport.height,
          deviceScaleFactor: env.deviceScaleFactor,
          mobile: false,
          screenWidth: env.screen.width,
          screenHeight: env.screen.height,
          positionX: 0,
          positionY: 0,
          dontSetVisibleSize: false,
        }],
        ['Emulation.setTouchEmulationEnabled', { enabled: Boolean(env.hasTouch), ...(env.hasTouch ? { maxTouchPoints: env.maxTouchPoints } : {}) }],
        ['Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: env.hardwareConcurrency }],
        ['Emulation.setCPUThrottlingRate', { rate: env.cpuThrottle }],
      ];
      for (const [method, params] of steps) {
        // Emulation calls are idempotent; retry once on a transient CI/CDP timeout. Slow Windows
        // runners with two cold Chromium launches can exceed an 8s response window.
        let lastErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try { await this.cdp.send(method, params, this.sessionId, { timeoutMs: 30000 }); lastErr = null; break; }
          catch (err) { lastErr = err; if (err.code !== 'CDP_TIMEOUT') throw err; await sleep(250); }
        }
        if (lastErr) throw lastErr;
      }
      const script = buildEnvironmentInitScript(env);
      await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: script }, this.sessionId);
      this.environmentApplied = true;
    } catch (err) {
      this.environmentApplied = false;
      throw new FatrisError('ENV_APPLY_FAILED', `无法应用环境画像：${err.message}`, { cause: err });
    }
  }

  async navigate(url, { timeoutMs = this.timeoutMs } = {}) {
    const res = await this.cdp.send('Page.navigate', { url: String(url) }, this.sessionId, { timeoutMs });
    if (res.errorText) throw new FatrisError('NAVIGATION_FAILED', `页面导航失败：${res.errorText}`);
    this.pageUrl = String(url);
    return res;
  }

  async currentOrigin() {
    return this.evaluate('location.origin');
  }

  async getUrl() {
    return this.evaluate('location.href');
  }

  /** Wait only for the new document's origin to commit (not for load/networkidle). */
  async waitForOrigin(expectedOrigin, { timeoutMs = this.timeoutMs, pollMs = 40 } = {}) {
    const started = Date.now();
    let last = null;
    while (Date.now() - started <= timeoutMs) {
      try { last = await this.currentOrigin(); } catch { last = null; }
      if (last === expectedOrigin) return true;
      await sleep(pollMs);
    }
    throw new FatrisError('NAVIGATION_ORIGIN_TIMEOUT', `页面未在 ${timeoutMs}ms 内进入目标源`, { details: { expectedOrigin, lastOrigin: last } });
  }

  async waitForSelector(selector, { state = 'visible', timeoutMs = null, pollMs = 40 } = {}) {
    const limit = timeoutMs ?? this.config?.browser?.selectorTimeoutMs ?? 5000;
    const started = Date.now();
    let last = null;
    const sel = JSON.stringify(String(selector));
    const expr = `(() => {
      const el = document.querySelector(${sel});
      if (!el) return { found: false, visible: false, enabled: false };
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const visible = s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0 && r.width > 0 && r.height > 0;
      const enabled = !(el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]'));
      return { found: true, visible, enabled, tag: el.tagName, text: (el.innerText || el.textContent || '').trim().slice(0, 160) };
    })()`;
    while (Date.now() - started <= limit) {
      try {
        last = await this.evaluate(expr, { timeoutMs: Math.max(1000, Math.min(3000, limit)) });
      } catch (err) {
        last = { found: false, visible: false, enabled: false, error: err.code || 'EVAL_FAILED' };
      }
      const ok = state === 'attached' ? last?.found : state === 'visible' ? Boolean(last?.found && last?.visible) : Boolean(last?.found && last?.visible && last?.enabled);
      if (ok) return last;
      await sleep(pollMs);
    }
    const reason = state === 'attached' ? '元素未出现在 DOM' : state === 'visible' ? '元素未变为可见' : '元素未变为可见且可点击';
    throw new FatrisError('SELECTOR_TIMEOUT', `${reason}：${String(selector).slice(0, 160)}（${limit}ms）`, { details: { selector: String(selector).slice(0, 160), state, timeoutMs: limit, lastState: last } });
  }

  async isVisible(selector) {
    try {
      const res = await this.waitForSelector(selector, { state: 'visible', timeoutMs: 50 });
      return Boolean(res);
    } catch {
      return false;
    }
  }

  async _elementRect(selector) {
    const sel = JSON.stringify(String(selector));
    const res = await this.evaluate(`(() => {
      const el = document.querySelector(${sel});
      if (!el) return { ok: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
    })()`);
    if (!res?.ok || !(res.width > 0) || !(res.height > 0)) throw new FatrisError('ELEMENT_NOT_CLICKABLE', `元素没有可点击区域：${selector}`);
    if (res.x < 0 || res.y < 0 || res.x > res.vw || res.y > res.vh) throw new FatrisError('ELEMENT_NOT_CLICKABLE', `元素中心不在视口内：${selector}`);
    return res;
  }

  /** Real CDP pointer click after element-level readiness; no navigation/load wait. */
  async click(selector, { timeoutMs = null } = {}) {
    await this.waitForSelector(selector, { state: 'interactive', timeoutMs });
    const rect = await this._elementRect(selector);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y }, this.sessionId);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount: 1 }, this.sessionId);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount: 1 }, this.sessionId);
    return { selector, x: rect.x, y: rect.y };
  }

  async fill(selector, value, { timeoutMs = null } = {}) {
    await this.waitForSelector(selector, { state: 'interactive', timeoutMs });
    const sel = JSON.stringify(String(selector));
    const text = JSON.stringify(String(value));
    await this.evaluate(`(() => {
      const el = document.querySelector(${sel});
      if (!el) throw new Error('element missing');
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${text}); else el.value = ${text};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    return true;
  }

  async getText(selector, { timeoutMs = null } = {}) {
    const info = await this.waitForSelector(selector, { state: 'attached', timeoutMs });
    return info?.text || '';
  }

  /** Read the extension's best-effort page state (dataset written by the content script). */
  async getExtensionState() {
    try {
      return await this.evaluate(`(() => {
        const bridge = window.__fatrisExt || null;
        let bridgeState = null;
        try { bridgeState = typeof bridge?.getState === 'function' ? bridge.getState() : null; } catch {}
        let dataset = null;
        try { dataset = JSON.parse(document.documentElement?.dataset?.fatrisExt || 'null'); } catch {}
        const available = Boolean(bridge && typeof bridge.request === 'function' && bridgeState?.available !== false);
        return { available, extensionId: bridgeState?.extensionId || dataset?.extensionId || bridge?.extensionId || null, state: bridgeState, dataset };
      })()`);
    } catch {
      return { available: false, extensionId: null, state: null, dataset: null };
    }
  }

  async postPermitApi({ path, body = {}, token = null, preferExtension = true } = {}) {
    if (!isAllowedPermitPath(path)) throw new FatrisError('PERMIT_PATH_NOT_ALLOWED', `不允许的许可接口路径：${path}`);
    const fullUrl = joinPermitUrl(this.baseUrl, path);
    const fullPath = new URL(fullUrl).pathname;
    const pageOrigin = await this.currentOrigin();
    const apiOrigin = new URL(this.baseUrl).origin;
    const sameOrigin = pageOrigin === apiOrigin;
    if (preferExtension && sameOrigin) {
      const ext = await this.evaluate(`(() => {
        const b = window.__fatrisExt;
        let st = null;
        try { st = typeof b?.getState === 'function' ? b.getState() : null; } catch {}
        const available = Boolean(b && typeof b.request === 'function' && st?.available !== false);
        return { available, id: st?.extensionId || b?.extensionId || null };
      })()`);
      if (ext?.available) {
        this.extensionId = ext.id || this.extensionId;
        let bridgeResult;
        try {
          bridgeResult = await this.evaluate(
            `window.__fatrisExt.request(${JSON.stringify(fullPath)}, { method: 'POST', body: ${JSON.stringify(body ?? {})}, token: ${JSON.stringify(token)} })`,
            { awaitPromise: true, timeoutMs: this.timeoutMs + 10000 },
          );
        } catch (err) {
          // Do NOT fall through to a second fetch here: a timed-out bridge request may already have
          // reached the server and a duplicate permit POST can consume a one-time permit.
          throw new FatrisError('EXT_BRIDGE_FAILED', `扩展页面桥接失败：${err.message}`, { cause: err });
        }
        if (!bridgeResult || typeof bridgeResult.status !== 'number') {
          throw new FatrisError('EXT_BRIDGE_FAILED', '扩展页面桥接返回了无效响应');
        }
        let parsedBody = bridgeResult.body;
        if (typeof parsedBody === 'string') {
          try { parsedBody = JSON.parse(parsedBody); } catch { /* keep text for error parsing */ }
        }
        return { status: bridgeResult.status, body: parsedBody, via: 'extension-page-fetch' };
      }
    }
    const script = `(async () => {
      const headers = { 'content-type': 'application/json' };
      ${token ? `headers.authorization = 'Bearer ' + ${JSON.stringify(String(token))};` : ''}
      let response;
      try {
        response = await fetch(${JSON.stringify(fullUrl)}, { method: 'POST', headers, body: JSON.stringify(${JSON.stringify(body ?? {})}), credentials: 'same-origin' });
      } catch (e) {
        return { error: { code: 'PAGE_FETCH_FAILED', message: String(e && e.message || e) } };
      }
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) return { error: { code: 'PAGE_RESPONSE_TOO_LARGE', message: 'response too large' } };
      let parsed = text;
      try { parsed = text ? JSON.parse(text) : {}; } catch {}
      return { status: response.status, body: parsed };
    })()`;
    const res = await this.evaluate(script, { awaitPromise: true, timeoutMs: this.timeoutMs + 10000 });
    if (res?.error) throw new FatrisError(res.error.code || 'PAGE_FETCH_FAILED', `页面上下文请求失败：${String(res.error.message || '').slice(0, 200)}`);
    if (!res || typeof res.status !== 'number') throw new FatrisError('PAGE_FETCH_FAILED', '页面上下文请求返回无效响应');
    return { status: res.status, body: res.body, via: 'page-fetch' };
  }

  async close() {
    for (const off of this._offs.splice(0)) { try { off(); } catch { /* ignore */ } }
  }
}
