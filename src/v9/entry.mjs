import fs from 'node:fs';
import path from 'node:path';
import { FatrisError, CaptchaPausedError } from './errors.mjs';
import { sleep } from './util.mjs';
import { detectPlatform, defaultExtensionDir } from './platform.mjs';
import { buildMinimalHeaders } from './http/headers.mjs';
import { EntryPermitClient, createNodeTransport } from './permit/client.mjs';
import { CaptchaManager } from './captcha/manager.mjs';
import { createManualStrategy, createLocalCommandStrategy, createExternalStrategy, createDisabledStrategy, writeCaptchaTemp, removeCaptchaTemp } from './captcha/strategies.mjs';
import { LocalWalletAdapter } from './wallet/adapters.mjs';
import { validatePermit } from './chain/guards.mjs';
import { createEnvironmentProfile } from './environment/profiles.mjs';
import { launchBrowser } from './browser/launcher.mjs';
import { ensureManagedBrowser, extractZipBuffer, getChromeForTestingInfo, resolveSystemBrowser, downloadFile } from './browser/installer.mjs';
import { buildEnvironmentInitScript } from './environment/profiles.mjs';
import { parseCaptchaDetails } from './captcha/parse.mjs';

const CAPTCHA_MODES = new Set(['manual', 'local-command', 'external', 'disabled']);
const EXTENSION_MODES = new Set(['auto', 'on', 'off']);

let ctx = null;
let browserState = null;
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
    version: String(raw.version || '1.10.0'),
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
      mode: captchaMode,
      maxAttempts: clampInt(raw.captchaMaxAttempts, 3, 1, 10),
      backoffBaseMs: clampInt(raw.captchaBackoffMs, 1500, 100, 60000),
      maxBackoffMs: 15000,
      pauseMs: clampInt(raw.captchaPauseMs, 300000, 1000, 86400000),
      manualTimeoutMs: clampInt(raw.captchaManualTimeoutMs, 180000, 5000, 3600000),
      refreshBeforeRetry: true,
      localCommand: String(raw.captchaCommand || ''),
      localArgs: [],
      localTimeoutMs: clampInt(raw.captchaLocalTimeoutMs, 45000, 1000, 600000),
      externalEndpoint: raw.captchaExternalUrl ? String(raw.captchaExternalUrl) : null,
      externalApiKeyEnv: String(raw.captchaExternalKeyEnv || 'FTS_CAPTCHA_API_KEY'),
      allowExternalSolving: captchaMode === 'external' && Boolean(raw.captchaExternalUrl),
      externalTimeoutMs: clampInt(raw.captchaExternalTimeoutMs, 30000, 1000, 600000),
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

function reset() {
  const old = browserState;
  browserState = {
    handle: null,
    launching: null,
    disabledUntil: 0,
    extensionChecked: false,
    extensionPending: null,
    lastError: null,
    pageFailures: 0,
  };
  accounts = new Map();
  if (old?.handle) {
    try { old.handle.child?.kill(); } catch { /* ignore */ }
  }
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
    const child = browserState?.handle?.child;
    try { if (child && !child.killed) child.kill(); } catch { /* ignore */ }
  });
}

