import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { unzipSync } from 'fflate';
import { detectPlatform, findChromeExecutable } from '../platform.mjs';
import { ensureDir } from '../util.mjs';

const CFT_JSON_URL = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';

function fileExists(p) {
  try { return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
}

function safeLog(logger, level, event, message, fields) {
  try { logger?.[level]?.(event, message, fields); } catch { /* logging must never break installer */ }
}

/**
 * Resolve a browser without network access: explicit config/env first, then the system candidates.
 * The managed cache is handled by ensureManagedBrowser.
 */
export function resolveSystemBrowser({ explicitPath = null, platform = detectPlatform(), env = process.env, preferExtension = false, logger = null } = {}) {
  const configured = explicitPath || env.FTS_BROWSER_PATH || '';
  if (configured) {
    if (fileExists(configured)) return { exe: configured, source: 'configured' };
    safeLog(logger, 'warn', 'browser_path_invalid', `BROWSER_PATH 指向的浏览器不存在，将忽略并继续自动检测：${configured}`);
  }
  try {
    const found = findChromeExecutable({ platform, env, explicitPath: null, preferExtension });
    if (found) return { exe: found, source: 'system' };
  } catch { /* fall through to auto install */ }
  return null;
}

function readCacheMeta(cacheDir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(cacheDir, 'current.json'), 'utf8'));
    if (meta && fileExists(meta.exe)) return meta;
  } catch { /* no cache yet */ }
  return null;
}

function exeFromExtractDir(root, platformKey) {
  const candidates = platformKey === 'win64'
    ? ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']
    : ['chrome-linux64/chrome', 'chrome-linux/chrome'];
  for (const rel of candidates) {
    const full = path.join(root, rel);
    if (fileExists(full)) return full;
  }
  return null;
}

/** Extract a Chrome-for-Testing style ZIP with fflate; rejects traversal and absurd sizes. */
export function extractZipBuffer(zipBuffer, destDir, logger = null) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const maxEntries = 20000;
  const maxTotal = 2 * 1024 * 1024 * 1024;
  let files;
  try { files = unzipSync(new Uint8Array(buf)); } catch (err) {
    throw new Error(`浏览器压缩包解压失败: ${err.message}`);
  }
  const names = Object.keys(files);
  if (names.length > maxEntries) throw new Error(`浏览器压缩包条目过多: ${names.length}`);
  const root = path.resolve(destDir);
  ensureDir(root);
  let total = 0;
  for (const name of names) {
    const rel = String(name).replace(/\\/g, '/');
    if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) {
      throw new Error(`浏览器压缩包包含不安全路径: ${rel.slice(0, 120)}`);
    }
    const dest = path.resolve(root, rel);
    if (!dest.startsWith(root + path.sep) && dest !== root) throw new Error(`浏览器压缩包路径越界: ${rel.slice(0, 120)}`);
    const data = files[name];
    total += data.byteLength || 0;
    if (total > maxTotal) throw new Error('浏览器压缩包解压后体积超过上限');
    if (!data || data.byteLength === 0) {
      if (rel.endsWith('/')) ensureDir(dest);
      continue;
    }
    ensureDir(path.dirname(dest));
    fs.writeFileSync(dest, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    if (process.platform !== 'win32' && /(^|\/)(chrome|chrome_crashpad_handler|chrome_sandbox|chrome-wrapper)$/.test(rel)) {
      try { fs.chmodSync(dest, 0o755); } catch { /* best effort */ }
    }
  }
  safeLog(logger, 'info', 'browser_zip_extracted', '浏览器依赖已解压', { files: names.length, bytes: total });
  return { files: names.length, bytes: total };
}

