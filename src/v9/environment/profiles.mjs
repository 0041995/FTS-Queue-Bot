import { FatrisError } from '../errors.mjs';
import { mulberry32, hashSeed, pick, randomInt } from '../util.mjs';

export const LOCALE_TIMEZONES = Object.freeze({
  'en-US': ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'],
  'en-GB': ['Europe/London'],
  'zh-CN': ['Asia/Shanghai'],
  'zh-TW': ['Asia/Taipei'],
  'ja-JP': ['Asia/Tokyo'],
  'ko-KR': ['Asia/Seoul'],
  'es-ES': ['Europe/Madrid'],
  'de-DE': ['Europe/Berlin', 'Europe/Vienna'],
  'fr-FR': ['Europe/Paris', 'Europe/Brussels'],
  'pt-BR': ['America/Sao_Paulo'],
  'tr-TR': ['Europe/Istanbul'],
  'vi-VN': ['Asia/Ho_Chi_Minh'],
  'id-ID': ['Asia/Jakarta'],
  'ru-RU': ['Europe/Moscow', 'Asia/Almaty'],
});

export const GPU_TIERS = Object.freeze({
  software: { vendor: 'Google Inc. (Google)', renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)' },
  low: { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  mid: { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  high: { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
});

const WINDOWS_SCREENS = [
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 657 }, deviceScaleFactor: 1 },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 738 }, deviceScaleFactor: 1.25 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1536, height: 730 }, deviceScaleFactor: 1.25 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 955 }, deviceScaleFactor: 1 },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 2560, height: 1315 }, deviceScaleFactor: 1 },
  { screen: { width: 1440, height: 900 }, viewport: { width: 1440, height: 780 }, deviceScaleFactor: 1 },
];

const LINUX_SCREENS = [
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 650 }, deviceScaleFactor: 1 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 950 }, deviceScaleFactor: 1 },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 2560, height: 1320 }, deviceScaleFactor: 1 },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 760 }, deviceScaleFactor: 1.25 },
];

const TERMUX_SCREEN = { screen: { width: 1280, height: 720 }, viewport: { width: 1280, height: 660 }, deviceScaleFactor: 1 };

const HARDWARE = {
  windows: [
    { tier: 'low', hardwareConcurrency: 4, deviceMemory: 8, gpu: 'low', cpuThrottle: 2 },
    { tier: 'mid', hardwareConcurrency: 8, deviceMemory: 8, gpu: 'mid', cpuThrottle: 1 },
    { tier: 'mid', hardwareConcurrency: 12, deviceMemory: 16, gpu: 'mid', cpuThrottle: 1 },
    { tier: 'high', hardwareConcurrency: 16, deviceMemory: 16, gpu: 'high', cpuThrottle: 1 },
  ],
  linux: [
    { tier: 'low', hardwareConcurrency: 4, deviceMemory: 8, gpu: 'low', cpuThrottle: 2 },
    { tier: 'mid', hardwareConcurrency: 8, deviceMemory: 8, gpu: 'mid', cpuThrottle: 1 },
    { tier: 'high', hardwareConcurrency: 16, deviceMemory: 16, gpu: 'high', cpuThrottle: 1 },
  ],
  termux: [
    { tier: 'low', hardwareConcurrency: 8, deviceMemory: 8, gpu: 'software', cpuThrottle: 2 },
    { tier: 'mid', hardwareConcurrency: 8, deviceMemory: 8, gpu: 'software', cpuThrottle: 1 },
  ],
};

export function normalizePlatformName(value) {
  const s = String(value || '').toLowerCase();
  if (s.includes('termux') || s === 'android') return 'termux';
  if (s === 'win32' || s.includes('windows')) return 'windows';
  return 'linux';
}

function buildUserAgent({ kind, platform, chromeMajor }) {
  const major = Number(chromeMajor) || 0;
  if (!(major >= 100 && major < 300)) throw new FatrisError('BROWSER_VERSION_UNKNOWN', `无法构造自洽 UA：浏览器主版本 ${chromeMajor}`);
  const base = `AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  if (kind === 'windows') return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${base}`;
  if (kind === 'termux') return `Mozilla/5.0 (X11; Linux aarch64) ${base}`;
  return `Mozilla/5.0 (X11; Linux x86_64) ${base}`;
}