async function launchManagedBrowser() {
  const preferExtension = ctx.browser.extensionMode !== 'off' && !ctx.platform.isTermux;
  ctx.logger.info('browser_resolve', '正在定位/准备受管浏览器…', { auto: ctx.browser.auto, platform: ctx.platform.name });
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
    browserState.disabledUntil = Date.now() + 300000;
    browserState.lastError = resolved.reason || 'browser-unavailable';
    return null;
  }
  const extDir = preferExtension ? extensionDirFor() : null;
  const extNote = ctx.browser.extensionMode === 'off' ? '扩展关闭' : ctx.platform.isTermux ? 'Termux 强制禁用扩展' : (extDir ? '扩展可用（加载结果启动后校验）' : '未找到扩展文件（auto 自动降级）');
  ctx.logger.info('browser_selected', `受管浏览器来源: ${resolved.source}${resolved.version ? ' ' + resolved.version : ''}；${extNote}`);
  const proxy = ctx.browser.proxy ? { raw: ctx.browser.proxy } : null;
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
        profileId: 'autofts-v9',
        proxy,
        headless: ctx.platform.isTermux ? true : ctx.browser.headless,
        ephemeral: false,
      });
      if (noSandbox) ctx.logger.warn('browser_nosandbox_retry', '浏览器首次启动遇到沙箱/zygote 限制，已用 --no-sandbox 重试（仅本进程，受控隔离 profile）');
      return handle;
    } catch (err) {
      const sandboxIssue = /sandbox|zygote|SUID|setuid|namespace/i.test(String(err?.message || ''));
      if (attempt === 0 && sandboxIssue && !ctx.platform.isTermux) {
        ctx.logger.warn('browser_launch_sandbox_retry', `浏览器启动受沙箱限制，尝试加 --no-sandbox 重试：${String(err.message).slice(0, 140)}`);
        continue;
      }
      ctx.logger.warn('browser_launch_failed', `受控浏览器启动失败：${String(err.message || err).slice(0, 220)}；继续用 Node 最小请求头（不绕过官方校验）。`);
      browserState.disabledUntil = Date.now() + 300000;
      browserState.lastError = String(err.message || err);
      return null;
    }
  }
  return null;
}

async function ensureBrowser() {
  if (!ctx.browser.auto) return null;
  if (browserState.handle) return browserState.handle;
  if (browserState.launching) return browserState.launching;
  if (browserState.disabledUntil && Date.now() < browserState.disabledUntil) return null;
  browserState.launching = (async () => {
    try {
      const handle = await launchManagedBrowser();
      if (!handle) return null;
      browserState.handle = handle;
      installExitHook();
      return handle;
    } catch (err) {
      ctx.logger.warn('browser_init_failed', `浏览器初始化异常：${String(err.message || err).slice(0, 200)}；改用 Node 最小请求头。`);
      browserState.disabledUntil = Date.now() + 300000;
      browserState.lastError = String(err.message || err);
      return null;
    } finally {
      browserState.launching = null;
    }
  })();
  return browserState.launching;
}

function newAccount(address, profile) {
  return {
    profile,
    address: address.toLowerCase(),
    page: null,
    contextId: null,
    env: null,
    client: null,
    clientTransportKind: null,
    captchaManager: null,
    pausedUntil: 0,
    pauseReason: null,
    pageFailureAt: 0,
  };
}

async function ensureAccountPage(acct) {
  if (!ctx.browser.auto) return;
  if (acct.page) return;
  if (acct.pageFailureAt && Date.now() - acct.pageFailureAt < 300000) return;
  const handle = await ensureBrowser();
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
    if (!browserState.extensionChecked) {
      if (!browserState.extensionPending) {
        browserState.extensionPending = Promise.resolve()
          .then(() => handle.detectExtension(page))
          .then((extension) => {
            browserState.extensionChecked = true;
            const mode = extension?.mode || ctx.browser.extensionMode;
            if (extension?.requested) ctx.logger.info('browser_extension', `扩展加载结果: ${extension.loaded ? '已加载 ' + (extension.id || '') : '未加载明确降级 CDP-only'}`);
            else if (mode === 'on') ctx.logger.warn('browser_extension', '显式要求扩展但未请求加载，将按扩展加载失败处理');
          })
          .catch((err) => {
            browserState.extensionChecked = true;
            ctx.logger.warn('browser_extension_failed', `扩展加载失败：${String(err.message || err).slice(0, 200)}；继续时按 CDP-only/Node 最小请求头处理`);
            if (ctx.browser.extensionMode === 'on') {
              browserState.lastError = String(err.message || err);
              browserState.disabledUntil = Date.now() + 300000;
            }
          })
          .finally(() => { browserState.extensionPending = null; });
      }
      await browserState.extensionPending;
    }
    if (ctx.browser.extensionMode === 'on' && !handle.extension?.loaded) {
      throw new FatrisError('EXTENSION_LOAD_FAILED', '显式要求加载扩展，但扩展没有加载成功；请检查 EXTENSION_DIR/浏览器是否支持 --load-extension');
    }
    acct.page = page;
    acct.contextId = contextId;
    ctx.logger.info('browser_page_ready', `${profile.label} 账号浏览器上下文已就绪${acct.env ? `（环境画像 ${acct.env.locale}/${acct.env.timezone}，${acct.env.viewport.width}×${acct.env.viewport.height}）` : ''}`);
  } catch (err) {
    try { await page?.close(); } catch { /* ignore */ }
    acct.page = null;
    acct.contextId = null;
    acct.pageFailureAt = Date.now();
    browserState.pageFailures++;
    ctx.logger.warn('browser_page_failed', `${ctx.profiles[acct.profile].label} 账号浏览器上下文初始化失败：${String(err.message || err).slice(0, 220)}；该账号本次改用 Node 最小请求头（不绕过官方校验）。`);
    if (browserState.pageFailures >= 2 || ctx.browser.extensionMode === 'on') {
      // Repeated page failures (or an explicit extension requirement) mean the managed browser
      // cannot be trusted for this process; close it rather than silently continue half-broken.
      const h = browserState.handle;
      browserState.handle = null;
      try { await h?.close(); } catch { /* ignore */ }
      browserState.disabledUntil = Date.now() + 300000;
    }
  }
}