/** Follow redirects and stream a download to disk. Exported for unit tests with tiny fixtures. */
export function downloadFile(url, dest, { timeoutMs = 180000, maxRedirects = 5, headers = {}, logger = null, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    let redirects = 0;
    let settled = false;
    const finish = (err, value) => { if (settled) return; settled = true; err ? reject(err) : resolve(value); };
    const visit = (currentUrl) => {
      let parsed;
      try { parsed = new URL(currentUrl); } catch { return finish(new Error(`下载地址无效: ${currentUrl}`)); }
      if (!['https:', 'http:'].includes(parsed.protocol)) return finish(new Error('仅支持 http/https 下载'));
      const mod = parsed.protocol === 'https:' ? https : http;
      const req = mod.get(parsed, { headers: { 'user-agent': 'FTS-Queue-Bot-browser-installer', ...headers } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (++redirects > maxRedirects) return finish(new Error('下载重定向次数过多'));
          let next;
          try { next = new URL(res.headers.location, parsed).toString(); } catch { return finish(new Error('下载重定向地址无效')); }
          return visit(next);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return finish(new Error(`下载失败 HTTP ${res.statusCode}`));
        }
        ensureDir(path.dirname(dest));
        const tmp = `${dest}.part`;
        const out = fs.createWriteStream(tmp);
        let bytes = 0;
        let lastReport = Date.now();
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (onProgress && Date.now() - lastReport > 5000) { lastReport = Date.now(); try { onProgress(bytes); } catch { /* ignore */ } }
        });
        res.on('error', (err) => { try { out.destroy(); } catch { /* ignore */ } try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } finish(err); });
        out.on('error', (err) => { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } finish(err); });
        out.on('finish', () => {
          try { fs.renameSync(tmp, dest); } catch (err) { return finish(err); }
          safeLog(logger, 'info', 'browser_download_complete', `浏览器压缩包下载完成（${(bytes / 1048576).toFixed(1)} MB）`);
          finish(null, { bytes, path: dest });
        });
        res.pipe(out);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('浏览器下载超时')));
      req.on('error', (err) => finish(err));
    };
    try { visit(url); } catch (err) { finish(err); }
  });
}

