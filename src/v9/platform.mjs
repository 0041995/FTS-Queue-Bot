import fs from 'node:fs';
import path from 'node:path';

export function detectPlatform({ env = process.env, nodePlatform = process.platform, arch = process.arch } = {}) {
  let name;
  if (env.FATRIS_PLATFORM) {
    const forced = String(env.FATRIS_PLATFORM).toLowerCase();
    name = forced.includes('termux') || forced === 'android' ? 'termux' : forced.includes('win') ? 'windows' : 'linux';
  } else if (env.TERMUX_VERSION || String(env.PREFIX || '').includes('com.termux') || nodePlatform === 'android') {
    name = 'termux';
  } else if (nodePlatform === 'win32') {
    name = 'windows';
  } else {
    name = 'linux';
  }
  const isTermux = name === 'termux';
  return {
    name,
    label: name === 'windows' ? 'Windows' : isTermux ? 'Termux (Android)' : 'Linux',
    arch: arch || 'unknown',
    nodePlatform,
    isWindows: name === 'windows',
    isLinux: name === 'linux',
    isTermux,
    simulated: Boolean(env.FATRIS_PLATFORM) || (isTermux && nodePlatform !== 'android'),
    extensionSupported: !isTermux,
    headlessDefault: true,
    notes: isTermux
      ? ['扩展已自动禁用（Termux 降级路径）', 'Chromium 使用无头模式与 CDP', '系统脚本只构造最小请求头（content-type / authorization）']
      : ['受控 Chrome/Chromium 实例 + CDP', '扩展 auto 模式：失败会明确降级为 CDP-only'],
  };
}

export function chromeExecutableCandidates({ platform, env = process.env } = {}) {
  const p = typeof platform === 'string' ? { name: platform } : platform;
  const candidates = [];
  if (env.FATRIS_CHROME_PATH) candidates.push(env.FATRIS_CHROME_PATH);
  if (p.name === 'windows') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
    for (const root of [env.PROGRAMFILES, env['PROGRAMFILES(X86)']].filter(Boolean)) {
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else {
    const prefix = env.PREFIX || '';
    if (prefix) candidates.push(path.join(prefix, 'bin', 'chromium'), path.join(prefix, 'bin', 'chromium-browser'), path.join(prefix, 'bin', 'google-chrome'));
    candidates.push(
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/snap/bin/chromium',
      '/data/data/com.termux/files/usr/bin/chromium',
      '/data/data/com.termux/files/usr/bin/chromium-browser',
      '/data/data/com.termux/files/usr/bin/google-chrome',
    );
  }
  return [...new Set(candidates)];
}

export function findChromeExecutable({ platform = detectPlatform(), env = process.env, explicitPath = null, preferExtension = false } = {}) {
  if (explicitPath) {
    if (fs.existsSync(explicitPath)) return explicitPath;
    throw new Error(`指定的浏览器不存在：${explicitPath}`);
  }
  let candidates = chromeExecutableCandidates({ platform, env });
  if (preferExtension && platform.name === 'windows' && !env.FATRIS_CHROME_PATH) {
    // Branded Chrome 137+ ignores --load-extension. Edge/Chromium on Windows still accepts it;
    // prefer those for auto extension loading, while keeping Chrome available for CDP-only runs.
    const isEdge = (c) => /msedge\.exe$/i.test(c);
    candidates = [...candidates.filter(isEdge), ...candidates.filter((c) => !isEdge(c))];
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

export function defaultExtensionDir({ cwd = process.cwd(), moduleDir = null } = {}) {
  const candidates = [];
  if (moduleDir) candidates.push(path.resolve(moduleDir, '..', '..', 'extension'));
  // 优先 dist/extension：带公钥 key 的构建产物的固定扩展 ID；源码 extension/ 不含 key 仅作兜底
  candidates.push(path.join(cwd, 'dist', 'extension'), path.join(cwd, 'extension'));
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    } catch { /* ignore */ }
  }
  return null;
}

export function redactSpawnEnvForLog(env = process.env) {
  return Object.keys(env).filter((k) => !/TOKEN|KEY|SECRET|PASSWORD/i.test(k));
}