function buildManualFileStrategy(acct) {
  const timeoutMs = ctx.captcha.manualTimeoutMs;
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.env.FTS_CAPTCHA_FORCE_FILE !== '1';
  const tmpDir = path.join(ctx.root, 'logs', 'captcha');
  if (tty) {
    return createManualStrategy({ broker: null, tty: true, tmpDir, timeoutMs });
  }
  const suffix = `${acct.profile}-${acct.address.slice(2, 8)}`;
  const inbox = path.join(ctx.root, 'logs', `captcha-answer-${suffix}.txt`);
  const cancelFile = path.join(ctx.root, 'logs', `captcha-cancel-${suffix}.txt`);
  return {
    name: 'manual-file',
    async solve({ challenge }) {
      const file = writeCaptchaTemp(challenge, tmpDir, 'manual');
      try {
        try { fs.rmSync(inbox, { force: true }); fs.rmSync(cancelFile, { force: true }); } catch { /* ignore */ }
        ctx.logger.warn(
          'captcha_manual_required',
          `需要人工验证码（${challenge.prompt}）；图片已保存: ${file}；请将答案写入 ${inbox}（写 r 换图，写 q 暂停）。最多等待 ${Math.round(timeoutMs / 1000)} 秒。答案文件会在读取后删除，不会写入日志。`,
        );
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fs.existsSync(cancelFile)) {
            try { fs.rmSync(cancelFile, { force: true }); } catch { /* ignore */ }
            return { action: 'cancel' };
          }
          let raw = null;
          try { raw = fs.readFileSync(inbox, 'utf8'); } catch { /* not answered yet */ }
          if (raw !== null) {
            try { fs.rmSync(inbox, { force: true }); } catch { /* ignore */ }
            const text = String(raw).trim().slice(0, 200);
            if (text.toLowerCase() === 'r' || text.toLowerCase() === 'refresh') return { action: 'refresh' };
            if (text.toLowerCase() === 'q' || text.toLowerCase() === 'cancel') return { action: 'cancel' };
            if (text) return { captchaId: challenge.captchaId, captchaAnswer: text };
          }
          await sleep(400);
        }
        // A manual wait timing out is not a solver failure worth retrying three times; pause the
        // account instead so it cannot spin or hammer the API.
        throw new FatrisError('USER_CANCELLED', `等待人工验证码超时（${Math.round(timeoutMs / 1000)} 秒），该账号本实例已暂停`);
      } finally {
        removeCaptchaTemp(file);
        try { fs.rmSync(inbox, { force: true }); fs.rmSync(cancelFile, { force: true }); } catch { /* ignore */ }
      }
    },
  };
}

