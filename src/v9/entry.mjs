import fs from 'node:fs';
import path from 'node:path';
import { FatrisError, CaptchaPausedError } from './errors.mjs';
import { sleep } from './util.mjs';
import { detectPlatform, defaultExtensionDir } from './platform.mjs';
import { buildMinimalHeaders } from './http/headers.mjs';
import { EntryPermitClient, createNodeTransport } from './permit/client.mjs';
import { CaptchaManager } from './captcha/manager.mjs';
import { createDisabledStrategy } from './captcha/strategies.mjs';
import { createAutoStrategy, SOLVER_DIR_NAME } from './captcha/auto-solver.mjs';
import { LocalWalletAdapter } from './wallet/adapters.mjs';
import { validatePermit } from './chain/guards.mjs';
import { createEnvironmentProfile } from './environment/profiles.mjs';
import { launchBrowser } from './browser/launcher.mjs';
import { ensureManagedBrowser, extractZipBuffer, getChromeForTestingInfo, resolveSystemBrowser, downloadFile } from './browser/installer.mjs';
import { buildEnvironmentInitScript } from './environment/profiles.mjs';
import { parseCaptchaDetails } from './captcha/parse.mjs';
import * as OPS from './ops/index.mjs';

const CAPTCHA_MODES = new Set(['manual', 'local-command', 'external', 'disabled']);
const EXTENSION_MODES = new Set(['auto', 'on', 'off']);