export function resolvePlatformFromEnv(env = process.env) {
  if (env.FATRIS_PLATFORM) return normalizePlatformName(env.FATRIS_PLATFORM);
  if (env.TERMUX_VERSION || env.PREFIX?.includes('com.termux') || process.platform === 'android') return 'termux';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

export function createEnvironmentProfile({ seed = 'fatris', platform = 'linux', chromeMajor = 157, index = 0, overrides = {}, headless = true } = {}) {
  const kind = normalizePlatformName(platform);
  const rng = mulberry32(`${seed}:${kind}:${index}`);
  const locale = pick(rng, Object.keys(LOCALE_TIMEZONES));
  const timezone = pick(rng, LOCALE_TIMEZONES[locale]);
  let screenSpec;
  let hardware;
  let platformToken;
  let platformLabel;
  let cpuThrottleDefault;
  if (kind === 'windows') {
    screenSpec = pick(rng, WINDOWS_SCREENS);
    hardware = pick(rng, HARDWARE.windows);
    platformToken = 'Win32';
    platformLabel = 'Windows';
    cpuThrottleDefault = hardware.cpuThrottle;
  } else if (kind === 'termux') {
    screenSpec = TERMUX_SCREEN;
    hardware = pick(rng, HARDWARE.termux);
    platformToken = 'Linux aarch64';
    platformLabel = 'Linux';
    cpuThrottleDefault = hardware.cpuThrottle;
  } else {
    screenSpec = pick(rng, LINUX_SCREENS);
    hardware = pick(rng, HARDWARE.linux);
    platformToken = 'Linux x86_64';
    platformLabel = 'Linux';
    cpuThrottleDefault = hardware.cpuThrottle;
  }
  // Touch-only variation is limited to convertible Windows laptops. A touch-enabled Windows
  // desktop with maxTouchPoints=10 is physically plausible; Linux headless profiles are non-touch.
  const touch = kind === 'windows' && hardware.tier !== 'low' ? rng() < 0.4 : false;
  const maxTouchPoints = touch ? 10 : 0;
  const gpu = GPU_TIERS[hardware.gpu];
  const base = {
    id: `${kind}-${hardware.tier}-${locale}-${index}`,
    kind,
    platform: platformToken,
    platformLabel,
    architecture: kind === 'termux' ? 'arm' : 'x86',
    userAgent: buildUserAgent({ kind, platform: platformToken, chromeMajor }),
    chromeMajor: Number(chromeMajor),
    locale,
    timezone,
    viewport: { ...screenSpec.viewport },
    screen: { ...screenSpec.screen },
    deviceScaleFactor: screenSpec.deviceScaleFactor,
    hasTouch: touch,
    mobile: false,
    maxTouchPoints,
    hardwareConcurrency: hardware.hardwareConcurrency,
    deviceMemory: hardware.deviceMemory,
    hardwareTier: hardware.tier,
    gpuTier: hardware.gpu,
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    cpuThrottle: cpuThrottleDefault,
    canvasSeed: Math.floor(rng() * 0x7fffffff),
    headless: Boolean(headless),
    source: 'deterministic-coherent-profile',
  };
  const merged = { ...base, ...(overrides || {}) };
  // Nested screen/viewport overrides replace the whole object so width/height never mix.
  if (overrides?.viewport) merged.viewport = { ...overrides.viewport };
  if (overrides?.screen) merged.screen = { ...overrides.screen };
  merged.id = overrides?.id || base.id;
  merged.chromeMajor = Number(chromeMajor);
  merged.userAgent = overrides?.userAgent || buildUserAgent({ kind, platform: merged.platform || platformToken, chromeMajor });
  const checked = validateEnvironmentProfile(merged, { chromeMajor });
  if (!checked.ok) throw new FatrisError('ENVIRONMENT_INVALID', `环境画像自洽校验失败：${checked.errors.join('; ')}`);
  return merged;
}

export function validateEnvironmentProfile(env, { chromeMajor = env?.chromeMajor } = {}) {
  const errors = [];
  if (!env || typeof env !== 'object') return { ok: false, errors: ['profile must be object'] };
  const kind = normalizePlatformName(env.kind);
  if (!['windows', 'linux', 'termux'].includes(kind)) errors.push('kind must be windows/linux/termux');
  if (env.kind !== kind) errors.push('kind must be normalized');
  const major = Number(chromeMajor);
  if (!(major >= 100 && major < 300)) errors.push('chromeMajor unavailable');
  if (typeof env.userAgent !== 'string' || !env.userAgent.includes(`Chrome/${major}.`)) errors.push('UA Chrome major must match actual browser');
  if (env.chromeMajor !== major) errors.push('chromeMajor mismatch');
  if (kind === 'windows' && (!env.userAgent.includes('Windows NT 10.0; Win64; x64') || env.platform !== 'Win32')) errors.push('Windows UA/platform mismatch');
  if (kind === 'linux' && (!env.userAgent.includes('X11; Linux x86_64') || env.platform !== 'Linux x86_64')) errors.push('Linux UA/platform mismatch');
  if (kind === 'termux' && (!env.userAgent.includes('X11; Linux aarch64') || env.platform !== 'Linux aarch64')) errors.push('Termux UA/platform mismatch');
  if (!Object.hasOwn(LOCALE_TIMEZONES, env.locale)) errors.push('locale not in supported pool');
  else if (!LOCALE_TIMEZONES[env.locale].includes(env.timezone)) errors.push('timezone not coherent with locale');
  try { new Intl.DateTimeFormat('en', { timeZone: env.timezone }); } catch { errors.push('timezone is not a valid IANA zone'); }
  for (const key of ['viewport', 'screen']) {
    const d = env[key];
    if (!d || !Number.isInteger(d.width) || !Number.isInteger(d.height) || d.width < 800 || d.height < 500 || d.width > 10000 || d.height > 10000) {
      errors.push(`${key} dimensions invalid`);
    }
  }
  if (env.viewport && env.screen) {
    if (env.viewport.width > env.screen.width) errors.push('viewport wider than screen');
    if (env.viewport.height > env.screen.height) errors.push('viewport taller than screen');
  }
  if (![1, 1.25, 1.5, 2].includes(env.deviceScaleFactor)) errors.push('deviceScaleFactor not in coherent set');
  if (typeof env.hasTouch !== 'boolean') errors.push('hasTouch must be boolean');
  if (env.hasTouch !== (Number(env.maxTouchPoints) > 0)) errors.push('hasTouch/maxTouchPoints mismatch');
  if (!(Number.isInteger(env.maxTouchPoints) && env.maxTouchPoints >= 0 && env.maxTouchPoints <= 10)) errors.push('maxTouchPoints invalid');
  if (![2, 4, 8, 12, 16, 32].includes(env.hardwareConcurrency)) errors.push('hardwareConcurrency invalid');
  if (![2, 4, 8, 16].includes(env.deviceMemory)) errors.push('deviceMemory invalid');
  if (env.mobile !== false) errors.push('mobile must be false for supported desktop/Termux builds');
  if (env.gpuTier && !Object.hasOwn(GPU_TIERS, env.gpuTier)) errors.push('gpuTier invalid');
  if (env.gpuTier && GPU_TIERS[env.gpuTier]) {
    if (env.webglVendor !== GPU_TIERS[env.gpuTier].vendor || env.webglRenderer !== GPU_TIERS[env.gpuTier].renderer) errors.push('WebGL strings inconsistent with gpuTier');
  }
  if (!(env.cpuThrottle >= 1 && env.cpuThrottle <= 4)) errors.push('cpuThrottle must be 1-4');
  if ((env.hardwareTier === 'low' || env.hardwareTier === 'termux') && env.cpuThrottle <= 1) errors.push('low tier must not claim full-speed CPU');
  if (kind === 'termux' && env.gpuTier !== 'software') errors.push('Termux headless GPU must be declared software');
  if (env.headless !== true && kind === 'termux') errors.push('Termux must be headless');
  return { ok: errors.length === 0, errors };
}

export function materializeEnvironmentWithBrowser(env, { chromeMajor }) {
  const major = Number(chromeMajor);
  const base = { ...env, chromeMajor: major, userAgent: buildUserAgent({ kind: env.kind, platform: env.platform, chromeMajor: major }) };
  const checked = validateEnvironmentProfile(base, { chromeMajor: major });
  if (!checked.ok) throw new FatrisError('ENVIRONMENT_INVALID', checked.errors.join('; '));
  return base;
}

/** The script injected at document_start only declares values already in the profile. */
export function buildEnvironmentInitScript(env) {
  const e = JSON.stringify({
    deviceMemory: env.deviceMemory,
    hardwareConcurrency: env.hardwareConcurrency,
    webglVendor: env.webglVendor,
    webglRenderer: env.webglRenderer,
    maxTouchPoints: env.maxTouchPoints,
  });
  return `(() => {
  const P = ${e};
  try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => P.deviceMemory, configurable: true }); } catch {}
  try { Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => P.hardwareConcurrency, configurable: true }); } catch {}
  try { Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => P.maxTouchPoints, configurable: true }); } catch {}
  const patch = (proto) => {
    if (!proto || !proto.getParameter) return;
    const original = proto.getParameter;
    proto.getParameter = function (param) {
      if (param === 37445) return P.webglVendor;
      if (param === 37446) return P.webglRenderer;
      return original.call(this, param);
    };
  };
  try { patch(window.WebGLRenderingContext && WebGLRenderingContext.prototype); } catch {}
  try { patch(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype); } catch {}
})();`;
}

export function summarizeEnvironments(list) {
  const envs = Array.isArray(list) ? list : [];
  const uniq = (keyFn) => new Set(envs.map(keyFn)).size;
  const share = (keyFn) => {
    const counts = new Map();
    for (const e of envs) counts.set(keyFn(e), (counts.get(keyFn(e)) || 0) + 1);
    return counts.size ? Math.max(...counts.values()) / envs.length : 0;
  };
  return {
    count: envs.length,
    browserBuilds: uniq((e) => `${e.kind}:${e.chromeMajor}:${/Edg\//.test(e.userAgent) ? 'edge' : 'chrome'}`),
    uniqueUAs: uniq((e) => e.userAgent),
    uniqueLocales: uniq((e) => e.locale),
    uniqueTimezones: uniq((e) => e.timezone),
    uniqueViewports: uniq((e) => `${e.viewport.width}x${e.viewport.height}`),
    uniqueScreens: uniq((e) => `${e.screen.width}x${e.screen.height}`),
    uniqueDPRs: uniq((e) => e.deviceScaleFactor),
    touchProfiles: envs.filter((e) => e.hasTouch).length,
    uniqueHardware: uniq((e) => `${e.hardwareConcurrency}/${e.deviceMemory}/${e.gpuTier}`),
    uniqueWebgl: uniq((e) => e.webglRenderer),
    maxUAShare: share((e) => e.userAgent),
    maxLocaleShare: share((e) => e.locale),
    maxTimezoneShare: share((e) => e.timezone),
    maxViewportShare: share((e) => `${e.viewport.width}x${e.viewport.height}`),
  };
}

export function assertFarmDiversity(environments, { minCount = 4 } = {}) {
  const stats = summarizeEnvironments(environments);
  const errors = [];
  if (stats.count < minCount) errors.push(`need at least ${minCount} environments`);
  // UA is tied to the actual browser build and OS token. Multiple instances on one installed
  // browser intentionally share that UA (a fake OS/major would contradict the live browser).
  // We require at least one distinct UA per distinct declared browser build, not more.
  if (stats.count > 0 && stats.uniqueUAs < stats.browserBuilds) errors.push('UA/build coherence failed');
  if (stats.count >= 4 && stats.uniqueTimezones < 2) errors.push('timezone variation missing');
  if (stats.count >= 4 && stats.uniqueViewports < 2) errors.push('viewport variation missing');
  if (stats.count >= 6 && stats.uniqueHardware < 2) errors.push('hardware variation missing');
  return { ok: errors.length === 0, errors, stats };
}

export function generateFarmEnvironments({ count, seed = 'fatris', platform = 'linux', chromeMajor = 157, headless = true, overridesByIndex = {} } = {}) {
  const envs = [];
  for (let i = 0; i < count; i++) {
    envs.push(createEnvironmentProfile({ seed, platform, chromeMajor, index: i, headless, overrides: overridesByIndex[i] || overridesByIndex[String(i)] || {} }));
  }
  return envs;
}

export { buildUserAgent, hashSeed, randomInt };
