import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CDPConnection } from './cdp.mjs';
import { PageAdapter } from './page.mjs';
import { FatrisError } from '../errors.mjs';
import { detectPlatform, findChromeExecutable, defaultExtensionDir } from '../platform.mjs';
import { ensureDir, sleep, withTimeout } from '../util.mjs';
import { redactString } from '../redact.mjs';
import { extensionIdFromDir, isExtensionId } from '../extension/identity.mjs';
import { parseProxyUrl } from '../network/proxy.mjs';

function readDevToolsActivePort(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    if (raw.length >= 2 && /^\d+$/.test(raw[0])) return { port: Number(raw[0]), browserPath: raw[1] };
  } catch { /* not ready */ }
  return null;
}

function collectStderr(child) {
  const lines = [];
  let buffer = '';
  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || '';
    for (const p of parts) {
      if (p.trim()) lines.push(p.trim());
      if (lines.length > 30) lines.shift();
    }
  };
  child.stderr?.on('data', onData);
  return () => lines.slice(-12).map((l) => redactString(l).slice(0, 240));
}

/** Normalizes extension request state before launch. Termux always disables extensions. */
export function resolveExtensionLaunch({ config, platform, extensionDir = null, logger = null } = {}) {
  const mode = config.browser.extensionMode;
  const out = {
    mode,
    requested: false,
    dir: null,
    expectedId: null,
    loaded: false,
    id: null,
    degraded: false,
    degradedReason: null,
  };
  if (mode === 'off') {
    out.degradedReason = 'extension-disabled-by-config';
    return out;
  }
  if (platform.isTermux) {
    out.degraded = true;
    out.degradedReason = 'termux-forced-off';
    logger?.info?.('extension_termux_disabled', 'Termux 自动禁用扩展，使用无头 CDP-only 路径');
    return out;
  }
  const dir = extensionDir || defaultExtensionDir();
  if (!dir || !fs.existsSync(path.join(dir, 'manifest.json'))) {
    out.degraded = mode === 'auto';
    out.degradedReason = 'extension-files-not-found';
    if (mode === 'on') throw new FatrisError('EXTENSION_FILES_MISSING', '显式要求加载扩展，但找不到 extension/manifest.json');
    logger?.warn?.('extension_files_missing', '未找到扩展文件，自动降级 CDP-only');
    return out;
  }
  out.requested = true;
  out.dir = dir;
  try {
    out.expectedId = extensionIdFromDir(dir);
  } catch (err) {
    if (mode === 'on') throw new FatrisError('EXTENSION_MANIFEST_INVALID', `扩展 manifest 无效：${err.message}`);
    out.requested = false;
    out.degraded = true;
    out.degradedReason = 'extension-manifest-invalid';
    logger?.warn?.('extension_manifest_invalid', '扩展 manifest 无效，自动降级 CDP-only');
  }
  return out;
}

export class BrowserHandle {
  constructor({ config, logger, platform, cdp, child, port, wsUrl, userDataDir, ephemeral, extension, version, fullVersion, major, proxy, proxyCredentials }) {
    this.config = config;
    this.logger = logger;
    this.platform = platform;
    this.cdp = cdp;
    this.child = child;
    this.port = port;
    this.wsUrl = wsUrl;
    this.userDataDir = userDataDir;
    this.ephemeral = ephemeral;
    this.extension = extension;
    this.version = version;
    this.fullVersion = fullVersion;
    this.major = major;
    this.proxy = proxy;
    this.proxyCredentials = proxyCredentials;
    this.pages = new Set();
    this.closed = false;
    this._stderrTail = () => [];
    this.exited = false;
    this.exitInfo = null;
    child.once('exit', (code, signal) => { this.exited = true; this.exitInfo = { code, signal }; });
  }

  async createContext({ timeoutMs = null } = {}) {
    if (this.closed) throw new FatrisError('BROWSER_CLOSED', '浏览器已关闭');
    const res = await this.cdp.send('Target.createBrowserContext', {}, undefined, { timeoutMs: timeoutMs || 10000 });
    return res.browserContextId;
  }

  async newPage({ timeoutMs = null, contextId = null } = {}) {
    if (this.closed) throw new FatrisError('BROWSER_CLOSED', '浏览器已关闭');
    const target = { url: 'about:blank' };
    if (contextId) target.browserContextId = contextId;
    const create = await this.cdp.send('Target.createTarget', target, undefined, { timeoutMs: timeoutMs || 10000 });
    const attach = await this.cdp.send('Target.attachToTarget', { targetId: create.targetId, flatten: true }, undefined, { timeoutMs: timeoutMs || 10000 });
    const page = new PageAdapter({
      cdp: this.cdp,
      sessionId: attach.sessionId,
      targetId: create.targetId,
      config: this.config,
      logger: this.logger,
      proxyCredentials: this.proxyCredentials,
      baseUrl: this.config.network.permitBaseUrl,
      defaultTimeoutMs: this.config.browser.pageTimeoutMs,
    });
    await page.init();
    this.pages.add(page);
    return page;
  }