let ctx = null;
let accounts = new Map();
let exitHookInstalled = false;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function truthy(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function makeLogger(raw) {
  const safe = (level, event, message, fields) => {
    try {
      const fn = raw?.logger?.[level] || raw?.logger?.info;
      if (typeof fn === 'function') fn(event, String(message ?? ''), fields || {});
    } catch { /* logging must never break the entry flow */ }
  };
  return {
    debug: (event, message, fields) => { if (raw?.logger?.debug) safe('debug', event, message, fields); },
    info: (event, message, fields) => safe('info', event, message, fields),
    warn: (event, message, fields) => safe('warn', event, message, fields),
    error: (event, message, fields) => safe('error', event, message, fields),
  };
}

function normalizeConfig(raw = {}) {
  const platform = raw.platform || detectPlatform();
  const root = path.resolve(raw.root || process.cwd());
  const extensionMode = EXTENSION_MODES.has(String(raw.extensionMode)) ? String(raw.extensionMode) : 'auto';
  const captchaMode = CAPTCHA_MODES.has(String(raw.captchaMode)) ? String(raw.captchaMode) : 'manual';
  const out = {
    root,
    version: String(raw.version || '1.14.0'),
    gameUrl: String(raw.gameUrl || 'https://fatris.fans/dapp/game'),
    permitApiBase: String(raw.permitApiBase || 'https://fatris.fans/api/entry-permit').replace(/\/+$/, ''),
    fstarGameUrl: String(raw.fstarGameUrl || 'https://fatris.fans/fstar/'),
    fstarApiBase: String(raw.fstarApiBase || 'https://fatris.fans/api/fstar-permit').replace(/\/+$/, ''),
    platform,
    browser: {
      auto: truthy(raw.browserAuto, true),
      autoInstall: truthy(raw.browserAutoInstall, true),
      headless: truthy(raw.browserHeadless, true),
      path: String(raw.browserPath || ''),
      proxy: String(raw.browserProxy || ''),
      envVary: truthy(raw.browserEnvVary, true),
      staggerMs: clampInt(raw.browserStaggerMs, 1200, 0, 30000),
      extensionMode,
      extensionDir: String(raw.extensionDir || ''),
    },
    captcha: {
      // v1.11.0: 只有一个开关(自动识别)；求解器由脚本自动安装/调用
      autoSolve: truthy(raw.captchaAutoSolve, true),
      maxAttempts: clampInt(raw.captchaMaxAttempts, 3, 1, 10),
      backoffBaseMs: clampInt(raw.captchaBackoffMs, 1500, 100, 60000),
      maxBackoffMs: 15000,
      pauseMs: clampInt(raw.captchaPauseMs, 300000, 1000, 86400000),
      refreshBeforeRetry: true,
      solverDir: String(raw.captchaSolverDir || path.join(root, SOLVER_DIR_NAME)),
      solverTimeoutMs: clampInt(raw.captchaSolverTimeoutMs, 60000, 5000, 600000),
    },
    browserTimeouts: {
      pageMs: clampInt(raw.browserPageTimeoutMs, 20000, 1000, 120000),
      launchMs: clampInt(raw.browserLaunchTimeoutMs, 45000, 5000, 300000),
    },
    logger: makeLogger(raw),
  };
  out.captcha.maxBackoffMs = Math.max(out.captcha.maxBackoffMs, out.captcha.backoffBaseMs);
  out.profiles = {
    v9: { id: 'v9', label: 'V9', apiBase: out.permitApiBase, pageUrl: out.gameUrl, captchaRefreshBody: null },
    fstar: { id: 'fstar', label: 'FStar', apiBase: out.fstarApiBase, pageUrl: out.fstarGameUrl, captchaRefreshBody: (room) => ({ room }) },
  };
  return out;
}

// v1.13.0: 每个代理出口对应一个独立受管浏览器进程（独立 user-data-dir + 独立本地中继 + 独立出口 IP）。
// 之前的实现是全账号共用一个浏览器进程，v1.12.0 的"多代理"只在 Node 侧许可请求上用代理，浏览器页面仍走直连。
let browsers = new Map();   // proxyKey -> browser state

function newBrowserState(key, proxy) {
  return {
    key,
    proxy: proxy || null,          // { id?, url, label?, timeoutMs? } 上游代理（含凭证，仅内部使用，绝不写日志）
    handle: null,
    launching: null,
    disabledUntil: 0,
    extensionChecked: false,
    extensionPending: null,
    lastError: null,
    pageFailures: 0,
    relay: null,                   // 本地中继（startLocalRelay 返回）
  };
}

function reset() {
  for (const bs of browsers.values()) {
    try { bs.handle?.child?.kill(); } catch { /* ignore */ }
    try { if (bs.relay) bs.relay.close().catch(() => { }); } catch { /* ignore */ }
  }
  browsers = new Map();
  accounts = new Map();
}

export function configure(raw = {}) {
  reset();
  ctx = normalizeConfig(raw);
  return getStatus();
}

function extensionDirFor() {
  const configured = ctx.browser.extensionDir;
  const candidates = [];
  if (configured) candidates.push(path.resolve(ctx.root, configured));
  // v1.10.0: 优先 dist/extension（构建时已注入公钥 key，得到固定扩展 ID ngpbbjlfpnheagpianioeohabfhgheld）；
  // 源码目录 extension/ 故意不含 key，加载后 ID 会由路径派生，只作 dist 缺失时的兜底。
  candidates.push(path.join(ctx.root, 'dist', 'extension'), path.join(ctx.root, 'extension'));
  const def = defaultExtensionDir({ cwd: ctx.root });
  if (def) candidates.push(def);
  for (const dir of candidates) {
    try { if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir; } catch { /* ignore */ }
  }
  return null;
}

function browserConfigFor(noSandbox = false) {
  return {
    browser: {
      executablePath: '',
      headless: ctx.browser.headless,
      extensionMode: ctx.browser.extensionMode,
      selectorTimeoutMs: 5000,
      pageTimeoutMs: ctx.browserTimeouts.pageMs,
      launchTimeoutMs: ctx.browserTimeouts.launchMs,
      noSandbox: Boolean(noSandbox),
      keepOpen: false,
      userDataRoot: 'browser-profiles',
    },
    network: {
      chainId: 56,
      permitBaseUrl: ctx.permitApiBase,
      gameUrl: ctx.gameUrl,
    },
    logging: {},
  };
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const bs of browsers.values()) {
      const child = bs?.handle?.child;
      try { if (child && !child.killed) child.kill(); } catch { /* ignore */ }
    }
  });
}