function captchaFor(acct) {
  if (acct.captchaManager) return acct.captchaManager;
  const tmpDir = path.join(ctx.root, 'logs', 'captcha');
  const config = { captcha: ctx.captcha };
  let strategy;
  if (ctx.captcha.mode === 'manual') strategy = buildManualFileStrategy(acct);
  else if (ctx.captcha.mode === 'local-command') strategy = createLocalCommandStrategy({ command: ctx.captcha.localCommand, args: [], timeoutMs: ctx.captcha.localTimeoutMs, tmpDir, logger: ctx.logger });
  else if (ctx.captcha.mode === 'external') strategy = createExternalStrategy({ endpoint: ctx.captcha.externalEndpoint, apiKeyEnv: ctx.captcha.externalApiKeyEnv, allowExternalSolving: ctx.captcha.allowExternalSolving, timeoutMs: ctx.captcha.externalTimeoutMs });
  else strategy = createDisabledStrategy();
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
 * Acquire one V9 entry permit through the official API, using the managed browser page context
 * (or CDP-only/Node minimal-header fallback when browser automation is unavailable).
 * Returns normalized { permit:{player,room,round,expiry,nonce}, signature }.
 */
export async function acquirePermit({ profile = 'v9', address, privateKey, room, expectedRound } = {}) {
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
  if (ctx.browser.auto) await ensureAccountPage(acct);
  let transport;
  if (acct.page) transport = pageTransportFor(acct);
  else transport = createNodeTransport({
    baseUrl: star.apiBase,
    fetchImpl: fetch,
    timeoutMs: 30000,
    headersBuilder: ({ token }) => buildMinimalHeaders({ token }),
  });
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
  try {
    raw = await acct.client.getPermit(roomNumber, { captchaManager: captchaFor(acct) });
  } catch (err) {
    if (err?.code === 'CAPTCHA_PAUSED' || err?.code === 'USER_CANCELLED' || err?.code === 'CAPTCHA_STRATEGY_DISABLED' || err?.code === 'MANUAL_UNAVAILABLE') {
      const snap = acct.captchaManager?.snapshot?.() || {};
      acct.pausedUntil = Number(err.pausedUntil || snap.pausedUntil) || (Date.now() + ctx.captcha.pauseMs);
      acct.pauseReason = err.reason || snap.pauseReason || err.code || 'paused';
      ctx.logger.warn('captcha_paused_account', `[${star.label}] 账号 ${addr.slice(0, 10)}… 验证码暂停约 ${Math.ceil((acct.pausedUntil - Date.now()) / 1000)} 秒（原因 ${acct.pauseReason}）；不影响其他账号和其他星。`);
    }
    throw err;
  }
  const valid = validatePermit(raw, { wallet: addr, room: roomNumber, expectedRound: exp, nowSec: Math.floor(Date.now() / 1000) });
  return { profile: profileId, permit: valid.permit, signature: valid.signature };
}

export function getStatus() {
  if (!ctx) return { configured: false };
  return {
    configured: true,
    version: ctx.version,
    browserAuto: ctx.browser.auto,
    browserReady: Boolean(browserState?.handle),
    browserDisabledUntil: browserState?.disabledUntil || 0,
    extension: browserState?.handle?.extension ? {
      mode: browserState.handle.extension.mode || ctx.browser.extensionMode,
      requested: Boolean(browserState.handle.extension.requested),
      loaded: Boolean(browserState.handle.extension.loaded),
      id: browserState.handle.extension.id || null,
      degraded: Boolean(browserState.handle.extension.degraded),
      degradedReason: browserState.handle.extension.degradedReason || null,
    } : null,
    accounts: [...accounts.values()].map((a) => ({
      profile: a.profile,
      address: a.address,
      page: Boolean(a.page),
      transport: a.page ? 'page' : 'node',
      pausedUntil: a.pausedUntil || 0,
      envId: a.env?.id || null,
    })),
    lastError: browserState?.lastError || null,
  };
}

export async function close() {
  const h = browserState?.handle;
  browserState.handle = null;
  if (h) { try { await h.close(); } catch { /* ignore */ } }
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
};

globalThis.__FTSV9 = {
  configure,
  acquirePermit,
  getStatus,
  close,
  _test,
};

export default globalThis.__FTSV9;