/** Pick the stable Chrome for Testing build for this OS/arch. Network fetch is injectable for tests. */
export async function getChromeForTestingInfo({ platformName = process.platform, arch = process.arch, fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const platformKey = platformName === 'win32' || platformName === 'windows' ? 'win64'
    : (platformName === 'linux' ? 'linux64' : null);
  if (!platformKey) throw new Error(`当前平台不支持自动下载 Chrome for Testing: ${platformName}`);
  if (arch !== 'x64') throw new Error(`当前 CPU 架构不支持自动下载 Chrome for Testing: ${arch}（可手动设置 BROWSER_PATH）`);
  const res = await fetchImpl(CFT_JSON_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`获取 Chrome for Testing 版本失败 HTTP ${res.status}`);
  const data = await res.json();
  const version = data?.channels?.Stable?.version;
  const entry = (data?.channels?.Stable?.downloads?.chrome || []).find((d) => d.platform === platformKey);
  if (!version || !entry?.url) throw new Error(`Chrome for Testing 元数据缺少 ${platformKey} 下载地址`);
  return { version, platformKey, url: entry.url };
}

async function downloadChromeForTesting({ cacheDir, platformName = process.platform, arch = process.arch, logger = null, fetchImpl = fetch, downloadImpl = downloadFile } = {}) {
  const info = await getChromeForTestingInfo({ platformName, arch, fetchImpl });
  const targetDir = path.join(cacheDir, info.version, info.platformKey);
  const existing = exeFromExtractDir(targetDir, info.platformKey);
  if (existing) return { exe: existing, version: info.version, source: 'managed-cache', browser: 'Chrome for Testing' };
  safeLog(logger, 'info', 'browser_install_start', `未找到可用浏览器，自动下载 Chrome for Testing ${info.version}（${info.platformKey}）到脚本目录 browser-cache，约 150–200 MB，请稍候…`);
  const zipPath = path.join(cacheDir, info.version, `chrome-${info.platformKey}.zip`);
  ensureDir(path.dirname(zipPath));
  await downloadImpl(info.url, zipPath, { logger });
  const zip = fs.readFileSync(zipPath);
  if (zip.length < 1024 * 1024) throw new Error('下载的浏览器压缩包异常偏小，已拒绝解压');
  extractZipBuffer(zip, targetDir, logger);
  const exe = exeFromExtractDir(targetDir, info.platformKey);
  if (!exe) throw new Error('浏览器压缩包解压后未找到可执行文件');
  try { fs.rmSync(zipPath, { force: true }); } catch { /* keep zip if removal fails */ }
  const meta = { exe, version: info.version, browser: 'Chrome for Testing', platform: info.platformKey, installedAt: new Date().toISOString() };
  ensureDir(cacheDir);
  fs.writeFileSync(path.join(cacheDir, 'current.json'), JSON.stringify(meta, null, 2));
  safeLog(logger, 'info', 'browser_install_complete', `Chrome for Testing ${info.version} 已安装到脚本目录 browser-cache`);
  return { ...meta, source: 'auto-installed' };
}

function findPkg() {
  const candidates = ['pkg', '/data/data/com.termux/files/usr/bin/pkg'];
  for (const c of candidates) {
    if (c === 'pkg') continue;
    if (fileExists(c)) return c;
  }
  return process.env.PREFIX && fileExists(path.join(process.env.PREFIX, 'bin', 'pkg')) ? path.join(process.env.PREFIX, 'bin', 'pkg') : null;
}

function installTermuxChromium({ logger = null } = {}) {
  const pkg = findPkg();
  if (!pkg) return { ok: false, reason: '未找到 pkg 命令（请在 Termux 中手动执行: pkg install chromium）' };
  safeLog(logger, 'info', 'browser_termux_install', 'Termux 未找到 Chromium，尝试 pkg install -y chromium（可能需要几分钟）…');
  try {
    const r = spawnSync(pkg, ['install', '-y', 'chromium'], { timeout: 300000, encoding: 'utf8', env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
    if (r.status !== 0) return { ok: false, reason: `pkg install chromium 失败（exit ${r.status}）` };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `自动安装 Termux Chromium 失败: ${err.message}` };
  }
}

/**
 * Unified browser management entry: BROWSER_PATH -> system browsers -> managed cache ->
 * optional auto-install (Chrome for Testing on Windows/Linux x64; pkg chromium on Termux).
 * Returns { path, source, version?, reason? }; never throws for "not found".
 */
export async function ensureManagedBrowser({
  root,
  explicitPath = null,
  autoInstall = true,
  platform = detectPlatform(),
  env = process.env,
  preferExtension = false,
  logger = null,
  fetchImpl = fetch,
  downloadImpl = downloadFile,
  cacheDir = null,
} = {}) {
  const found = resolveSystemBrowser({ explicitPath, platform, env, preferExtension, logger });
  if (found) return { path: found.exe, source: found.source };
  const cache = path.resolve(cacheDir || path.join(root || process.cwd(), 'browser-cache'));
  const meta = readCacheMeta(cache);
  if (meta) return { path: meta.exe, source: 'managed-cache', version: meta.version };
  if (!autoInstall) return { path: null, reason: '未找到可用浏览器，且 BROWSER_AUTO_INSTALL 已关闭' };
  if (platform.isTermux) {
    const r = installTermuxChromium({ logger });
    if (r.ok) {
      const found2 = resolveSystemBrowser({ explicitPath, platform, env, preferExtension, logger });
      if (found2) return { path: found2.exe, source: 'termux-pkg' };
    }
    return { path: null, reason: r.reason || 'Termux Chromium 安装后仍未找到浏览器' };
  }
  try {
    const r = await downloadChromeForTesting({ cacheDir: cache, platformName: platform.isWindows ? 'windows' : 'linux', arch: platform.arch || process.arch, logger, fetchImpl, downloadImpl });
    return { path: r.exe, source: r.source, version: r.version };
  } catch (err) {
    return { path: null, reason: `自动下载浏览器失败: ${err.message}` };
  }
}