function maskProxyForLog(proxy) {
  if (!proxy) return 'direct';
  if (proxy.label) return String(proxy.label);
  try {
    const u = new URL(proxy.url);
    return `${u.protocol}//${u.username || u.password ? '***@' : ''}${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch { return 'proxy'; }
}

function proxyKeyOf(proxy) {
  if (!proxy) return 'direct';
  if (proxy.id) return 'px_' + String(proxy.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  let h = 2166136261;
  const s = String(proxy.url || proxy.label || '');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 'pxh_' + (h >>> 0).toString(16);
}

// 代理模式下的浏览器附加参数: 防止 WebRTC/QUIC 走 UDP 绕过代理泄露真实本机 IP。
const ANTI_LEAK_ARGS = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
];

/** v1.13.0: 每个代理出口一个独立受管浏览器进程（独立 user-data-dir + 独立本地中继 + 独立出口 IP）。 */
async function launchManagedBrowser(bs) {
  const preferExtension = ctx.browser.extensionMode !== 'off' && !ctx.platform.isTermux;
  const usingProxy = Boolean(bs.proxy && bs.proxy.url);
  ctx.logger.info('browser_resolve', `正在定位/准备受管浏览器…${usingProxy ? '（代理出口 ' + maskProxyForLog(bs.proxy) + '）' : ''}`, { auto: ctx.browser.auto, platform: ctx.platform.name, proxy: maskProxyForLog(bs.proxy) });
  const resolved = await ensureManagedBrowser({
    root: ctx.root,
    explicitPath: ctx.browser.path || null,
    autoInstall: ctx.browser.autoInstall,
    platform: ctx.platform,
    env: process.env,
    preferExtension,
    logger: ctx.logger,
    fetchImpl: fetch,
    downloadImpl: downloadFile,
  });
  if (!resolved.path) {
    ctx.logger.warn('browser_unavailable', `未找到可用浏览器：${resolved.reason || '未知原因'}；不阻塞 V9 流程，改用 Node 最小请求头（仅 content-type/authorization）。可在 [18] 浏览器自动化 里设置 BROWSER_PATH 或开启自动安装。`);
    bs.disabledUntil = Date.now() + 300000;
    bs.lastError = resolved.reason || 'browser-unavailable';
    return null;
  }
  const extDir = preferExtension ? extensionDirFor() : null;
  const extNote = ctx.browser.extensionMode === 'off' ? '扩展关闭' : ctx.platform.isTermux ? 'Termux 强制禁用扩展' : (extDir ? '扩展可用（加载结果启动后校验）' : '未找到扩展文件（auto 自动降级）');
  ctx.logger.info('browser_selected', `受管浏览器来源: ${resolved.source}${resolved.version ? ' ' + resolved.version : ''}；${extNote}${usingProxy ? '；出口代理 ' + maskProxyForLog(bs.proxy) : ''}`);
  // v1.13.0: 每个代理一个本地中继（Chrome --proxy-server 不支持 URL 带账号密码 / 有认证的 SOCKS5）。
  // 中继对 Chrome 暴露无认证的 http://127.0.0.1:<port>，由中继负责向上游做 Basic/RFC1929/SOCKS4 userid 认证。
  let launchProxy = null;
  let extraArgs = [];
  if (usingProxy) {
    try {
      if (!bs.relay) bs.relay = await OPS.startLocalRelay({ proxyUrl: bs.proxy.url, timeoutMs: bs.proxy.timeoutMs || null });
      launchProxy = { raw: bs.relay.url };
      extraArgs = ANTI_LEAK_ARGS;
    } catch (err) {
      ctx.logger.warn('proxy_relay_failed', `代理 ${maskProxyForLog(bs.proxy)} 本地中继启动失败：${String(err?.message || err).slice(0, 160)}；该代理暂不可用（绝不降级直连）`);
      bs.disabledUntil = Date.now() + 60000;
      bs.lastError = String(err?.message || err);
      return null;
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const noSandbox = attempt > 0;
    try {
      const handle = await launchBrowser({
        config: browserConfigFor(noSandbox),
        logger: ctx.logger,
        platform: ctx.platform,
        executablePath: resolved.path,
        extensionDir: extDir,
        dataDir: ctx.root,
        profileId: bs.key === 'direct' ? 'autofts-v9' : `autofts-${bs.key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24)}`,
        proxy: launchProxy,
        headless: ctx.platform.isTermux ? true : ctx.browser.headless,
        ephemeral: false,
        extraArgs,
      });
      if (noSandbox) ctx.logger.warn('browser_nosandbox_retry', '浏览器首次启动遇到沙箱/zygote 限制，已用 --no-sandbox 重试（仅本进程，受控隔离 profile）');
      return handle;
    } catch (err) {
      const sandboxIssue = /sandbox|zygote|SUID|setuid|namespace/i.test(String(err?.message || ''));
      if (attempt === 0 && sandboxIssue && !ctx.platform.isTermux) {
        ctx.logger.warn('browser_launch_sandbox_retry', `浏览器启动受沙箱限制，尝试加 --no-sandbox 重试：${String(err.message).slice(0, 140)}`);
        continue;
      }
      ctx.logger.warn('browser_launch_failed', `受控浏览器启动失败：${String(err.message || err).slice(0, 220)}${usingProxy ? '（代理 ' + maskProxyForLog(bs.proxy) + '）' : ''}；继续用 Node 最小请求头（不绕过官方校验）。`);
      bs.disabledUntil = Date.now() + 300000;
      bs.lastError = String(err.message || err);
      return null;
    }
  }
  return null;
}

async function ensureBrowser(bs) {
  if (!ctx.browser.auto) return null;
  if (bs.handle) return bs.handle;
  if (bs.launching) return bs.launching;
  if (bs.disabledUntil && Date.now() < bs.disabledUntil) return null;
  bs.launching = (async () => {
    try {
      const handle = await launchManagedBrowser(bs);
      if (!handle) return null;
      bs.handle = handle;
      installExitHook();
      return handle;
    } catch (err) {
      ctx.logger.warn('browser_init_failed', `浏览器初始化异常：${String(err.message || err).slice(0, 200)}；改用 Node 最小请求头。`);
      bs.disabledUntil = Date.now() + 300000;
      bs.lastError = String(err.message || err);
      return null;
    } finally {
      bs.launching = null;
    }
  })();
  return bs.launching;
}

/** Get (or lazily create) the browser state for a proxy. `proxy` = null → direct (or BROWSER_PROXY if configured). */
function browserStateFor(proxy) {
  const key = proxyKeyOf(proxy);
  let bs = browsers.get(key);
  if (!bs) {
    const p = proxy || (key === 'direct' && ctx.browser.proxy ? { url: ctx.browser.proxy } : null);
    bs = newBrowserState(key, p);
    browsers.set(key, bs);
  }
  return bs;
}

function newAccount(address, profile) {
  return {
    profile,
    address: address.toLowerCase(),
    page: null,
    contextId: null,
    env: null,
    browserKey: null,          // 当前 page 属于哪个代理浏览器（proxyKeyOf）
    proxyKey: 'direct',        // 本次许可申请应使用的代理
    proxy: null,               // { id?, url, label?, timeoutMs? }
    client: null,
    clientTransportKind: null,
    clientTransportKey: null,
    captchaManager: null,
    pausedUntil: 0,
    pauseReason: null,
    pageFailureAt: 0,
    pageFailureKey: null,
  };
}

async function ensureAccountPage(acct) {
  if (!ctx.browser.auto) return;
  const wantKey = acct.proxyKey || 'direct';
  if (acct.page) {
    if (acct.browserKey === wantKey) return;
    // v1.13.0: 钱包迁移到新代理 —— 必须丢掉旧代理浏览器里的页面，在新代理的独立浏览器进程中重建，
    // 否则页面请求仍从旧出口 IP 发出(钱包<>代理不和谐)。
    try { await acct.page.close(); } catch { /* ignore */ }
    acct.page = null; acct.contextId = null; acct.browserKey = null;
  }
  if (acct.pageFailureAt && acct.pageFailureKey === wantKey && Date.now() - acct.pageFailureAt < 300000) return;
  const bs = browserStateFor(acct.proxy || null);
  const handle = await ensureBrowser(bs);
  if (!handle) return;
  let page = null;
  let contextId = null;
  try {
    contextId = await handle.createContext();
    page = await handle.newPage({ contextId });
    if (ctx.browser.envVary) {
      const env = createEnvironmentProfile({
        seed: `autofts-v9:${acct.address}`,
        platform: ctx.platform.name,
        chromeMajor: handle.major,
        index: 0,
        headless: ctx.browser.headless,
      });
      await page.applyEnvironment(env, { fullVersion: handle.fullVersion });
      acct.env = env;
    }
    const profile = ctx.profiles[acct.profile];
    // Each channel uses a different official permit API prefix; the page transport builds the
    // full URL from this base while keeping the same fatris.fans origin and natural headers.
    page.baseUrl = profile.apiBase;
    await page.navigate(profile.pageUrl);
    await page.waitForOrigin(new URL(profile.pageUrl).origin, { timeoutMs: ctx.browserTimeouts.pageMs });
    if (!bs.extensionChecked) {
      if (!bs.extensionPending) {
        bs.extensionPending = Promise.resolve()
          .then(() => handle.detectExtension(page))
          .then((extension) => {
            bs.extensionChecked = true;
            const mode = extension?.mode || ctx.browser.extensionMode;
            if (extension?.requested) ctx.logger.info('browser_extension', `扩展加载结果(${maskProxyForLog(bs.proxy)}): ${extension.loaded ? '已加载 ' + (extension.id || '') : '未加载明确降级 CDP-only'}`);
            else if (mode === 'on') ctx.logger.warn('browser_extension', '显式要求扩展但未请求加载，将按扩展加载失败处理');
          })
          .catch((err) => {
            bs.extensionChecked = true;
            ctx.logger.warn('browser_extension_failed', `扩展加载失败：${String(err.message || err).slice(0, 200)}；继续时按 CDP-only/Node 最小请求头处理`);
            if (ctx.browser.extensionMode === 'on') {
              bs.lastError = String(err.message || err);
              bs.disabledUntil = Date.now() + 300000;
            }
          })
          .finally(() => { bs.extensionPending = null; });
      }
      await bs.extensionPending;
    }
    if (ctx.browser.extensionMode === 'on' && !handle.extension?.loaded) {
      throw new FatrisError('EXTENSION_LOAD_FAILED', '显式要求加载扩展，但扩展没有加载成功；请检查 EXTENSION_DIR/浏览器是否支持 --load-extension');
    }
    acct.page = page;
    acct.contextId = contextId;
    acct.browserKey = wantKey;
    ctx.logger.info('browser_page_ready', `${profile.label} 账号浏览器上下文已就绪${bs.proxy ? `（出口代理 ${maskProxyForLog(bs.proxy)}）` : ''}${acct.env ? `（环境画像 ${acct.env.locale}/${acct.env.timezone}，${acct.env.viewport.width}×${acct.env.viewport.height}）` : ''}`);
  } catch (err) {
    try { await page?.close(); } catch { /* ignore */ }
    acct.page = null;
    acct.contextId = null;
    acct.browserKey = null;
    acct.pageFailureAt = Date.now();
    acct.pageFailureKey = wantKey;
    bs.pageFailures++;
    ctx.logger.warn('browser_page_failed', `${ctx.profiles[acct.profile].label} 账号浏览器上下文初始化失败：${String(err.message || err).slice(0, 220)}；该账号本次改用 Node 最小请求头（不绕过官方校验）。`);
    if (bs.pageFailures >= 2 || ctx.browser.extensionMode === 'on') {
      // Repeated page failures (or an explicit extension requirement) mean this managed browser
      // cannot be trusted for this process; close it rather than silently continue half-broken.
      const h = bs.handle;
      bs.handle = null;
      try { await h?.close(); } catch { /* ignore */ }
      bs.disabledUntil = Date.now() + 300000;
    }
  }
}

function captchaFor(acct) {
  if (acct.captchaManager) return acct.captchaManager;
  const config = { captcha: ctx.captcha };
  // v1.11.0: 只有一个开关 CAPTCHA_AUTO_SOLVE —— 开启则自动安装/调用识别引擎(ddddocr 优先, tesseract.js 兜底)；
  // 关闭则遇到验证码直接暂停该账号(有界，不绕过官方校验)。
  const strategy = ctx.captcha.autoSolve
    ? createAutoStrategy({ solverDir: ctx.captcha.solverDir, logger: ctx.logger, timeoutMs: ctx.captcha.solverTimeoutMs })
    : createDisabledStrategy();
  const manager = new CaptchaManager({
    config,
    logger: ctx.logger,
    strategy,
    onState: (state) => {
      if (state.pausedUntil) {
        acct.pausedUntil = Number(state.pausedUntil) || acct.pausedUntil;
        acct.pauseReason = state.pauseReason || acct.pauseReason;
      } else if (state.lastStatus === 'accepted') {
        acct.pausedUntil = 0;
        acct.pauseReason = null;
      }
    },
  });
  acct.captchaManager = manager;
  return manager;
}

function deterministicDelay(address, room, round) {
  if (!ctx.browser.staggerMs) return 0;
  const text = `${address}|${room}|${round}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.floor(((h >>> 0) / 4294967296) * ctx.browser.staggerMs);
}