  async _listExtensionTargets() {
    try {
      const res = await this.cdp.send('Target.getTargets', {}, undefined, { timeoutMs: 5000 });
      return (res.targetInfos || [])
        .map((t) => {
          const m = String(t.url || '').match(/^chrome-extension:\/\/([a-p]{32})\//);
          return m ? { id: m[1], type: t.type, url: t.url } : null;
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Confirm extension load after a page that matches content_scripts has been navigated.
   * Chrome ignores --load-extension in some branded builds; callers must fall back explicitly.
   */
  async detectExtension(page = null) {
    if (!this.extension.requested) return this.extension;
    const targets = await this._listExtensionTargets();
    let state = { available: false, extensionId: null };
    if (page) {
      try { state = await page.getExtensionState(); } catch { /* page may be gone */ }
    }
    const targetId = targets.find((t) => !this.extension.expectedId || t.id === this.extension.expectedId)?.id || targets[0]?.id || null;
    const pageId = isExtensionId(state?.extensionId) ? state.extensionId : null;
    const loaded = Boolean((state?.available && pageId) || targetId);
    this.extension.loaded = loaded;
    this.extension.id = pageId || targetId || null;
    if (loaded) {
      this.extension.degraded = false;
      this.extension.degradedReason = null;
      if (this.extension.expectedId && this.extension.id && this.extension.id !== this.extension.expectedId) {
        this.logger?.warn?.('extension_id_mismatch', '已加载扩展 ID 与 manifest.key 推导值不一致', { expectedId: this.extension.expectedId, actualId: this.extension.id });
      }
      this.logger?.info?.('extension_loaded', '浏览器扩展已加载', { extensionId: this.extension.id });
    } else {
      this.extension.degraded = true;
      this.extension.degradedReason = 'extension-not-loaded-by-browser';
      this.logger?.warn?.('extension_not_loaded', '浏览器未加载扩展，明确降级 CDP-only（仅真实页面上下文/Node 最小请求头）', { expectedId: this.extension.expectedId });
      if (this.extension.mode === 'on') {
        throw new FatrisError('EXTENSION_LOAD_FAILED', '显式要求加载扩展，但浏览器未加载（可能需要 Chrome for Testing/Chromium 或受支持的策略机制）');
      }
    }
    return this.extension;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages) { try { await page.close(); } catch { /* ignore */ } }
    this.pages.clear();
    try { await withTimeout(this.cdp.send('Browser.close', {}, undefined, { timeoutMs: 3000 }), 3000, 'Browser.close'); } catch { /* ignore */ }
    const deadline = Date.now() + 3000;
    while (!this.exited && Date.now() < deadline) await sleep(50);
    if (!this.exited) {
      try { this.child.kill(); } catch { /* ignore */ }
      await sleep(300);
      if (!this.exited) {
        try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    try { this.cdp.close(); } catch { /* ignore */ }
    if (this.ephemeral) {
      try { fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Launch a dedicated browser process with a dedicated userDataDir. No networkidle/load waits.
 * The caller should apply the coherent EnvironmentProfile to each new page before navigating.
 */
export async function launchBrowser({
  config,
  logger = null,
  platform = detectPlatform(),
  executablePath = null,
  extensionDir = null,
  dataDir = null,
  profileId = 'default',
  proxy = null,
  headless = null,
  ephemeral = false,
  extraArgs = [],
} = {}) {
  const extension = resolveExtensionLaunch({ config, platform, extensionDir, logger });
  const exe = (() => {
    try {
      const found = findChromeExecutable({ platform, env: process.env, explicitPath: executablePath || config.browser.executablePath || null, preferExtension: extension.requested });
      if (!found) throw new Error('未找到 Chrome/Chromium/Edge 可执行文件');
      return found;
    } catch (err) {
      throw new FatrisError('BROWSER_NOT_FOUND', `${err.message}；请设置 FATRIS_CHROME_PATH 或 browser.executablePath`, { cause: err });
    }
  })();
  const useHeadless = headless == null ? (platform.isTermux ? true : Boolean(config.browser.headless)) : Boolean(headless);
  let proxyInfo = null;
  if (proxy?.server) {
    proxyInfo = { ...proxy, ...(proxy.username || proxy.password ? { hasCredentials: true } : {}) };
  } else if (proxy?.raw) {
    const parsed = parseProxyUrl(proxy.raw);
    proxyInfo = { server: parsed.server, username: parsed.username, password: parsed.password, hasCredentials: parsed.hasCredentials, label: parsed.label };
  }
  let userDataDir;
  if (ephemeral) {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fatris-chrome-'));
  } else {
    const root = dataDir ? path.resolve(dataDir, config.browser.userDataRoot) : path.join(os.tmpdir(), 'fatris-profiles');
    userDataDir = path.join(root, String(profileId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40));
    ensureDir(userDataDir);
  }
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-hang-monitor',
    '--metrics-recording-only',
    '--mute-audio',
    '--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,CalculateNativeWinOcclusion',
  ];
  if (useHeadless) args.push('--headless=new');
  // Launch flags depend on the real host OS, not on a simulated/forced environment profile.
  // (e.g. `--platform windows` smoke on an Ubuntu CI runner still launches a Linux Chrome binary.)
  const hostLinux = process.platform === 'linux' || process.platform === 'android';
  const ciLinux = ['true', '1'].includes(String(process.env.CI || '')) && hostLinux;
  if (config.browser.noSandbox || platform.isTermux || process.env.FATRIS_NO_SANDBOX === '1' || ciLinux) args.push('--no-sandbox');
  // Hosted Linux CI runners generally have no usable sandbox/GPU device; Chrome crashes at startup
  // without these. This only affects CI=true on Linux; normal Linux/Windows runs keep the sandbox.
  if (ciLinux) args.push('--disable-gpu');
  if (hostLinux || platform.isLinux || platform.isTermux) args.push('--disable-dev-shm-usage');
  if (extension.requested) {
    args.push(`--disable-extensions-except=${extension.dir}`, `--load-extension=${extension.dir}`);
  } else if (extension.mode === 'off') {
    args.push('--disable-extensions');
  }
  if (proxyInfo) args.push(`--proxy-server=${proxyInfo.server}`);
  args.push(...extraArgs);

  let child;
  let stderrTail;
  try {
    child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env } });
  } catch (err) {
    throw new FatrisError('BROWSER_LAUNCH_FAILED', `无法启动浏览器：${err.message}`, { cause: err });
  }
  stderrTail = collectStderr(child);
  let exitedEarly = null;
  child.once('exit', (code, signal) => { exitedEarly = { code, signal }; });
  const startedAt = Date.now();
  const timeoutMs = config.browser.launchTimeoutMs;
  const activeFile = path.join(userDataDir, 'DevToolsActivePort');
  let active = null;
  while (Date.now() - startedAt < timeoutMs) {
    if (exitedEarly) break;
    active = readDevToolsActivePort(activeFile);
    if (active) break;
    await sleep(100);
  }
  if (!active) {
    try { child.kill(); } catch { /* ignore */ }
    if (ephemeral) { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    const detail = stderrTail().join(' | ') || (exitedEarly ? `exit ${exitedEarly.code}` : 'DevToolsActivePort 未出现');
    throw new FatrisError('BROWSER_LAUNCH_FAILED', `浏览器启动失败（${timeoutMs}ms）：${detail.slice(0, 500)}`);
  }
  let versionInfo = null;
  let cdp = null;
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${active.port}/json/version`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) { versionInfo = await res.json(); break; }
      } catch { /* retry until deadline */ }
      await sleep(80);
    }
    if (!versionInfo?.webSocketDebuggerUrl) throw new Error('无法读取 /json/version');
    cdp = await new CDPConnection(versionInfo.webSocketDebuggerUrl, { connectTimeoutMs: 10000 }).connect();
    const version = await cdp.send('Browser.getVersion', {}, undefined, { timeoutMs: 5000 });
    const product = String(version.product || '');
    const m = product.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
    const major = m ? Number(m[1]) : null;
    const fullVersion = m ? `${m[1]}.${m[2]}.${m[3]}.${m[4]}` : null;
    if (!major) throw new Error(`无法解析浏览器版本：${product}`);
    const handle = new BrowserHandle({
      config, logger, platform, cdp, child, port: active.port, wsUrl: versionInfo.webSocketDebuggerUrl,
      userDataDir, ephemeral, extension, version, fullVersion, major,
      proxy: proxyInfo ? { label: proxyInfo.label } : null,
      proxyCredentials: proxyInfo?.hasCredentials ? { username: proxyInfo.username, password: proxyInfo.password } : null,
    });
    handle._stderrTail = stderrTail;
    logger?.info?.('browser_launched', '受控浏览器已启动', {
      browser: version.product,
      headless: useHeadless,
      platform: platform.name,
      extensionMode: extension.mode,
      extensionRequested: extension.requested,
      proxy: proxyInfo?.label || 'direct',
      profile: `<profile:${path.basename(userDataDir)}>`,
    });
    return handle;
  } catch (err) {
    try { cdp?.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    if (ephemeral) { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (err instanceof FatrisError) throw err;
    throw new FatrisError('BROWSER_LAUNCH_FAILED', `浏览器 CDP 初始化失败：${err.message}`, { cause: err, details: { stderr: stderrTail() } });
  }
}