function pageTransportFor(acct) {
  return {
    kind: 'page',
    async request({ path: requestPath, body, token = null }) {
      const res = await acct.page.postPermitApi({
        path: requestPath,
        body,
        token,
        preferExtension: ctx.browser.extensionMode !== 'off',
      });
      return { status: res.status, body: res.body };
    },
  };
}

/**
 * v1.12.0: 经指定代理出口的许可 API 传输层（Node 侧，仅用于 BROWSER_AUTO=false 或页面上下文不可用时的兜底）。
 * v1.13.0: 默认「绝不降级直连」—— 代理网络失败直接抛 PROXY_NETWORK_ERROR（直连会泄露本机真实 IP 并把多个钱包
 * 集中到同一出口，正是之前"其他账号被连带风控/封禁"的根源）。只有显式 fallbackDirect=true 才允许直连。
 */
function createProxiedTransport({ baseUrl, proxyUrl, timeoutMs = 30000, strict = false, fallbackDirect = false, headersBuilder = null, logger = null }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  return {
    kind: 'proxy',
    async request({ path: requestPath, body, token = null }) {
      const headers = headersBuilder ? headersBuilder({ path: requestPath, body, token }) : buildMinimalHeaders({ token });
      const payload = JSON.stringify(body ?? {});
      try {
        const r = await OPS.requestViaProxy({ proxyUrl, url: `${base}${requestPath}`, method: 'POST', headers, body: payload, timeoutMs });
        let parsed = r.text;
        try { parsed = r.text ? JSON.parse(r.text) : {}; } catch { /* keep raw text for diagnostics */ }
        return { status: r.status, body: parsed };
      } catch (err) {
        if (strict || !fallbackDirect) {
          throw new FatrisError('PROXY_NETWORK_ERROR', `代理请求失败（严格模式，不降级直连）：${String(err?.message || err).slice(0, 160)}`, { cause: err, retryable: true });
        }
        logger?.warn?.('proxy_failed_direct_fallback', '代理请求失败，按默认策略降级直连并告警', { errorCode: err?.code || 'PROXY_ERROR', detail: String(err?.message || err).slice(0, 120) });
        try {
          const resp = await fetch(`${base}${requestPath}`, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
          const text = await resp.text();
          let parsed = text;
          try { parsed = text ? JSON.parse(text) : {}; } catch { /* keep raw text */ }
          return { status: resp.status, body: parsed };
        } catch (e2) {
          throw new FatrisError('PERMIT_NETWORK_ERROR', `许可服务网络错误：${e2.message}`, { cause: e2, retryable: true });
        }
      }
    },
  };
}

/**
 * Acquire one V9 entry permit through the official API, using the managed browser page context
 * (or CDP-only/Node minimal-header fallback when browser automation is unavailable).
 * Returns normalized { permit:{player,room,round,expiry,nonce}, signature }.
 */
export async function acquirePermit({ profile = 'v9', address, privateKey, room, expectedRound, proxy = null, proxyUrl = null, proxyStrict = false, proxyFallbackDirect = false } = {}) {
  if (!ctx) throw new FatrisError('V9_NOT_CONFIGURED', 'V9/FStar 许可引擎尚未配置');
  const profileId = String(profile || 'v9').toLowerCase();
  const star = ctx.profiles[profileId];
  if (!star) throw new FatrisError('PROFILE_INVALID', `未知的许可通道: ${profileId}`);
  const addr = String(address || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new FatrisError('WALLET_REQUIRED', '缺少有效钱包地址');
  if (!privateKey) throw new FatrisError('WALLET_REQUIRED', '缺少钱包私钥');
  const roomNumber = Number(room);
  if (!Number.isInteger(roomNumber) || roomNumber < 0 || roomNumber > 255) throw new FatrisError('ROOM_INVALID', '房间号无效');
  const exp = String(expectedRound ?? '');
  if (!/^\d+$/.test(exp) || BigInt(exp) <= 0n) throw new FatrisError('ROUND_REQUIRED', '缺少当前开放的 expectedRound');
  const walletKey = addr.toLowerCase();
  const key = `${profileId}|${walletKey}`;
  let acct = accounts.get(key);
  if (!acct) { acct = newAccount(addr, profileId); accounts.set(key, acct); }
  if (acct.pausedUntil && acct.pausedUntil > Date.now()) {
    throw new CaptchaPausedError(`${star.label} 验证码暂停窗口内（原因: ${acct.pauseReason || 'paused'}），到期后自动恢复`, { pausedUntil: acct.pausedUntil, reason: acct.pauseReason || 'paused' });
  }
  const delay = deterministicDelay(`${profileId}|${walletKey}`, roomNumber, exp);
  if (delay > 0) await sleep(delay);
  // v1.13.0: proxy = { id?, url, label?, timeoutMs? }（core 的代理池绑定）。兼容旧的 proxyUrl 字符串参数。
  let proxySpec = null;
  if (proxy && typeof proxy === 'object') proxySpec = { id: proxy.id || null, url: proxy.url || proxy.proxy || proxy.server || null, label: proxy.label || null, timeoutMs: proxy.timeoutMs || null };
  else if (proxy) proxySpec = { url: String(proxy) };
  else if (proxyUrl) proxySpec = { url: String(proxyUrl) };
  if (proxySpec && !proxySpec.url) proxySpec = null;
  acct.proxy = proxySpec;
  acct.proxyKey = proxyKeyOf(proxySpec);
  if (ctx.browser.auto) await ensureAccountPage(acct);
  let transport;
  const pageUsable = Boolean(acct.page) && acct.browserKey === acct.proxyKey;
  if (pageUsable) {
    // 代理模式的首选路径：真实 Chrome 页面上下文（浏览器进程已带 --proxy-server=<本地中继>），
    // 页面加载 / 许可 API / 扩展请求全部走该钱包绑定的出口 IP，请求头与 TLS 指纹都是真实浏览器。
    transport = pageTransportFor(acct);
  } else if (proxySpec) {
    // 浏览器自动化被关闭 / 页面初始化失败：改用 Node 侧经同一代理出口（仍不直连）。
    transport = createProxiedTransport({
      baseUrl: star.apiBase,
      proxyUrl: proxySpec.url,
      timeoutMs: proxySpec.timeoutMs || 30000,
      strict: Boolean(proxyStrict),
      fallbackDirect: proxyFallbackDirect === true,
      headersBuilder: ({ token }) => buildMinimalHeaders({ token }),
      logger: ctx.logger,
    });
  } else {
    transport = createNodeTransport({
      baseUrl: star.apiBase,
      fetchImpl: fetch,
      timeoutMs: 30000,
      headersBuilder: ({ token }) => buildMinimalHeaders({ token }),
    });
  }
  if (!acct.client || acct.clientTransportKind !== transport.kind) {
    const wallet = new LocalWalletAdapter({ privateKey });
    if (wallet.address.toLowerCase() !== walletKey) throw new FatrisError('WALLET_ADDRESS_MISMATCH', '私钥与账号地址不一致，拒绝签名');
    acct.client = new EntryPermitClient({
      baseUrl: star.apiBase,
      walletAddress: addr,
      wallet,
      transport,
      logger: ctx.logger,
      maxAuthRetries: 1,
      captchaManager: captchaFor(acct),
      captchaRefreshBody: star.captchaRefreshBody,
    });
    acct.clientTransportKind = transport.kind;
  } else {
    acct.client.transport = transport;
    acct.client.captchaManager = captchaFor(acct);
  }
  let raw;
  const runPermit = async () => {
    try {
      return await acct.client.getPermit(roomNumber, { captchaManager: captchaFor(acct) });
    } catch (err) {
      if (err?.code === 'CAPTCHA_PAUSED' || err?.code === 'USER_CANCELLED' || err?.code === 'CAPTCHA_STRATEGY_DISABLED' || err?.code === 'MANUAL_UNAVAILABLE' || err?.code === 'CAPTCHA_SOLVER_UNAVAILABLE') {
        const snap = acct.captchaManager?.snapshot?.() || {};
        acct.pausedUntil = Number(err.pausedUntil || snap.pausedUntil) || (Date.now() + ctx.captcha.pauseMs);
        acct.pauseReason = err.reason || snap.pauseReason || err.code || 'paused';
        ctx.logger.warn('captcha_paused_account', `[${star.label}] 账号 ${addr.slice(0, 10)}… 验证码暂停约 ${Math.ceil((acct.pausedUntil - Date.now()) / 1000)} 秒（原因 ${acct.pauseReason}）；不影响其他账号和其他星。`);
      }
      throw err;
    }
  };
  // v1.11.0: 同一账号(同通道+同钱包)的许可申请串行化 —— 避免本进程内并发登录互相覆盖挑战
  const prevLock = acct.lock || Promise.resolve();
  const chained = prevLock.then(runPermit, runPermit);
  acct.lock = chained.catch(() => { });
  raw = await chained;
  const valid = validatePermit(raw, { wallet: addr, room: roomNumber, expectedRound: exp, nowSec: Math.floor(Date.now() / 1000) });
  return { profile: profileId, permit: valid.permit, signature: valid.signature };
}

export function getStatus() {
  if (!ctx) return { configured: false };
  const bsList = [...browsers.values()];
  const main = browsers.get('direct') || bsList[0] || null;
  const extHandle = (main && main.handle && main.handle.extension) ? main.handle.extension : (bsList.find((b) => b.handle && b.handle.extension)?.handle.extension || null);
  return {
    configured: true,
    version: ctx.version,
    browserAuto: ctx.browser.auto,
    browserReady: bsList.some((bs) => Boolean(bs.handle)),
    browserDisabledUntil: main?.disabledUntil || 0,
    browsers: bsList.map((bs) => ({
      key: bs.key, proxy: maskProxyForLog(bs.proxy), ready: Boolean(bs.handle),
      disabledUntil: bs.disabledUntil || 0, lastError: bs.lastError || null,
      tunnels: bs.relay ? bs.relay.stats.tunnels : 0, relayFailed: bs.relay ? bs.relay.stats.failed : 0,
    })),
    extension: extHandle ? {
      mode: extHandle.mode || ctx.browser.extensionMode,
      requested: Boolean(extHandle.requested),
      loaded: Boolean(extHandle.loaded),
      id: extHandle.id || null,
      degraded: Boolean(extHandle.degraded),
      degradedReason: extHandle.degradedReason || null,
    } : null,
    accounts: [...accounts.values()].map((a) => ({
      profile: a.profile,
      address: a.address,
      page: Boolean(a.page),
      transport: a.page ? 'page' : 'node',
      proxy: a.proxyKey || 'direct',
      pausedUntil: a.pausedUntil || 0,
      envId: a.env?.id || null,
    })),
    lastError: main?.lastError || null,
  };
}

export async function close() {
  const list = [...browsers.values()];
  browsers = new Map();
  for (const bs of list) {
    const h = bs.handle;
    bs.handle = null;
    if (h) { try { await h.close(); } catch { /* ignore */ } }
    if (bs.relay) { try { await bs.relay.close(); } catch { /* ignore */ } bs.relay = null; }
  }
  accounts = new Map();
}

/** Internal helpers exported for focused unit tests (not part of the runtime integration). */
export const _test = {
  extractZipBuffer,
  getChromeForTestingInfo,
  resolveSystemBrowser,
  ensureManagedBrowser,
  downloadFile,
  buildEnvironmentInitScript,
  createEnvironmentProfile,
  parseCaptchaDetails,
  validatePermit,
  deterministicDelay: (...args) => deterministicDelay(...args),
  createProxiedTransport,
};

/** v1.12.0: 运维调度模块（多代理池 / 归因 / 亲和 / 容量 / 静默失败 / 归集 / Gas）。 */
export const ops = OPS;
export { OPS };

globalThis.__FTSV9 = {
  configure,
  acquirePermit,
  getStatus,
  close,
  ops: OPS,
  _test,
};

export default globalThis.__FTSV9;
