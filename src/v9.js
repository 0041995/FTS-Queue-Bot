var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/v9/errors.mjs
function parseApiError(status, body) {
  let parsed = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return new ApiError({ code: `HTTP_${status || 0}`, message: "invalid error response body", status, retryable: status >= 500 || status === 429 });
  }
  const rawCode = typeof parsed.error === "string" && parsed.error ? parsed.error : null;
  const message = typeof parsed.message === "string" && parsed.message ? parsed.message : rawCode || `HTTP ${status}`;
  const details = parsed.details;
  const retryable = rawCode === "SESSION_EXPIRED" || rawCode === "CAPTCHA_REQUIRED" || status >= 500;
  const code = rawCode || `HTTP_${status || 0}`;
  if (rawCode === KNOWN_API_ERRORS.CAPTCHA_REQUIRED) return new CaptchaRequiredError(details, message);
  if (rawCode === KNOWN_API_ERRORS.NOT_FOUND) return new ApiError({ code: "not_found", message, status, details, retryable: false });
  return new ApiError({ code, message, status, details, retryable });
}
function isSessionExpired(err2) {
  return Boolean(err2) && (err2.code === "SESSION_EXPIRED" || err2.code === "session_expired" || err2.status === 401);
}
var KNOWN_API_ERRORS, FatrisError, ApiError, CaptchaRequiredError, CaptchaPausedError;
var init_errors = __esm({
  "src/v9/errors.mjs"() {
    KNOWN_API_ERRORS = Object.freeze({
      SESSION_EXPIRED: "SESSION_EXPIRED",
      CHALLENGE_EXPIRED: "CHALLENGE_EXPIRED",
      CAPTCHA_REQUIRED: "CAPTCHA_REQUIRED",
      NOT_FOUND: "not_found"
    });
    FatrisError = class extends Error {
      constructor(code, message, { details = void 0, retryable = false, cause = void 0, pausedUntil = void 0 } = {}) {
        super(String(message || code));
        this.name = "FatrisError";
        this.code = String(code || "FATRIS_ERROR");
        this.details = details;
        this.retryable = Boolean(retryable);
        if (cause !== void 0) this.cause = cause;
        if (pausedUntil !== void 0) this.pausedUntil = pausedUntil;
      }
    };
    ApiError = class extends FatrisError {
      constructor({ code, message, status, details, retryable = false }) {
        super(code || `HTTP_${status || 0}`, message || "API request failed", { details, retryable });
        this.name = "ApiError";
        this.status = status;
      }
    };
    CaptchaRequiredError = class extends FatrisError {
      constructor(details, message = "CAPTCHA_REQUIRED") {
        super(KNOWN_API_ERRORS.CAPTCHA_REQUIRED, message, { details });
        this.name = "CaptchaRequiredError";
      }
    };
    CaptchaPausedError = class extends FatrisError {
      constructor(message, { attempts = 0, pausedUntil = null, reason = "max_attempts" } = {}) {
        super("CAPTCHA_PAUSED", message, { details: { attempts, reason }, pausedUntil });
        this.name = "CaptchaPausedError";
        this.attempts = attempts;
        this.pausedUntil = pausedUntil;
        this.reason = reason;
      }
    };
  }
});

// src/v9/http/headers.mjs
var headers_exports = {};
__export(headers_exports, {
  PERMIT_API_PATHS: () => PERMIT_API_PATHS,
  assertAllowedPermitPath: () => assertAllowedPermitPath,
  buildMinimalHeaders: () => buildMinimalHeaders,
  isAllowedPermitPath: () => isAllowedPermitPath,
  joinPermitUrl: () => joinPermitUrl,
  parseMaybeJson: () => parseMaybeJson,
  readResponsePayload: () => readResponsePayload
});
function buildMinimalHeaders({ token = null } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}
function isAllowedPermitPath(pathname) {
  if (typeof pathname !== "string") return false;
  const noQuery = pathname.split("?")[0];
  return PERMIT_API_PATHS.includes(noQuery);
}
function assertAllowedPermitPath(pathname) {
  if (!isAllowedPermitPath(pathname)) throw new FatrisError("PERMIT_PATH_NOT_ALLOWED", `不允许的许可接口路径：${String(pathname).slice(0, 80)}`);
  return pathname;
}
function parseMaybeJson(text) {
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
function joinPermitUrl(baseUrl, pathname) {
  assertAllowedPermitPath(pathname);
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const path7 = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${base}${path7}`;
}
async function readResponsePayload(response) {
  const text = await response.text();
  return parseMaybeJson(text);
}
var PERMIT_API_PATHS;
var init_headers = __esm({
  "src/v9/http/headers.mjs"() {
    init_errors();
    PERMIT_API_PATHS = Object.freeze(["/challenge", "/session", "/permit", "/captcha/refresh"]);
  }
});

// src/v9/entry.mjs
var entry_exports = {};
__export(entry_exports, {
  OPS: () => ops_exports,
  _test: () => _test,
  acquirePermit: () => acquirePermit,
  close: () => close,
  configure: () => configure,
  default: () => entry_default,
  getStatus: () => getStatus,
  ops: () => ops
});
module.exports = __toCommonJS(entry_exports);
var import_node_fs7 = __toESM(require("node:fs"), 1);
var import_node_path6 = __toESM(require("node:path"), 1);
init_errors();

// src/v9/util.mjs
var import_node_fs = __toESM(require("node:fs"), 1);
var import_node_crypto = __toESM(require("node:crypto"), 1);
function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}
function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error("aborted"));
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}
function ensureDir(dir) {
  import_node_fs.default.mkdirSync(dir, { recursive: true });
  return dir;
}
function hashSeed(input) {
  const h = import_node_crypto.default.createHash("sha256").update(String(input)).digest();
  return h.readUInt32LE(0) || 1;
}
function mulberry32(seed) {
  let a = (typeof seed === "number" ? seed : hashSeed(seed)) >>> 0;
  return function next() {
    a = a + 1831565813 >>> 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length];
}
function withTimeout(promise, ms, label = "operation", signal) {
  if (!ms || ms <= 0) return Promise.resolve(promise);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  const abort = new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason || new Error("aborted"));
    else signal?.addEventListener?.("abort", () => reject(signal.reason || new Error("aborted")), { once: true });
  });
  return Promise.race([Promise.resolve(promise), timeout, abort]).finally(() => clearTimeout(timer));
}

// src/v9/platform.mjs
var import_node_fs2 = __toESM(require("node:fs"), 1);
var import_node_path = __toESM(require("node:path"), 1);
function detectPlatform({ env = process.env, nodePlatform = process.platform, arch = process.arch } = {}) {
  let name;
  if (env.FATRIS_PLATFORM) {
    const forced = String(env.FATRIS_PLATFORM).toLowerCase();
    name = forced.includes("termux") || forced === "android" ? "termux" : forced.includes("win") ? "windows" : "linux";
  } else if (env.TERMUX_VERSION || String(env.PREFIX || "").includes("com.termux") || nodePlatform === "android") {
    name = "termux";
  } else if (nodePlatform === "win32") {
    name = "windows";
  } else {
    name = "linux";
  }
  const isTermux = name === "termux";
  return {
    name,
    label: name === "windows" ? "Windows" : isTermux ? "Termux (Android)" : "Linux",
    arch: arch || "unknown",
    nodePlatform,
    isWindows: name === "windows",
    isLinux: name === "linux",
    isTermux,
    simulated: Boolean(env.FATRIS_PLATFORM) || isTermux && nodePlatform !== "android",
    extensionSupported: !isTermux,
    headlessDefault: true,
    notes: isTermux ? ["扩展已自动禁用（Termux 降级路径）", "Chromium 使用无头模式与 CDP", "系统脚本只构造最小请求头（content-type / authorization）"] : ["受控 Chrome/Chromium 实例 + CDP", "扩展 auto 模式：失败会明确降级为 CDP-only"]
  };
}
function chromeExecutableCandidates({ platform, env = process.env } = {}) {
  const p = typeof platform === "string" ? { name: platform } : platform;
  const candidates = [];
  if (env.FATRIS_CHROME_PATH) candidates.push(env.FATRIS_CHROME_PATH);
  if (p.name === "windows") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        import_node_path.default.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        import_node_path.default.join(root, "Google", "Chrome Beta", "Application", "chrome.exe"),
        import_node_path.default.join(root, "Chromium", "Application", "chrome.exe")
      );
    }
    for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"]].filter(Boolean)) {
      candidates.push(import_node_path.default.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    }
  } else {
    const prefix = env.PREFIX || "";
    if (prefix) candidates.push(import_node_path.default.join(prefix, "bin", "chromium"), import_node_path.default.join(prefix, "bin", "chromium-browser"), import_node_path.default.join(prefix, "bin", "google-chrome"));
    candidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/snap/bin/chromium",
      "/data/data/com.termux/files/usr/bin/chromium",
      "/data/data/com.termux/files/usr/bin/chromium-browser",
      "/data/data/com.termux/files/usr/bin/google-chrome"
    );
  }
  return [...new Set(candidates)];
}
function findChromeExecutable({ platform = detectPlatform(), env = process.env, explicitPath = null, preferExtension = false } = {}) {
  if (explicitPath) {
    if (import_node_fs2.default.existsSync(explicitPath)) return explicitPath;
    throw new Error(`指定的浏览器不存在：${explicitPath}`);
  }
  let candidates = chromeExecutableCandidates({ platform, env });
  if (preferExtension && platform.name === "windows" && !env.FATRIS_CHROME_PATH) {
    const isEdge = (c) => /msedge\.exe$/i.test(c);
    candidates = [...candidates.filter(isEdge), ...candidates.filter((c) => !isEdge(c))];
  }
  for (const candidate of candidates) {
    try {
      if (import_node_fs2.default.existsSync(candidate) && import_node_fs2.default.statSync(candidate).isFile()) return candidate;
    } catch {
    }
  }
  return null;
}
function defaultExtensionDir({ cwd = process.cwd(), moduleDir = null } = {}) {
  const candidates = [];
  if (moduleDir) candidates.push(import_node_path.default.resolve(moduleDir, "..", "..", "extension"));
  candidates.push(import_node_path.default.join(cwd, "dist", "extension"), import_node_path.default.join(cwd, "extension"));
  for (const dir of candidates) {
    try {
      if (import_node_fs2.default.existsSync(import_node_path.default.join(dir, "manifest.json"))) return dir;
    } catch {
    }
  }
  return null;
}

// src/v9/entry.mjs
init_headers();

// src/v9/permit/client.mjs
init_errors();

// src/v9/chain/guards.mjs
var import_ethers = require("ethers");
function validatePermit(data, expected = {}) {
  const fail = (code, message) => {
    const err2 = new Error(message);
    err2.code = code;
    throw err2;
  };
  if (!data || typeof data !== "object" || !data.permit || typeof data.permit !== "object") {
    fail("PERMIT_INVALID", "许可响应缺少 permit");
  }
  const p = data.permit;
  const player = String(p.player || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(player)) fail("PERMIT_INVALID", "许可 player 地址无效");
  if (expected.wallet && player.toLowerCase() !== String(expected.wallet).toLowerCase()) {
    fail("PERMIT_BINDING_MISMATCH", "许可 player 与请求钱包不一致");
  }
  const room = Number(p.room);
  if (!Number.isInteger(room) || room < 0 || room > 255) fail("PERMIT_INVALID", "许可 room 无效");
  if (expected.room != null && room !== Number(expected.room)) fail("PERMIT_BINDING_MISMATCH", "许可 room 与请求房间不一致");
  const decimal = (v) => {
    if (typeof v === "bigint") return v >= 0n ? v.toString() : null;
    if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
    if (typeof v === "string" && /^\d+$/.test(v)) return v;
    return null;
  };
  const round = decimal(p.round);
  const expiry = decimal(p.expiry);
  const nonce = decimal(p.nonce);
  if (round == null) fail("PERMIT_INVALID", "许可 round 不是非负十进制整数");
  if (expiry == null) fail("PERMIT_INVALID", "许可 expiry 不是非负十进制整数");
  if (nonce == null) fail("PERMIT_INVALID", "许可 nonce 不是非负十进制整数");
  if (typeof data.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(data.signature) || data.signature.length <= 2 || data.signature.length % 2 !== 0) {
    fail("PERMIT_INVALID", "许可 signature 格式无效");
  }
  if (expected.expectedRound != null && round !== String(expected.expectedRound)) {
    fail("PERMIT_ROUND_MISMATCH", "许可 round 与当前链上 expectedRound 不一致");
  }
  const nowSec = expected.nowSec ?? Math.floor(Date.now() / 1e3);
  if (BigInt(expiry) <= BigInt(nowSec)) fail("PERMIT_EXPIRED", "许可已过期");
  return {
    permit: { player, room, round, expiry, nonce },
    signature: data.signature
  };
}

// src/v9/captcha/parse.mjs
init_errors();
var IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i;
var MAX_IMAGE_BYTES = 2 * 1024 * 1024;
var MAX_DATA_URL_CHARS = 4 * 1024 * 1024;
function parseCaptchaDetails(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "CAPTCHA_REQUIRED 缺少 details");
  }
  const rawUrl = details.imageDataUrl;
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_DATA_URL_CHARS) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 imageDataUrl 缺失或过大");
  }
  const m = rawUrl.match(IMAGE_DATA_URL_RE);
  if (!m) throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 imageDataUrl 不是受支持的 base64 图片");
  const mimeType = `image/${m[1].toLowerCase() === "jpg" ? "jpeg" : m[1].toLowerCase()}`;
  const b64 = m[2].replace(/\s+/g, "");
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 base64 数据无效");
  }
  let imageBytes;
  try {
    imageBytes = Buffer.from(b64, "base64");
  } catch (err2) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码图片解码失败", { cause: err2 });
  }
  if (imageBytes.length === 0 || imageBytes.length > MAX_IMAGE_BYTES) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码图片为空或超过 2MB 限制");
  }
  if (typeof details.captchaId !== "string" && typeof details.captchaId !== "number") {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 captchaId 缺失");
  }
  const captchaId = String(details.captchaId);
  if (!captchaId || captchaId.length > 200) throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 captchaId 无效");
  if (typeof details.prompt !== "string" || details.prompt.length > 500) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 prompt 缺失或过长");
  }
  return {
    captchaId,
    prompt: details.prompt,
    imageDataUrl: `data:${mimeType};base64,${b64}`,
    imageBytes,
    mimeType,
    byteLength: imageBytes.length
  };
}
function normalizeCaptchaResponse(payload) {
  if (payload == null) throw new FatrisError("CAPTCHA_REFRESH_INVALID", "刷新验证码返回为空");
  const candidate = payload.details ?? payload.captcha ?? payload;
  return parseCaptchaDetails(candidate);
}
function sanitizeCaptchaForState(challenge) {
  return {
    captchaId: challenge.captchaId,
    prompt: challenge.prompt,
    mimeType: challenge.mimeType,
    byteLength: challenge.byteLength
  };
}
function extensionForMime(mimeType) {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/bmp":
      return "bmp";
    case "image/svg+xml":
      return "svg";
    default:
      return "img";
  }
}

// src/v9/permit/client.mjs
var DEFAULT_MAX_AUTH_RETRIES = 1;
var DEFAULT_MAX_LOGIN_RETRIES = 4;
var RETRYABLE_LOGIN_CODES = /* @__PURE__ */ new Set([
  "BAD_LOGIN_SIGNATURE",
  "CHALLENGE_EXPIRED",
  "INVALID_SIGNATURE",
  "SESSION_EXPIRED",
  "CHALLENGE_RESPONSE_INVALID",
  "PERMIT_NETWORK_ERROR",
  "PAGE_FETCH_FAILED"
]);
var EntryPermitClient = class {
  constructor({ baseUrl, profilePaths = { challenge: "/challenge", session: "/session", permit: "/permit", captchaRefresh: "/captcha/refresh" }, walletAddress, wallet, transport, logger = null, maxAuthRetries = DEFAULT_MAX_AUTH_RETRIES, maxLoginRetries = DEFAULT_MAX_LOGIN_RETRIES, loginBackoffBaseMs = 150, loginBackoffMaxMs = 1500, clock = () => Date.now(), captchaManager = null, captchaRefreshBody = null, sleepFn = null } = {}) {
    if (!baseUrl) throw new FatrisError("PERMIT_BASE_URL_REQUIRED", "缺少许可服务 baseUrl");
    if (!walletAddress) throw new FatrisError("WALLET_REQUIRED", "缺少钱包地址");
    if (!wallet || typeof wallet.signMessage !== "function") throw new FatrisError("WALLET_REQUIRED", "缺少可签名钱包适配器");
    if (!transport || typeof transport.request !== "function") throw new FatrisError("PERMIT_TRANSPORT_REQUIRED", "缺少许可服务传输层");
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.paths = profilePaths;
    this.walletAddress = walletAddress;
    this.wallet = wallet;
    this.transport = transport;
    this.logger = logger;
    this.maxAuthRetries = maxAuthRetries;
    this.maxLoginRetries = Math.max(1, Math.floor(Number(maxLoginRetries) || DEFAULT_MAX_LOGIN_RETRIES));
    this.loginBackoffBaseMs = Math.max(0, Number(loginBackoffBaseMs) || 0);
    this.loginBackoffMaxMs = Math.max(this.loginBackoffBaseMs, Number(loginBackoffMaxMs) || 1500);
    this.sleepFn = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
    this.clock = clock;
    this.captchaManager = captchaManager;
    this.captchaRefreshBody = typeof captchaRefreshBody === "function" ? captchaRefreshBody : null;
    this.session = null;
    this.metrics = { challenges: 0, sessions: 0, permitRequests: 0, sessionRefreshes: 0, captchas: 0, loginRetries: 0 };
  }
  _isRetryableLoginError(err2) {
    if (!err2) return false;
    if (RETRYABLE_LOGIN_CODES.has(String(err2.code || ""))) return true;
    if (err2.status === 401 || err2.status === 409 || err2.status === 425 || err2.status === 429) return true;
    if (err2.retryable === true) return true;
    const msg = String(err2.message || "");
    return /BAD_LOGIN_SIGNATURE|CHALLENGE_EXPIRED|challenge.*(expired|invalid|superseded|replaced)|login/i.test(msg);
  }
  _clearSession(expected = null) {
    if (!this.session) return;
    if (expected && this.session.token !== expected.token) return;
    this.session = null;
  }
  async _post(subPath, body, token = null) {
    const response = await this.transport.request({ path: subPath, body, token });
    if (!response || typeof response !== "object") throw new FatrisError("PERMIT_RESPONSE_INVALID", "许可服务没有返回响应");
    const { status, body: payload } = response;
    if (!(status >= 200 && status < 300)) throw parseApiError(status, payload);
    if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new FatrisError("PERMIT_RESPONSE_INVALID", `许可服务 ${subPath} 返回了非对象 JSON（HTTP ${status}）`);
    }
    return payload;
  }
  async createChallenge() {
    this.metrics.challenges++;
    const data = await this._post(this.paths.challenge, { wallet: this.walletAddress });
    if (typeof data.message !== "string" || data.message.length === 0 || data.message.length > 2e4) {
      throw new FatrisError("CHALLENGE_RESPONSE_INVALID", "挑战响应缺少有效的 message");
    }
    this.logger?.info?.("permit_challenge", "已获取登录挑战", { messageLength: data.message.length });
    return data.message;
  }
  // v1.11.0: 登录(挑战→签名→会话)带有限重试 —— 兼容"同一钱包在其它浏览器/网页同时登录"场景:
  // 并发登录会用新 /challenge 覆盖旧挑战(生产实测返回 401 BAD_LOGIN_SIGNATURE / CHALLENGE_EXPIRED)，
  // 这不是授权失败；丢弃旧挑战、换全新挑战重试(最多 maxLoginRetries 次，退避+抖动)。
  async createSession() {
    let lastErr = null;
    for (let attempt = 1; attempt <= this.maxLoginRetries; attempt++) {
      try {
        this.metrics.challenges++;
        const data = await this._post(this.paths.challenge, { wallet: this.walletAddress });
        if (typeof data.message !== "string" || data.message.length === 0 || data.message.length > 2e4) {
          throw new FatrisError("CHALLENGE_RESPONSE_INVALID", "挑战响应缺少有效的 message");
        }
        this.logger?.info?.("permit_challenge", "已获取登录挑战", { messageLength: data.message.length, attempt });
        let signature;
        try {
          signature = await this.wallet.signMessage(data.message);
        } catch (err2) {
          if (err2?.code) throw err2;
          throw new FatrisError("SIGN_FAILED", "登录消息签名失败", { cause: err2 });
        }
        if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) {
          throw new FatrisError("SIGNATURE_INVALID", "钱包返回的签名格式无效");
        }
        const sess = await this._post(this.paths.session, { wallet: this.walletAddress, signature });
        if (typeof sess.token !== "string" || sess.token.length < 8) {
          throw new FatrisError("SESSION_RESPONSE_INVALID", "会话响应缺少有效的 token");
        }
        this.metrics.sessions++;
        const rawExpiresAt = Number(sess.expiresAt);
        const expiresAt = Number.isFinite(rawExpiresAt) && rawExpiresAt > 0 && rawExpiresAt < 1e12 ? rawExpiresAt * 1e3 : rawExpiresAt;
        this.session = { token: sess.token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null };
        this.logger?.info?.("permit_session", "已换取 Bearer 会话", { expiresAt: this.session.expiresAt, attempt });
        return { token: this.session.token, expiresAt: this.session.expiresAt };
      } catch (err2) {
        lastErr = err2;
        if (!this._isRetryableLoginError(err2) || attempt >= this.maxLoginRetries) throw err2;
        this.metrics.loginRetries++;
        const delay = Math.min(this.loginBackoffMaxMs, this.loginBackoffBaseMs * attempt) + Math.floor(Math.random() * this.loginBackoffBaseMs);
        const isNetErr = err2?.code === "PERMIT_NETWORK_ERROR" || err2?.code === "PAGE_FETCH_FAILED";
        this.logger?.warn?.("permit_login_retry", isNetErr ? "登录请求网络异常，换新挑战重试" : "登录挑战被其它浏览器/页面的并发登录覆盖或过期，换新挑战重试", { attempt, maxRetries: this.maxLoginRetries, code: err2?.code || null, delayMs: delay });
        this.session = null;
        await this.sleepFn(delay);
      }
    }
    throw lastErr;
  }
  async ensureSession() {
    if (this.session && this.session.expiresAt && this.session.expiresAt - 6e4 > this.clock()) return { ...this.session };
    this.session = null;
    return this.createSession();
  }
  async refreshCaptcha(token, room = null) {
    const body = this.captchaRefreshBody && room != null ? this.captchaRefreshBody(Number(room)) : {};
    const data = await this._post(this.paths.captchaRefresh, body, token);
    return normalizeCaptchaResponse(data);
  }
  /**
   * Full official flow: challenge -> personal_sign -> session -> permit (with bounded captcha fallback).
   * A replayed login signature is never reused: SESSION_EXPIRED triggers at most maxAuthRetries
   * fresh challenge+signature pairs. CHALLENGE_EXPIRED is surfaced as a terminal error.
   */
  async getPermit(room, { captchaManager = this.captchaManager } = {}) {
    const roomNumber = Number(room);
    if (!Number.isInteger(roomNumber) || roomNumber < 0 || roomNumber > 255) throw new FatrisError("ROOM_INVALID", "房间号无效");
    let authRetries = 0;
    for (; ; ) {
      const session = await this.ensureSession();
      try {
        try {
          this.metrics.permitRequests++;
          const data = await this._post(this.paths.permit, { room: roomNumber }, session.token);
          const valid = validatePermit(data, { wallet: this.walletAddress, room: roomNumber });
          this.logger?.info?.("permit_issued", "一次性入场许可已签发", { room: roomNumber, round: valid.permit.round, expiry: valid.permit.expiry });
          return data;
        } catch (err2) {
          if (err2?.code === "CAPTCHA_REQUIRED" || err2?.code === "CAPTCHA_FAILED") {
            this.metrics.captchas++;
            if (!captchaManager) throw err2;
            let details;
            try {
              details = parseCaptchaDetails(err2.details);
            } catch {
              details = await this.refreshCaptcha(session.token, roomNumber);
            }
            this.logger?.warn?.("permit_captcha_required", "POST /permit 返回 CAPTCHA_REQUIRED", { room: roomNumber, prompt: details.prompt, imageBytes: details.byteLength });
            return await captchaManager.solve(details, {
              refresh: async () => this.refreshCaptcha(session.token, roomNumber),
              submit: async (answer) => {
                this.metrics.permitRequests++;
                const payload = await this._post(this.paths.permit, { room: roomNumber, captchaId: answer.captchaId, captchaAnswer: answer.captchaAnswer }, session.token);
                const valid = validatePermit(payload, { wallet: this.walletAddress, room: roomNumber });
                this.logger?.info?.("permit_issued", "验证码通过后一次性许可已签发", { room: roomNumber, round: valid.permit.round, expiry: valid.permit.expiry });
                return payload;
              }
            });
          }
          throw err2;
        }
      } catch (err2) {
        if (isSessionExpired(err2) && authRetries < this.maxAuthRetries) {
          authRetries++;
          this.metrics.sessionRefreshes++;
          this._clearSession(session);
          this.logger?.warn?.("permit_session_expired", "会话过期，使用全新挑战重新认证后仅重试一次", { retry: authRetries });
          continue;
        }
        throw err2;
      }
    }
  }
  /** Build a permit-independent login session for reverse-order checks/tests. */
  async authenticate() {
    this._clearSession();
    return this.createSession();
  }
  destroy() {
    this._clearSession();
  }
};
function createNodeTransport({ baseUrl, fetchImpl = fetch, timeoutMs = 2e4, headersBuilder = null } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return {
    kind: "node",
    async request({ path: path7, body, token = null }) {
      const headers = headersBuilder ? headersBuilder({ path: path7, body, token }) : (await Promise.resolve().then(() => (init_headers(), headers_exports))).buildMinimalHeaders({ token });
      let response;
      try {
        response = await fetchImpl(`${base}${path7}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (err2) {
        throw new FatrisError("PERMIT_NETWORK_ERROR", `许可服务网络错误：${err2.message}`, { cause: err2, retryable: true });
      }
      const text = await response.text();
      let payload = text;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
      }
      return { status: response.status, body: payload };
    }
  };
}

// src/v9/captcha/manager.mjs
init_errors();
var CaptchaManager = class {
  constructor({ config, logger = null, sleepFn = sleep, nowFn = Date.now, onState = null, strategy = null } = {}) {
    this.config = config;
    this.captcha = config.captcha;
    this.logger = logger;
    this.sleepFn = sleepFn;
    this.nowFn = nowFn;
    this.onState = onState;
    this.strategy = strategy;
    this.state = {
      attempts: 0,
      lastStatus: "idle",
      pausedUntil: null,
      pauseReason: null,
      lastAttemptAt: null,
      lastChallenge: null
    };
  }
  snapshot() {
    return { ...this.state, lastChallenge: this.state.lastChallenge ? { ...this.state.lastChallenge } : null };
  }
  _publish(patch) {
    this.state = { ...this.state, ...patch };
    try {
      this.onState?.(this.snapshot());
    } catch {
    }
    return this.snapshot();
  }
  _emit(level, event, message, fields = {}) {
    this.logger?.[level]?.(event, message, fields);
  }
  _backoffMs(attempt) {
    return Math.min(this.captcha.maxBackoffMs, this.captcha.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
  }
  _pause(reason, message) {
    const pausedUntil = this.nowFn() + this.captcha.pauseMs;
    this._publish({ lastStatus: "paused", pausedUntil, pauseReason: reason, lastAttemptAt: nowIso(this.nowFn()) });
    this._emit("warn", "captcha_paused", message, { reason, attempts: this.state.attempts, pausedUntil });
    const err2 = new CaptchaPausedError(message, { attempts: this.state.attempts, pausedUntil, reason });
    throw err2;
  }
  /**
   * Run bounded captcha handling. `refresh()` returns fresh parsed challenge data.
   * `submit({captchaId,captchaAnswer})` must return the permit or throw CAPTCHA_REQUIRED.
   * Answers stay in this call stack and are never logged, published, or persisted.
   */
  async solve(details, { strategy = this.strategy, refresh, submit } = {}) {
    if (!strategy || typeof strategy.solve !== "function") throw new FatrisError("CAPTCHA_STRATEGY_INVALID", "验证码策略无效");
    if (typeof refresh !== "function" || typeof submit !== "function") throw new FatrisError("CAPTCHA_FLOW_INVALID", "验证码流程缺少 refresh/submit");
    let challenge = parseCaptchaDetails(details);
    const startedAt = this.nowFn();
    if (this.state.pausedUntil && Number(this.state.pausedUntil) > startedAt) {
      throw new CaptchaPausedError("实例仍在验证码暂停窗口内", { attempts: this.state.attempts, pausedUntil: Number(this.state.pausedUntil), reason: this.state.pauseReason || "paused" });
    }
    this._publish({ pausedUntil: null, pauseReason: null, lastStatus: "active", lastChallenge: sanitizeCaptchaForState(challenge) });
    this._emit("info", "captcha_presented", "收到官方验证码挑战，进入有界兜底流程", { attempt: 1, maxAttempts: this.captcha.maxAttempts, prompt: challenge.prompt, imageBytes: challenge.byteLength });
    for (let attempt = 1; attempt <= this.captcha.maxAttempts; attempt++) {
      this._publish({ attempts: attempt, lastStatus: "waiting", lastAttemptAt: nowIso(this.nowFn()), lastChallenge: sanitizeCaptchaForState(challenge) });
      let answer = null;
      try {
        const decision = await strategy.solve({ challenge, attempt, maxAttempts: this.captcha.maxAttempts, refresh });
        if (decision && typeof decision === "object" && decision.action === "refresh") {
          try {
            challenge = await refresh();
            this._publish({ lastStatus: "refreshed", lastChallenge: sanitizeCaptchaForState(challenge) });
            this._emit("info", "captcha_refreshed", "验证码已换图", { attempt, imageBytes: challenge.byteLength });
          } catch (err2) {
            this._emit("warn", "captcha_refresh_failed", "验证码换图失败", { attempt, error: err2.code || err2.message });
            this._publish({ lastStatus: "refresh_failed" });
          }
          if (attempt < this.captcha.maxAttempts) await this._waitBackoff(attempt);
          continue;
        }
        if (decision && typeof decision === "object" && decision.action === "cancel") {
          this._pause("user_cancelled", "用户取消了验证码输入，实例已暂停");
        }
        answer = typeof decision === "string" ? { captchaAnswer: decision } : decision;
        if (!answer || typeof answer.captchaAnswer !== "string" || answer.captchaAnswer.trim() === "") {
          throw new FatrisError("CAPTCHA_ANSWER_INVALID", "验证码答案为空白");
        }
        if (answer.captchaId != null && String(answer.captchaId) !== challenge.captchaId) {
          throw new FatrisError("CAPTCHA_ID_MISMATCH", "验证码 captchaId 不匹配，拒绝提交");
        }
        const captchaAnswer = answer.captchaAnswer.trim();
        if (captchaAnswer.length > 200) throw new FatrisError("CAPTCHA_ANSWER_INVALID", "验证码答案过长");
        const result = await submit({ captchaId: challenge.captchaId, captchaAnswer });
        this._publish({ lastStatus: "accepted", pausedUntil: null, pauseReason: null });
        this._emit("info", "captcha_accepted", "验证码校验通过，许可已签发", { attempt });
        return result;
      } catch (err2) {
        if (err2?.code === "SESSION_EXPIRED" || err2?.code === "CHALLENGE_EXPIRED") throw err2;
        if (err2?.code === "CAPTCHA_REQUIRED") {
          this._publish({ lastStatus: "rejected" });
          this._emit("warn", "captcha_rejected", "验证码未通过，准备有界重试", { attempt, maxAttempts: this.captcha.maxAttempts });
          if (attempt >= this.captcha.maxAttempts) break;
          let nextChallenge = null;
          try {
            if (err2.details) nextChallenge = parseCaptchaDetails(err2.details);
          } catch {
          }
          if (this.captcha.refreshBeforeRetry || !nextChallenge) {
            try {
              nextChallenge = await refresh();
              this._emit("info", "captcha_refreshed", "重试前已换图", { attempt: attempt + 1 });
            } catch (refreshErr) {
              this._emit("warn", "captcha_refresh_failed", "重试前换图失败", { attempt: attempt + 1, error: refreshErr.code || refreshErr.message });
            }
          }
          if (nextChallenge) challenge = nextChallenge;
          this._publish({ lastChallenge: sanitizeCaptchaForState(challenge) });
          await this._waitBackoff(attempt);
          continue;
        }
        if (err2?.code === "MANUAL_UNAVAILABLE") {
          this._pause("manual_unavailable", "当前无人工输入通道，实例已暂停而非卡死");
        }
        if (err2?.code === "CAPTCHA_STRATEGY_DISABLED") {
          this._pause("disabled", "验证码兜底已禁用，实例已暂停而非无限重试");
        }
        if (err2?.code === "USER_REJECTED" || err2?.code === "USER_CANCELLED") {
          this._pause("user_cancelled", "用户取消，实例已暂停");
        }
        this._publish({ lastStatus: "attempt_failed" });
        this._emit("warn", "captcha_attempt_failed", "验证码处理尝试失败", { attempt, maxAttempts: this.captcha.maxAttempts, errorCode: err2?.code || "ERROR", error: String(err2?.message || "").slice(0, 180) });
        if (attempt >= this.captcha.maxAttempts) break;
        try {
          challenge = await refresh();
          this._publish({ lastChallenge: sanitizeCaptchaForState(challenge) });
        } catch (refreshErr) {
          this._emit("warn", "captcha_refresh_failed", "失败后换图未成功", { attempt: attempt + 1, error: refreshErr.code || refreshErr.message });
        }
        await this._waitBackoff(attempt);
      }
    }
    this._pause("max_attempts", `验证码在 ${this.captcha.maxAttempts} 次尝试后仍未通过，实例已暂停`);
  }
  async _waitBackoff(attempt) {
    const ms = this._backoffMs(attempt);
    this._emit("info", "captcha_backoff", "验证码重试退避", { attempt, backoffMs: ms });
    await this.sleepFn(ms);
  }
};

// src/v9/captcha/strategies.mjs
var import_promises = __toESM(require("node:readline/promises"), 1);
init_errors();

// src/v9/captcha/auto-solver.mjs
var import_node_fs3 = __toESM(require("node:fs"), 1);
var import_node_path2 = __toESM(require("node:path"), 1);
var import_node_crypto2 = __toESM(require("node:crypto"), 1);
var import_node_child_process = require("node:child_process");
init_errors();
var SOLVER_DIR_NAME = "captcha-solver";
var PYPI_MIRRORS = ["https://pypi.tuna.tsinghua.edu.cn/simple", "https://mirrors.aliyun.com/pypi/simple/", "https://pypi.org/simple"];
var NPM_MIRRORS = ["https://registry.npmmirror.com", "https://mirrors.huaweicloud.com/repository/npm/", "https://mirrors.cloud.tencent.com/npm/"];
var SOLVER_PY = String.raw`#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# FTS captcha auto solver (ddddocr) - 由脚本自动生成/安装；只读取图片并输出一行答案
import sys, io

def to_png_bytes(im):
    buf = io.BytesIO()
    im.save(buf, format='PNG')
    return buf.getvalue()

def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: solver.py <image>\n')
        return 2
    if sys.argv[1] == '--selftest':
        import ddddocr  # noqa: F401
        sys.stdout.write('OK\n')
        return 0
    try:
        data = open(sys.argv[1], 'rb').read()
    except Exception as e:
        sys.stderr.write('read image failed: %s\n' % e)
        return 2
    try:
        import ddddocr
    except Exception as e:
        sys.stderr.write('ddddocr not available: %s\n' % e)
        return 3
    ocr = ddddocr.DdddOcr(show_ad=False)
    cands = []
    def classify(buf):
        try:
            s = (ocr.classification(buf) or '').strip()
            s = ''.join(ch for ch in s if ch.isalnum())
            if s:
                cands.append(s)
        except Exception:
            pass
    classify(data)
    # 用 Pillow 做几种轻量预处理再识别，多数投票提升复杂图片的准确率(缺少 Pillow 或失败时自动跳过)
    try:
        from PIL import Image, ImageOps
        im = Image.open(io.BytesIO(data))
        g = ImageOps.grayscale(im)
        w, h = g.size
        if max(w, h) < 400:
            g = g.resize((w * 2, h * 2))
        classify(to_png_bytes(g))
        th = g.point(lambda p: 255 if p > 140 else 0)
        classify(to_png_bytes(th))
        inv = ImageOps.invert(g)
        classify(to_png_bytes(inv))
    except Exception:
        pass
    if not cands:
        sys.stderr.write('empty answer\n')
        return 4
    best = max(cands, key=lambda x: (cands.count(x), -cands.index(x)))
    sys.stdout.write(best + '\n')
    return 0

if __name__ == '__main__':
    sys.exit(main())
`;
var SOLVER_CJS = String.raw`#!/usr/bin/env node
// FTS captcha auto solver (tesseract.js 兜底引擎) - 由脚本自动生成/安装；只读取图片并输出一行答案
'use strict';
const fs = require('fs');
const path = require('path');
function findLangDir() {
  // 优先使用 @tesseract.js-data/eng 本地训练数据(离线可用)；找不到则交给 tesseract.js 默认行为
  try {
    const pkg = require.resolve('@tesseract.js-data/eng/package.json', { paths: [__dirname] });
    const base = path.dirname(pkg);
    const stack = [base];
    while (stack.length) {
      const dir = stack.pop();
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (/^eng\.traineddata(\.gz)?$/.test(ent.name)) return { langPath: dir, file: ent.name };
      }
    }
  } catch (e) { }
  return null;
}
async function main() {
  if (process.argv[2] === '--selftest') {
    require('tesseract.js');
    process.stdout.write('OK\n');
    return 0;
  }
  const image = process.argv[2];
  if (!image) { process.stderr.write('usage: solver.cjs <image>\n'); return 2; }
  const { createWorker, createScheduler, createWorker: cw } = require('tesseract.js');
  const buf = fs.readFileSync(image);
  const found = findLangDir();
  const baseOpts = { cachePath: path.join(__dirname, '.tess-cache'), gzip: true };
  if (found) baseOpts.langPath = found.langPath;
  const variants = [];
  try {
    const { PNG } = (() => { try { return require('pngjs'); } catch (e) { return {}; } })();
    variants.push(buf);   // 原图
    if (PNG) {
      const png = PNG.sync ? PNG.sync.read(buf) : null;
      if (png) {
        // 放大 2x + 灰度 + 二值化 两个变体，多数投票提升准确率
        const W = png.width * 2, H = png.height * 2;
        const gray = new PNG({ width: W, height: H });
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const sx = Math.floor(x / 2), sy = Math.floor(y / 2);
          const i = (sy * png.width + sx) * 4;
          const g = Math.round(0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2]);
          const j = (y * W + x) * 4;
          gray.data[j] = gray.data[j + 1] = gray.data[j + 2] = g; gray.data[j + 3] = 255;
        }
        variants.push(PNG.sync.write(gray));
        const bin = new PNG({ width: W, height: H });
        for (let k = 0; k < W * H; k++) {
          const g = gray.data[k * 4];
          const v = g > 140 ? 255 : 0;
          bin.data[k * 4] = bin.data[k * 4 + 1] = bin.data[k * 4 + 2] = v; bin.data[k * 4 + 3] = 255;
        }
        variants.push(PNG.sync.write(bin));
      }
    }
  } catch (e) { /* 只用原图 */ }
  const cands = [];
  for (const v of variants) {
    try {
      const worker = await createWorker('eng', 1, Object.assign({}, baseOpts));
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
        tessedit_pageseg_mode: '7',
      });
      const { data } = await worker.recognize(v);
      await worker.terminate();
      const s = String((data && data.text) || '').replace(/[^A-Za-z0-9]/g, '');
      if (s) cands.push(s);
    } catch (e) { /* 尝试下一个变体 */ }
  }
  if (!cands.length) { process.stderr.write('empty answer\n'); return 4; }
  let best = cands[0], bestN = 0;
  for (const c of cands) { const n = cands.filter(x => x === c).length; if (n > bestN) { bestN = n; best = c; } }
  process.stdout.write(best + '\n');
  return 0;
}
main().then(code => process.exit(code || 0)).catch(err => { process.stderr.write(String((err && err.message) || err) + '\n'); process.exit(1); });
`;
function defaultRun(cmd, args, opts = {}) {
  const r = (0, import_node_child_process.spawnSync)(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs || 12e4,
    windowsHide: true,
    env: Object.assign({}, process.env, opts.env || {}),
    cwd: opts.cwd || void 0
  });
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), error: r.error ? String(r.error.message || r.error) : null };
}
function findPython(run, env) {
  const cands = process.platform === "win32" ? [["py", ["-3"]], ["python", []], ["python3", []]] : [["python3", []], ["python", []]];
  for (const [cmd, prefix] of cands) {
    try {
      const r = run(cmd, [...prefix, "-c", "import sys;print(sys.version_info[0])"], { timeoutMs: 15e3, env });
      if (r && r.status === 0 && String(r.stdout || "").trim().split(/\s+/).pop() === "3") return { cmd, prefix };
    } catch (e) {
    }
  }
  return null;
}
function tryInstallPython(logger) {
  if (process.platform === "win32") return false;
  const attempts = [];
  const run = (cmd, args) => {
    try {
      return (0, import_node_child_process.spawnSync)(cmd, args, { encoding: "utf8", timeout: 3e5, windowsHide: true });
    } catch (e) {
      return { status: -1 };
    }
  };
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const sudo = isRoot ? [] : ["sudo", "-n"];
  const has = (c) => {
    const r = (0, import_node_child_process.spawnSync)(process.platform === "win32" ? "where" : "which", [c], { encoding: "utf8" });
    return r.status === 0;
  };
  const termux = Boolean(process.env.PREFIX && String(process.env.PREFIX).includes("com.termux"));
  if (termux && has("pkg")) {
    attempts.push(["pkg", ["update", "-y"]], ["pkg", ["install", "-y", "python"]]);
  } else if (has("apt-get")) {
    attempts.push([...sudo, "apt-get", ["update"]], [...sudo, "apt-get", ["install", "-y", "python3", "python3-pip"]]);
  } else if (has("dnf")) {
    attempts.push([...sudo, "dnf", ["install", "-y", "python3", "python3-pip"]]);
  } else if (has("yum")) {
    attempts.push([...sudo, "yum", ["install", "-y", "python3", "python3-pip"]]);
  } else if (has("pacman")) {
    attempts.push([...sudo, "pacman", ["-Sy", "--noconfirm", "python", "python-pip"]]);
  } else if (has("apk")) {
    attempts.push([...sudo, "apk", ["add", "python3", "py3-pip"]]);
  }
  for (const [cmd, args] of attempts) {
    try {
      logger?.info?.("captcha_python_install", `未找到 Python，尝试自动安装: ${cmd} ${args.join(" ")}`);
      const r = run(cmd, args);
      if (r && r.status === 0 && findPython(defaultRun)) return true;
    } catch (e) {
    }
  }
  return Boolean(findPython(defaultRun));
}
function writeSolverFiles(solverDir) {
  ensureDir(solverDir);
  import_node_fs3.default.writeFileSync(import_node_path2.default.join(solverDir, "solver.py"), SOLVER_PY, { mode: 420 });
  import_node_fs3.default.writeFileSync(import_node_path2.default.join(solverDir, "solver.cjs"), SOLVER_CJS, { mode: 420 });
}
function ensureCaptchaSolver({
  solverDir,
  logger = null,
  run = defaultRun,
  env = process.env,
  platform = process.platform,
  npmMirrors = NPM_MIRRORS,
  pypiMirrors = PYPI_MIRRORS,
  allowInstall = true
} = {}) {
  if (!solverDir) throw new FatrisError("CAPTCHA_SOLVER_DIR_MISSING", "缺少验证码求解器目录");
  const dir = import_node_path2.default.resolve(solverDir);
  const pyDeps = import_node_path2.default.join(dir, "pydeps");
  const pyFile = import_node_path2.default.join(dir, "solver.py");
  const cjsFile = import_node_path2.default.join(dir, "solver.cjs");
  const marker = import_node_path2.default.join(dir, "installed.json");
  let meta = {};
  try {
    meta = JSON.parse(import_node_fs3.default.readFileSync(marker, "utf8")) || {};
  } catch (e) {
    meta = {};
  }
  const envWithDeps = { PYTHONPATH: pyDeps + (env.PYTHONPATH ? import_node_path2.default.delimiter + env.PYTHONPATH : ""), PYTHONIOENCODING: "utf-8" };
  if (import_node_fs3.default.existsSync(cjsFile)) {
    if (meta.kind === "tesseract" || import_node_fs3.default.existsSync(import_node_path2.default.join(dir, "node_modules", "tesseract.js")) || meta.kind === "custom") {
      return { kind: meta.kind === "tesseract" ? "tesseract" : "custom", command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
    }
  }
  const py = findPython(run, env);
  if (py && import_node_fs3.default.existsSync(pyFile)) {
    const chk = run(py.cmd, [...py.prefix, pyFile, "--selftest"], { timeoutMs: 3e4, env: envWithDeps });
    if (chk && chk.status === 0) {
      return { kind: "ddddocr", command: py.cmd, args: [...py.prefix, pyFile], env: envWithDeps, solverDir: dir };
    }
  }
  if (import_node_fs3.default.existsSync(cjsFile)) {
    return { kind: "custom", command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
  }
  if (!allowInstall) {
    throw new FatrisError("CAPTCHA_SOLVER_UNAVAILABLE", "验证码自动识别求解器尚未安装，且当前禁止自动安装(allowInstall=false)");
  }
  ensureDir(dir);
  writeSolverFiles(dir);
  let pyNow = py;
  if (!pyNow) {
    try {
      if (tryInstallPython(logger)) pyNow = findPython(run, env);
    } catch (e) {
      pyNow = null;
    }
  }
  if (pyNow) {
    for (const mirror of pypiMirrors) {
      logger?.info?.("captcha_solver_install", `正在自动安装验证码识别引擎 ddddocr（pip 镜像 ${mirror}），首次约需 1~3 分钟…`);
      const pipArgs = [...pyNow.prefix, "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--quiet", "--target", pyDeps, "ddddocr", "-i", mirror];
      let r = null;
      try {
        r = run(pyNow.cmd, pipArgs, { timeoutMs: 6e5, env });
      } catch (e) {
        r = null;
      }
      if (!r || r.status !== 0) {
        try {
          run(pyNow.cmd, [...pyNow.prefix, "-m", "ensurepip", "--upgrade"], { timeoutMs: 12e4, env });
          r = run(pyNow.cmd, pipArgs, { timeoutMs: 6e5, env });
        } catch (e) {
        }
      }
      const chk = run(pyNow.cmd, [...pyNow.prefix, pyFile, "--selftest"], { timeoutMs: 6e4, env: envWithDeps });
      if (chk && chk.status === 0) {
        try {
          import_node_fs3.default.writeFileSync(marker, JSON.stringify({ kind: "ddddocr", installedAt: (/* @__PURE__ */ new Date()).toISOString() }, null, 2));
        } catch (e) {
        }
        logger?.info?.("captcha_solver_ready", "验证码识别引擎 ddddocr 已安装并就绪");
        return { kind: "ddddocr", command: pyNow.cmd, args: [...pyNow.prefix, pyFile], env: envWithDeps, solverDir: dir };
      }
      logger?.warn?.("captcha_solver_install_failed", `ddddocr 安装失败(pip 镜像 ${mirror})，尝试下一个镜像/兜底引擎`);
    }
  } else {
    logger?.warn?.("captcha_solver_python_missing", "未找到可用的 Python 3，改用 Node 兜底识别引擎 tesseract.js");
  }
  if (platform !== "win32" || true) {
    const npmCmd = platform === "win32" ? "npm.cmd" : "npm";
    for (const reg of npmMirrors) {
      logger?.info?.("captcha_solver_install", `正在自动安装验证码兜底识别引擎 tesseract.js（npm 镜像 ${reg}）…`);
      try {
        const r = run(npmCmd, ["install", "--prefix", dir, "--registry", reg, "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error", "tesseract.js"], { timeoutMs: 6e5, cwd: dir });
        if (r && r.status === 0) {
          const chk = run(process.execPath, [cjsFile, "--selftest"], { timeoutMs: 6e4, cwd: dir });
          if (chk && chk.status === 0) {
            try {
              import_node_fs3.default.writeFileSync(marker, JSON.stringify({ kind: "tesseract", installedAt: (/* @__PURE__ */ new Date()).toISOString() }, null, 2));
            } catch (e) {
            }
            logger?.info?.("captcha_solver_ready", "验证码识别兜底引擎 tesseract.js 已安装并就绪");
            return { kind: "tesseract", command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
          }
        }
      } catch (e) {
      }
    }
  }
  throw new FatrisError("CAPTCHA_SOLVER_UNAVAILABLE", "验证码自动识别引擎安装失败(ddddocr 与 tesseract.js 均不可用)；已暂停该账号，稍后重试或检查网络");
}
function runSolverProcess(solver, imageFile, timeoutMs = 6e4) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = (0, import_node_child_process.spawn)(solver.command, [...solver.args || [], imageFile], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: Object.assign({}, process.env, solver.env || {}),
        cwd: solver.solverDir || void 0
      });
    } catch (err2) {
      reject(new FatrisError("CAPTCHA_SOLVER_FAILED", `无法启动验证码求解器：${err2.message}`, { cause: err2 }));
      return;
    }
    let stdout = "", stderr = "", settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (e) {
      }
      finish(reject, new FatrisError("CAPTCHA_SOLVER_TIMEOUT", `验证码求解器超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.length > 4096) stdout = stdout.slice(0, 4096);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
      if (stderr.length > 2048) stderr = stderr.slice(0, 2048);
    });
    child.on("error", (err2) => finish(reject, new FatrisError("CAPTCHA_SOLVER_FAILED", `验证码求解器启动失败：${err2.message}`, { cause: err2 })));
    child.on("close", (code) => {
      if (code === 0) finish(resolve, stdout);
      else finish(reject, new FatrisError("CAPTCHA_SOLVER_FAILED", `验证码求解器退出码 ${code}${stderr ? "：" + stderr.trim().slice(0, 160) : ""}`, { details: { exitCode: code } }));
    });
  });
}
function writeTempImage(challenge, solverDir) {
  const tmpDir = import_node_path2.default.join(solverDir, "tmp");
  ensureDir(tmpDir);
  const file = import_node_path2.default.join(tmpDir, `captcha-${import_node_crypto2.default.randomBytes(8).toString("hex")}.${extensionForMime(challenge.mimeType || "image/png")}`);
  import_node_fs3.default.writeFileSync(file, challenge.imageBytes, { mode: 384 });
  return file;
}
function normalizeSolverAnswer(raw) {
  const lines = String(raw || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const answer = (lines[lines.length - 1] || "").replace(/\s+/g, "");
  if (!answer) throw new FatrisError("CAPTCHA_SOLVER_EMPTY", "验证码识别器没有输出答案");
  if (answer.length > 100) throw new FatrisError("CAPTCHA_ANSWER_INVALID", "验证码识别输出过长");
  return answer;
}
function createAutoStrategy({ solverDir, logger = null, timeoutMs = 6e4, ensureFn = ensureCaptchaSolver, solveImpl = runSolverProcess, ...ensureOpts } = {}) {
  return {
    name: "auto",
    async solve({ challenge }) {
      let solver = null;
      try {
        solver = ensureFn({ solverDir, logger, ...ensureOpts });
      } catch (err2) {
        if (err2 && err2.code) throw err2;
        throw new FatrisError("CAPTCHA_SOLVER_UNAVAILABLE", `验证码求解器准备失败：${err2 && err2.message || err2}`, { cause: err2 });
      }
      const file = writeTempImage(challenge, solverDir || solver.solverDir);
      try {
        const out = await solveImpl(solver, file, timeoutMs);
        const answer = normalizeSolverAnswer(out);
        logger?.info?.("captcha_auto_solved", "验证码自动识别完成", { engine: solver.kind, answerLength: answer.length });
        return { captchaId: challenge.captchaId, captchaAnswer: answer };
      } finally {
        try {
          import_node_fs3.default.rmSync(file, { force: true });
        } catch (e) {
        }
      }
    }
  };
}

// src/v9/captcha/strategies.mjs
function createDisabledStrategy() {
  return { name: "disabled", async solve() {
    throw new FatrisError("CAPTCHA_STRATEGY_DISABLED", "验证码兜底已禁用");
  } };
}

// src/v9/wallet/adapters.mjs
var import_ethers2 = require("ethers");
init_errors();
var LocalWalletAdapter = class {
  constructor({ privateKey, wallet = null }) {
    this.kind = "local";
    this._wallet = wallet || new import_ethers2.Wallet(privateKey);
    this.address = this._wallet.address;
    this.metrics = { signatures: 0, totalSignMs: 0 };
  }
  async signMessage(message) {
    const started = Date.now();
    const signature = await this._wallet.signMessage(String(message));
    this.metrics.signatures++;
    this.metrics.totalSignMs += Date.now() - started;
    return signature;
  }
  getSigner() {
    return this._wallet;
  }
};

// src/v9/environment/profiles.mjs
init_errors();
var LOCALE_TIMEZONES = Object.freeze({
  "en-US": ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"],
  "en-GB": ["Europe/London"],
  "zh-CN": ["Asia/Shanghai"],
  "zh-TW": ["Asia/Taipei"],
  "ja-JP": ["Asia/Tokyo"],
  "ko-KR": ["Asia/Seoul"],
  "es-ES": ["Europe/Madrid"],
  "de-DE": ["Europe/Berlin", "Europe/Vienna"],
  "fr-FR": ["Europe/Paris", "Europe/Brussels"],
  "pt-BR": ["America/Sao_Paulo"],
  "tr-TR": ["Europe/Istanbul"],
  "vi-VN": ["Asia/Ho_Chi_Minh"],
  "id-ID": ["Asia/Jakarta"],
  "ru-RU": ["Europe/Moscow", "Asia/Almaty"]
});
var GPU_TIERS = Object.freeze({
  software: { vendor: "Google Inc. (Google)", renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)" },
  low: { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  mid: { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  high: { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)" }
});
var WINDOWS_SCREENS = [
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 657 }, deviceScaleFactor: 1 },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 738 }, deviceScaleFactor: 1.25 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1536, height: 730 }, deviceScaleFactor: 1.25 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 955 }, deviceScaleFactor: 1 },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 2560, height: 1315 }, deviceScaleFactor: 1 },
  { screen: { width: 1440, height: 900 }, viewport: { width: 1440, height: 780 }, deviceScaleFactor: 1 }
];
var LINUX_SCREENS = [
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 650 }, deviceScaleFactor: 1 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 950 }, deviceScaleFactor: 1 },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 2560, height: 1320 }, deviceScaleFactor: 1 },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 760 }, deviceScaleFactor: 1.25 }
];
var TERMUX_SCREEN = { screen: { width: 1280, height: 720 }, viewport: { width: 1280, height: 660 }, deviceScaleFactor: 1 };
var HARDWARE = {
  windows: [
    { tier: "low", hardwareConcurrency: 4, deviceMemory: 8, gpu: "low", cpuThrottle: 2 },
    { tier: "mid", hardwareConcurrency: 8, deviceMemory: 8, gpu: "mid", cpuThrottle: 1 },
    { tier: "mid", hardwareConcurrency: 12, deviceMemory: 16, gpu: "mid", cpuThrottle: 1 },
    { tier: "high", hardwareConcurrency: 16, deviceMemory: 16, gpu: "high", cpuThrottle: 1 }
  ],
  linux: [
    { tier: "low", hardwareConcurrency: 4, deviceMemory: 8, gpu: "low", cpuThrottle: 2 },
    { tier: "mid", hardwareConcurrency: 8, deviceMemory: 8, gpu: "mid", cpuThrottle: 1 },
    { tier: "high", hardwareConcurrency: 16, deviceMemory: 16, gpu: "high", cpuThrottle: 1 }
  ],
  termux: [
    { tier: "low", hardwareConcurrency: 8, deviceMemory: 8, gpu: "software", cpuThrottle: 2 },
    { tier: "mid", hardwareConcurrency: 8, deviceMemory: 8, gpu: "software", cpuThrottle: 1 }
  ]
};
function normalizePlatformName(value) {
  const s = String(value || "").toLowerCase();
  if (s.includes("termux") || s === "android") return "termux";
  if (s === "win32" || s.includes("windows")) return "windows";
  return "linux";
}
function buildUserAgent({ kind, platform, chromeMajor }) {
  const major = Number(chromeMajor) || 0;
  if (!(major >= 100 && major < 300)) throw new FatrisError("BROWSER_VERSION_UNKNOWN", `无法构造自洽 UA：浏览器主版本 ${chromeMajor}`);
  const base = `AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  if (kind === "windows") return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${base}`;
  if (kind === "termux") return `Mozilla/5.0 (X11; Linux aarch64) ${base}`;
  return `Mozilla/5.0 (X11; Linux x86_64) ${base}`;
}
function createEnvironmentProfile({ seed = "fatris", platform = "linux", chromeMajor = 157, index = 0, overrides = {}, headless = true } = {}) {
  const kind = normalizePlatformName(platform);
  const rng = mulberry32(`${seed}:${kind}:${index}`);
  const locale = pick(rng, Object.keys(LOCALE_TIMEZONES));
  const timezone = pick(rng, LOCALE_TIMEZONES[locale]);
  let screenSpec;
  let hardware;
  let platformToken;
  let platformLabel;
  let cpuThrottleDefault;
  if (kind === "windows") {
    screenSpec = pick(rng, WINDOWS_SCREENS);
    hardware = pick(rng, HARDWARE.windows);
    platformToken = "Win32";
    platformLabel = "Windows";
    cpuThrottleDefault = hardware.cpuThrottle;
  } else if (kind === "termux") {
    screenSpec = TERMUX_SCREEN;
    hardware = pick(rng, HARDWARE.termux);
    platformToken = "Linux aarch64";
    platformLabel = "Linux";
    cpuThrottleDefault = hardware.cpuThrottle;
  } else {
    screenSpec = pick(rng, LINUX_SCREENS);
    hardware = pick(rng, HARDWARE.linux);
    platformToken = "Linux x86_64";
    platformLabel = "Linux";
    cpuThrottleDefault = hardware.cpuThrottle;
  }
  const touch = kind === "windows" && hardware.tier !== "low" ? rng() < 0.4 : false;
  const maxTouchPoints = touch ? 10 : 0;
  const gpu = GPU_TIERS[hardware.gpu];
  const base = {
    id: `${kind}-${hardware.tier}-${locale}-${index}`,
    kind,
    platform: platformToken,
    platformLabel,
    architecture: kind === "termux" ? "arm" : "x86",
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
    canvasSeed: Math.floor(rng() * 2147483647),
    headless: Boolean(headless),
    source: "deterministic-coherent-profile"
  };
  const merged = { ...base, ...overrides || {} };
  if (overrides?.viewport) merged.viewport = { ...overrides.viewport };
  if (overrides?.screen) merged.screen = { ...overrides.screen };
  merged.id = overrides?.id || base.id;
  merged.chromeMajor = Number(chromeMajor);
  merged.userAgent = overrides?.userAgent || buildUserAgent({ kind, platform: merged.platform || platformToken, chromeMajor });
  const checked = validateEnvironmentProfile(merged, { chromeMajor });
  if (!checked.ok) throw new FatrisError("ENVIRONMENT_INVALID", `环境画像自洽校验失败：${checked.errors.join("; ")}`);
  return merged;
}
function validateEnvironmentProfile(env, { chromeMajor = env?.chromeMajor } = {}) {
  const errors = [];
  if (!env || typeof env !== "object") return { ok: false, errors: ["profile must be object"] };
  const kind = normalizePlatformName(env.kind);
  if (!["windows", "linux", "termux"].includes(kind)) errors.push("kind must be windows/linux/termux");
  if (env.kind !== kind) errors.push("kind must be normalized");
  const major = Number(chromeMajor);
  if (!(major >= 100 && major < 300)) errors.push("chromeMajor unavailable");
  if (typeof env.userAgent !== "string" || !env.userAgent.includes(`Chrome/${major}.`)) errors.push("UA Chrome major must match actual browser");
  if (env.chromeMajor !== major) errors.push("chromeMajor mismatch");
  if (kind === "windows" && (!env.userAgent.includes("Windows NT 10.0; Win64; x64") || env.platform !== "Win32")) errors.push("Windows UA/platform mismatch");
  if (kind === "linux" && (!env.userAgent.includes("X11; Linux x86_64") || env.platform !== "Linux x86_64")) errors.push("Linux UA/platform mismatch");
  if (kind === "termux" && (!env.userAgent.includes("X11; Linux aarch64") || env.platform !== "Linux aarch64")) errors.push("Termux UA/platform mismatch");
  if (!Object.hasOwn(LOCALE_TIMEZONES, env.locale)) errors.push("locale not in supported pool");
  else if (!LOCALE_TIMEZONES[env.locale].includes(env.timezone)) errors.push("timezone not coherent with locale");
  try {
    new Intl.DateTimeFormat("en", { timeZone: env.timezone });
  } catch {
    errors.push("timezone is not a valid IANA zone");
  }
  for (const key of ["viewport", "screen"]) {
    const d = env[key];
    if (!d || !Number.isInteger(d.width) || !Number.isInteger(d.height) || d.width < 800 || d.height < 500 || d.width > 1e4 || d.height > 1e4) {
      errors.push(`${key} dimensions invalid`);
    }
  }
  if (env.viewport && env.screen) {
    if (env.viewport.width > env.screen.width) errors.push("viewport wider than screen");
    if (env.viewport.height > env.screen.height) errors.push("viewport taller than screen");
  }
  if (![1, 1.25, 1.5, 2].includes(env.deviceScaleFactor)) errors.push("deviceScaleFactor not in coherent set");
  if (typeof env.hasTouch !== "boolean") errors.push("hasTouch must be boolean");
  if (env.hasTouch !== Number(env.maxTouchPoints) > 0) errors.push("hasTouch/maxTouchPoints mismatch");
  if (!(Number.isInteger(env.maxTouchPoints) && env.maxTouchPoints >= 0 && env.maxTouchPoints <= 10)) errors.push("maxTouchPoints invalid");
  if (![2, 4, 8, 12, 16, 32].includes(env.hardwareConcurrency)) errors.push("hardwareConcurrency invalid");
  if (![2, 4, 8, 16].includes(env.deviceMemory)) errors.push("deviceMemory invalid");
  if (env.mobile !== false) errors.push("mobile must be false for supported desktop/Termux builds");
  if (env.gpuTier && !Object.hasOwn(GPU_TIERS, env.gpuTier)) errors.push("gpuTier invalid");
  if (env.gpuTier && GPU_TIERS[env.gpuTier]) {
    if (env.webglVendor !== GPU_TIERS[env.gpuTier].vendor || env.webglRenderer !== GPU_TIERS[env.gpuTier].renderer) errors.push("WebGL strings inconsistent with gpuTier");
  }
  if (!(env.cpuThrottle >= 1 && env.cpuThrottle <= 4)) errors.push("cpuThrottle must be 1-4");
  if ((env.hardwareTier === "low" || env.hardwareTier === "termux") && env.cpuThrottle <= 1) errors.push("low tier must not claim full-speed CPU");
  if (kind === "termux" && env.gpuTier !== "software") errors.push("Termux headless GPU must be declared software");
  if (env.headless !== true && kind === "termux") errors.push("Termux must be headless");
  return { ok: errors.length === 0, errors };
}
function buildEnvironmentInitScript(env) {
  const e = JSON.stringify({
    deviceMemory: env.deviceMemory,
    hardwareConcurrency: env.hardwareConcurrency,
    webglVendor: env.webglVendor,
    webglRenderer: env.webglRenderer,
    maxTouchPoints: env.maxTouchPoints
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

// src/v9/browser/launcher.mjs
var import_node_fs5 = __toESM(require("node:fs"), 1);
var import_node_os = __toESM(require("node:os"), 1);
var import_node_path4 = __toESM(require("node:path"), 1);
var import_node_child_process2 = require("node:child_process");

// src/v9/browser/cdp.mjs
var import_ws = __toESM(require("ws"), 1);
var import_node_events = require("node:events");
init_errors();
var CDPConnection = class extends import_node_events.EventEmitter {
  constructor(wsUrl, { connectTimeoutMs = 15e3 } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = /* @__PURE__ */ new Map();
    this.closed = false;
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new import_ws.default(this.wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {
        }
        reject(new FatrisError("CDP_CONNECT_TIMEOUT", `CDP 连接超时（${this.connectTimeoutMs}ms）`));
      }, this.connectTimeoutMs);
      ws.once("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (err2) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new FatrisError("CDP_CONNECT_FAILED", `CDP 连接失败：${err2.message}`, { cause: err2 }));
      });
      ws.on("message", (data) => this._onMessage(data));
      ws.on("close", () => this._onClose());
      ws.on("error", () => {
      });
    });
    return this;
  }
  _onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    } catch {
      return;
    }
    if (msg.id !== void 0 && this.pending.has(msg.id)) {
      const { resolve, reject, timer, method } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) {
        const err2 = new FatrisError("CDP_ERROR", `${method}: ${msg.error.message || "CDP error"}`, { details: { cdpCode: msg.error.code, cdpData: msg.error.data } });
        reject(err2);
      } else resolve(msg.result || {});
      return;
    }
    if (msg.method) {
      const key = `${msg.sessionId || "browser"}:${msg.method}`;
      this.emit(key, msg.params || {});
      this.emit("event", { method: msg.method, params: msg.params || {}, sessionId: msg.sessionId || null });
    }
  }
  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer, method } of this.pending.values()) {
      clearTimeout(timer);
      reject(new FatrisError("CDP_CLOSED", `CDP 连接关闭，未完成：${method}`));
    }
    this.pending.clear();
    this.emit("disconnected");
  }
  send(method, params = {}, sessionId = void 0, { timeoutMs = 15e3 } = {}) {
    if (!this.ws || this.closed) return Promise.reject(new FatrisError("CDP_CLOSED", "CDP 连接已关闭"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new FatrisError("CDP_TIMEOUT", `CDP 方法超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err2) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new FatrisError("CDP_SEND_FAILED", `CDP 发送失败：${err2.message}`, { cause: err2 }));
      }
    });
  }
  onSession(sessionId, method, handler) {
    const key = `${sessionId}:${method}`;
    this.on(key, handler);
    return () => this.off(key, handler);
  }
  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
    }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new FatrisError("CDP_CLOSED", "CDP 连接关闭"));
    }
    this.pending.clear();
  }
};

// src/v9/browser/page.mjs
init_errors();
init_headers();
var PageAdapter = class {
  constructor({ cdp, sessionId, targetId, config, logger = null, proxyCredentials = null, baseUrl = null, defaultTimeoutMs = 15e3 } = {}) {
    if (!cdp || !sessionId) throw new FatrisError("PAGE_ADAPTER_INVALID", "PageAdapter 需要 CDP session");
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.config = config;
    this.logger = logger;
    this.proxyCredentials = proxyCredentials;
    this.baseUrl = baseUrl || config?.network?.permitBaseUrl || "";
    this.timeoutMs = defaultTimeoutMs;
    this.extensionId = null;
    this.pageUrl = null;
    this.initialized = false;
    this._offs = [];
    this._dialogHandled = false;
  }
  async init() {
    if (this.initialized) return this;
    await this.cdp.send("Page.enable", {}, this.sessionId);
    await this.cdp.send("Runtime.enable", {}, this.sessionId);
    this.initialized = true;
    if (this.proxyCredentials) await this._installProxyAuth();
    return this;
  }
  async _installProxyAuth() {
    const creds = this.proxyCredentials;
    this.cdp.onSession(this.sessionId, "Fetch.requestPaused", (params) => {
      this.cdp.send("Fetch.continueRequest", { requestId: params.requestId }, this.sessionId).catch(() => {
      });
    });
    this.cdp.onSession(this.sessionId, "Fetch.authRequired", (params) => {
      const isProxy = params.authChallenge?.source === "Proxy";
      if (isProxy && creds.username != null) {
        this.cdp.send("Fetch.continueWithAuth", {
          requestId: params.requestId,
          authChallengeResponse: { response: "ProvideCredentials", username: creds.username, password: creds.password ?? "" }
        }, this.sessionId).catch(() => {
        });
      } else {
        this.cdp.send("Fetch.continueWithAuth", { requestId: params.requestId, authChallengeResponse: { response: "CancelAuth" } }, this.sessionId).catch(() => {
        });
      }
    });
    await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }], handleAuthRequests: true }, this.sessionId);
  }
  async evaluate(expression, { awaitPromise = false, returnByValue = true, timeoutMs = this.timeoutMs, userGesture = false } = {}) {
    let result;
    try {
      result = await this.cdp.send("Runtime.evaluate", {
        expression: String(expression),
        awaitPromise,
        returnByValue,
        userGesture,
        allowUnsafeEvalBlockedByCSP: false
      }, this.sessionId, { timeoutMs });
    } catch (err2) {
      throw err2;
    }
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "page script exception";
      const details = { description: String(desc).slice(0, 500) };
      if (result.exceptionDetails.exception?.className) details.className = result.exceptionDetails.exception.className;
      throw new FatrisError("PAGE_SCRIPT_ERROR", `页面脚本执行失败：${details.className || "Error"}`, { details });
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
      const bits2 = String(fullVersion || `${env.chromeMajor}.0.0.0`).split(".");
      const major = String(bits2[0]);
      const platformVersion = env.kind === "windows" ? "10.0.0" : env.kind === "termux" ? "6.1.0" : "6.8.0";
      const metadata = {
        brands: [
          { brand: "Chromium", version: major },
          { brand: "Google Chrome", version: major },
          { brand: "Not_A Brand", version: "24" }
        ],
        fullVersionList: [
          { brand: "Chromium", version: fullVersion || `${major}.0.0.0` },
          { brand: "Google Chrome", version: fullVersion || `${major}.0.0.0` },
          { brand: "Not_A Brand", version: "24.0.0.0" }
        ],
        fullVersion: fullVersion || `${major}.0.0.0`,
        platform: env.platformLabel,
        platformVersion,
        architecture: env.architecture,
        model: "",
        mobile: false,
        bitness: "64",
        wow64: false
      };
      const steps = [
        ["Emulation.setUserAgentOverride", { userAgent: env.userAgent, acceptLanguage: env.locale, platform: env.platform, userAgentMetadata: metadata }],
        ["Emulation.setLocaleOverride", { locale: env.locale }],
        ["Emulation.setTimezoneOverride", { timezoneId: env.timezone }],
        ["Emulation.setDeviceMetricsOverride", {
          width: env.viewport.width,
          height: env.viewport.height,
          deviceScaleFactor: env.deviceScaleFactor,
          mobile: false,
          screenWidth: env.screen.width,
          screenHeight: env.screen.height,
          positionX: 0,
          positionY: 0,
          dontSetVisibleSize: false
        }],
        ["Emulation.setTouchEmulationEnabled", { enabled: Boolean(env.hasTouch), ...env.hasTouch ? { maxTouchPoints: env.maxTouchPoints } : {} }],
        ["Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: env.hardwareConcurrency }],
        ["Emulation.setCPUThrottlingRate", { rate: env.cpuThrottle }]
      ];
      for (const [method, params] of steps) {
        let lastErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await this.cdp.send(method, params, this.sessionId, { timeoutMs: 3e4 });
            lastErr = null;
            break;
          } catch (err2) {
            lastErr = err2;
            if (err2.code !== "CDP_TIMEOUT") throw err2;
            await sleep(250);
          }
        }
        if (lastErr) throw lastErr;
      }
      const script = buildEnvironmentInitScript(env);
      await this.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: script }, this.sessionId);
      this.environmentApplied = true;
    } catch (err2) {
      this.environmentApplied = false;
      throw new FatrisError("ENV_APPLY_FAILED", `无法应用环境画像：${err2.message}`, { cause: err2 });
    }
  }
  async navigate(url, { timeoutMs = this.timeoutMs } = {}) {
    const res = await this.cdp.send("Page.navigate", { url: String(url) }, this.sessionId, { timeoutMs });
    if (res.errorText) throw new FatrisError("NAVIGATION_FAILED", `页面导航失败：${res.errorText}`);
    this.pageUrl = String(url);
    return res;
  }
  async currentOrigin() {
    return this.evaluate("location.origin");
  }
  async getUrl() {
    return this.evaluate("location.href");
  }
  /** Wait only for the new document's origin to commit (not for load/networkidle). */
  async waitForOrigin(expectedOrigin, { timeoutMs = this.timeoutMs, pollMs = 40 } = {}) {
    const started = Date.now();
    let last = null;
    while (Date.now() - started <= timeoutMs) {
      try {
        last = await this.currentOrigin();
      } catch {
        last = null;
      }
      if (last === expectedOrigin) return true;
      await sleep(pollMs);
    }
    throw new FatrisError("NAVIGATION_ORIGIN_TIMEOUT", `页面未在 ${timeoutMs}ms 内进入目标源`, { details: { expectedOrigin, lastOrigin: last } });
  }
  async waitForSelector(selector, { state = "visible", timeoutMs = null, pollMs = 40 } = {}) {
    const limit = timeoutMs ?? this.config?.browser?.selectorTimeoutMs ?? 5e3;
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
        last = await this.evaluate(expr, { timeoutMs: Math.max(1e3, Math.min(3e3, limit)) });
      } catch (err2) {
        last = { found: false, visible: false, enabled: false, error: err2.code || "EVAL_FAILED" };
      }
      const ok = state === "attached" ? last?.found : state === "visible" ? Boolean(last?.found && last?.visible) : Boolean(last?.found && last?.visible && last?.enabled);
      if (ok) return last;
      await sleep(pollMs);
    }
    const reason = state === "attached" ? "元素未出现在 DOM" : state === "visible" ? "元素未变为可见" : "元素未变为可见且可点击";
    throw new FatrisError("SELECTOR_TIMEOUT", `${reason}：${String(selector).slice(0, 160)}（${limit}ms）`, { details: { selector: String(selector).slice(0, 160), state, timeoutMs: limit, lastState: last } });
  }
  async isVisible(selector) {
    try {
      const res = await this.waitForSelector(selector, { state: "visible", timeoutMs: 50 });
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
    if (!res?.ok || !(res.width > 0) || !(res.height > 0)) throw new FatrisError("ELEMENT_NOT_CLICKABLE", `元素没有可点击区域：${selector}`);
    if (res.x < 0 || res.y < 0 || res.x > res.vw || res.y > res.vh) throw new FatrisError("ELEMENT_NOT_CLICKABLE", `元素中心不在视口内：${selector}`);
    return res;
  }
  /** Real CDP pointer click after element-level readiness; no navigation/load wait. */
  async click(selector, { timeoutMs = null } = {}) {
    await this.waitForSelector(selector, { state: "interactive", timeoutMs });
    const rect = await this._elementRect(selector);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y }, this.sessionId);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 }, this.sessionId);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 }, this.sessionId);
    return { selector, x: rect.x, y: rect.y };
  }
  async fill(selector, value, { timeoutMs = null } = {}) {
    await this.waitForSelector(selector, { state: "interactive", timeoutMs });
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
    const info = await this.waitForSelector(selector, { state: "attached", timeoutMs });
    return info?.text || "";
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
  async postPermitApi({ path: path7, body = {}, token = null, preferExtension = true } = {}) {
    if (!isAllowedPermitPath(path7)) throw new FatrisError("PERMIT_PATH_NOT_ALLOWED", `不允许的许可接口路径：${path7}`);
    const fullUrl = joinPermitUrl(this.baseUrl, path7);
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
            { awaitPromise: true, timeoutMs: this.timeoutMs + 1e4 }
          );
        } catch (err2) {
          throw new FatrisError("EXT_BRIDGE_FAILED", `扩展页面桥接失败：${err2.message}`, { cause: err2 });
        }
        if (!bridgeResult || typeof bridgeResult.status !== "number") {
          throw new FatrisError("EXT_BRIDGE_FAILED", "扩展页面桥接返回了无效响应");
        }
        let parsedBody = bridgeResult.body;
        if (typeof parsedBody === "string") {
          try {
            parsedBody = JSON.parse(parsedBody);
          } catch {
          }
        }
        return { status: bridgeResult.status, body: parsedBody, via: "extension-page-fetch" };
      }
    }
    const script = `(async () => {
      const headers = { 'content-type': 'application/json' };
      ${token ? `headers.authorization = 'Bearer ' + ${JSON.stringify(String(token))};` : ""}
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
    const res = await this.evaluate(script, { awaitPromise: true, timeoutMs: this.timeoutMs + 1e4 });
    if (res?.error) throw new FatrisError(res.error.code || "PAGE_FETCH_FAILED", `页面上下文请求失败：${String(res.error.message || "").slice(0, 200)}`);
    if (!res || typeof res.status !== "number") throw new FatrisError("PAGE_FETCH_FAILED", "页面上下文请求返回无效响应");
    return { status: res.status, body: res.body, via: "page-fetch" };
  }
  async close() {
    for (const off of this._offs.splice(0)) {
      try {
        off();
      } catch {
      }
    }
  }
};

// src/v9/browser/launcher.mjs
init_errors();

// src/v9/redact.mjs
function redactString(input, { publicHex = false } = {}) {
  let s = String(input ?? "");
  s = s.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+/g, (m) => `<redacted:image-data-url:${m.length}chars>`);
  s = s.replace(/\b((?:https?|socks5h?|wss?):\/\/)([^\s/@:]+):([^\s/@]+)@/gi, "$1<redacted>@");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted>");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "<redacted:github-token>");
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, "<redacted:github-token>");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<redacted:jwt>");
  s = s.replace(/\b0x[0-9a-fA-F]{128,132}\b/g, "<redacted:signature-like>");
  if (!publicHex) {
    s = s.replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, "<redacted:hex64>");
  }
  s = s.replace(/\b[A-Za-z0-9+/]{100,}={0,2}\b/g, (m) => /^[A-Za-z0-9+/]+={0,2}$/.test(m) && !m.startsWith("http") ? `<redacted:long-token:${m.length}chars>` : m);
  return s;
}

// src/v9/extension/identity.mjs
var import_node_fs4 = __toESM(require("node:fs"), 1);
var import_node_path3 = __toESM(require("node:path"), 1);
var import_node_crypto3 = __toESM(require("node:crypto"), 1);
var EXTENSION_ID_ALPHABET = "abcdefghijklmnop";
function extensionIdFromPublicKeyDer(publicKeyDer) {
  const hash = import_node_crypto3.default.createHash("sha256").update(publicKeyDer).digest();
  let id = "";
  for (let i = 0; i < 16; i++) {
    id += EXTENSION_ID_ALPHABET[hash[i] >> 4 & 15] + EXTENSION_ID_ALPHABET[hash[i] & 15];
  }
  return id;
}
function extensionIdFromManifestKey(base64Key) {
  if (!base64Key) return null;
  return extensionIdFromPublicKeyDer(Buffer.from(String(base64Key), "base64"));
}
function readExtensionManifest(extensionDir) {
  const file = import_node_path3.default.join(extensionDir, "manifest.json");
  return { file, manifest: JSON.parse(import_node_fs4.default.readFileSync(file, "utf8")) };
}
function extensionIdFromDir(extensionDir) {
  try {
    const { manifest } = readExtensionManifest(extensionDir);
    return extensionIdFromManifestKey(manifest.key);
  } catch {
    return null;
  }
}
function isExtensionId(value) {
  return typeof value === "string" && /^[a-p]{32}$/.test(value);
}

// src/v9/network/proxy.mjs
init_errors();
var PROXY_DEFAULT_PORTS = { http: 80, https: 443, socks4: 1080, socks4a: 1080, socks5: 1080, socks5h: 1080 };
function parseProxyUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new FatrisError("PROXY_URL_INVALID", "代理 URL 无效");
  }
  const protocol = u.protocol.replace(":", "").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROXY_DEFAULT_PORTS, protocol)) throw new FatrisError("PROXY_URL_INVALID", `代理协议不受支持: ${protocol}（支持 http/https/socks4/socks4a/socks5/socks5h）`);
  if (!u.hostname) throw new FatrisError("PROXY_URL_INVALID", "代理 URL 缺少主机");
  const port = u.port ? Number(u.port) : PROXY_DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new FatrisError("PROXY_URL_INVALID", "代理端口无效");
  const username = u.username ? decodeURIComponent(u.username) : null;
  const password = u.password ? decodeURIComponent(u.password) : null;
  return {
    raw: String(raw),
    protocol,
    host: u.hostname,
    port,
    username,
    password,
    hasCredentials: Boolean(username !== null || password !== null),
    server: `${protocol.startsWith("socks") ? "socks5" : "http"}://${u.hostname}:${port}`,
    label: `${protocol}://${u.hostname}:${port}`
  };
}

// src/v9/browser/launcher.mjs
function readDevToolsActivePort(file) {
  try {
    const raw = import_node_fs5.default.readFileSync(file, "utf8").trim().split(/\r?\n/);
    if (raw.length >= 2 && /^\d+$/.test(raw[0])) return { port: Number(raw[0]), browserPath: raw[1] };
  } catch {
  }
  return null;
}
function collectStderr(child) {
  const lines = [];
  let buffer = "";
  const onData = (chunk) => {
    buffer += chunk.toString("utf8");
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || "";
    for (const p of parts) {
      if (p.trim()) lines.push(p.trim());
      if (lines.length > 30) lines.shift();
    }
  };
  child.stderr?.on("data", onData);
  return () => lines.slice(-12).map((l) => redactString(l).slice(0, 240));
}
function resolveExtensionLaunch({ config, platform, extensionDir = null, logger = null } = {}) {
  const mode = config.browser.extensionMode;
  const out = {
    mode,
    requested: false,
    dir: null,
    expectedId: null,
    loaded: false,
    id: null,
    degraded: false,
    degradedReason: null
  };
  if (mode === "off") {
    out.degradedReason = "extension-disabled-by-config";
    return out;
  }
  if (platform.isTermux) {
    out.degraded = true;
    out.degradedReason = "termux-forced-off";
    logger?.info?.("extension_termux_disabled", "Termux 自动禁用扩展，使用无头 CDP-only 路径");
    return out;
  }
  const dir = extensionDir || defaultExtensionDir();
  if (!dir || !import_node_fs5.default.existsSync(import_node_path4.default.join(dir, "manifest.json"))) {
    out.degraded = mode === "auto";
    out.degradedReason = "extension-files-not-found";
    if (mode === "on") throw new FatrisError("EXTENSION_FILES_MISSING", "显式要求加载扩展，但找不到 extension/manifest.json");
    logger?.warn?.("extension_files_missing", "未找到扩展文件，自动降级 CDP-only");
    return out;
  }
  out.requested = true;
  out.dir = dir;
  try {
    out.expectedId = extensionIdFromDir(dir);
  } catch (err2) {
    if (mode === "on") throw new FatrisError("EXTENSION_MANIFEST_INVALID", `扩展 manifest 无效：${err2.message}`);
    out.requested = false;
    out.degraded = true;
    out.degradedReason = "extension-manifest-invalid";
    logger?.warn?.("extension_manifest_invalid", "扩展 manifest 无效，自动降级 CDP-only");
  }
  return out;
}
var BrowserHandle = class {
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
    this.pages = /* @__PURE__ */ new Set();
    this.closed = false;
    this._stderrTail = () => [];
    this.exited = false;
    this.exitInfo = null;
    child.once("exit", (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
    });
  }
  async createContext({ timeoutMs = null } = {}) {
    if (this.closed) throw new FatrisError("BROWSER_CLOSED", "浏览器已关闭");
    const res = await this.cdp.send("Target.createBrowserContext", {}, void 0, { timeoutMs: timeoutMs || 1e4 });
    return res.browserContextId;
  }
  async newPage({ timeoutMs = null, contextId = null } = {}) {
    if (this.closed) throw new FatrisError("BROWSER_CLOSED", "浏览器已关闭");
    const target = { url: "about:blank" };
    if (contextId) target.browserContextId = contextId;
    const create = await this.cdp.send("Target.createTarget", target, void 0, { timeoutMs: timeoutMs || 1e4 });
    const attach = await this.cdp.send("Target.attachToTarget", { targetId: create.targetId, flatten: true }, void 0, { timeoutMs: timeoutMs || 1e4 });
    const page = new PageAdapter({
      cdp: this.cdp,
      sessionId: attach.sessionId,
      targetId: create.targetId,
      config: this.config,
      logger: this.logger,
      proxyCredentials: this.proxyCredentials,
      baseUrl: this.config.network.permitBaseUrl,
      defaultTimeoutMs: this.config.browser.pageTimeoutMs
    });
    await page.init();
    this.pages.add(page);
    return page;
  }
  async _listExtensionTargets() {
    try {
      const res = await this.cdp.send("Target.getTargets", {}, void 0, { timeoutMs: 5e3 });
      return (res.targetInfos || []).map((t) => {
        const m = String(t.url || "").match(/^chrome-extension:\/\/([a-p]{32})\//);
        return m ? { id: m[1], type: t.type, url: t.url } : null;
      }).filter(Boolean);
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
      try {
        state = await page.getExtensionState();
      } catch {
      }
    }
    const targetId = targets.find((t) => !this.extension.expectedId || t.id === this.extension.expectedId)?.id || targets[0]?.id || null;
    const pageId = isExtensionId(state?.extensionId) ? state.extensionId : null;
    const loaded = Boolean(state?.available && pageId || targetId);
    this.extension.loaded = loaded;
    this.extension.id = pageId || targetId || null;
    if (loaded) {
      this.extension.degraded = false;
      this.extension.degradedReason = null;
      if (this.extension.expectedId && this.extension.id && this.extension.id !== this.extension.expectedId) {
        this.logger?.warn?.("extension_id_mismatch", "已加载扩展 ID 与 manifest.key 推导值不一致", { expectedId: this.extension.expectedId, actualId: this.extension.id });
      }
      this.logger?.info?.("extension_loaded", "浏览器扩展已加载", { extensionId: this.extension.id });
    } else {
      this.extension.degraded = true;
      this.extension.degradedReason = "extension-not-loaded-by-browser";
      this.logger?.warn?.("extension_not_loaded", "浏览器未加载扩展，明确降级 CDP-only（仅真实页面上下文/Node 最小请求头）", { expectedId: this.extension.expectedId });
      if (this.extension.mode === "on") {
        throw new FatrisError("EXTENSION_LOAD_FAILED", "显式要求加载扩展，但浏览器未加载（可能需要 Chrome for Testing/Chromium 或受支持的策略机制）");
      }
    }
    return this.extension;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages) {
      try {
        await page.close();
      } catch {
      }
    }
    this.pages.clear();
    try {
      await withTimeout(this.cdp.send("Browser.close", {}, void 0, { timeoutMs: 3e3 }), 3e3, "Browser.close");
    } catch {
    }
    const deadline = Date.now() + 3e3;
    while (!this.exited && Date.now() < deadline) await sleep(50);
    if (!this.exited) {
      try {
        this.child.kill();
      } catch {
      }
      await sleep(300);
      if (!this.exited) {
        try {
          this.child.kill("SIGKILL");
        } catch {
        }
      }
    }
    try {
      this.cdp.close();
    } catch {
    }
    if (this.ephemeral) {
      try {
        import_node_fs5.default.rmSync(this.userDataDir, { recursive: true, force: true });
      } catch {
      }
    }
  }
};
async function launchBrowser({
  config,
  logger = null,
  platform = detectPlatform(),
  executablePath = null,
  extensionDir = null,
  dataDir = null,
  profileId = "default",
  proxy = null,
  headless = null,
  ephemeral = false,
  extraArgs = []
} = {}) {
  const extension = resolveExtensionLaunch({ config, platform, extensionDir, logger });
  const exe = (() => {
    try {
      const found = findChromeExecutable({ platform, env: process.env, explicitPath: executablePath || config.browser.executablePath || null, preferExtension: extension.requested });
      if (!found) throw new Error("未找到 Chrome/Chromium/Edge 可执行文件");
      return found;
    } catch (err2) {
      throw new FatrisError("BROWSER_NOT_FOUND", `${err2.message}；请设置 FATRIS_CHROME_PATH 或 browser.executablePath`, { cause: err2 });
    }
  })();
  const useHeadless = headless == null ? platform.isTermux ? true : Boolean(config.browser.headless) : Boolean(headless);
  let proxyInfo = null;
  if (proxy?.server) {
    proxyInfo = { ...proxy, ...proxy.username || proxy.password ? { hasCredentials: true } : {} };
  } else if (proxy?.raw) {
    const parsed = parseProxyUrl(proxy.raw);
    proxyInfo = { server: parsed.server, username: parsed.username, password: parsed.password, hasCredentials: parsed.hasCredentials, label: parsed.label };
  }
  let userDataDir;
  if (ephemeral) {
    userDataDir = import_node_fs5.default.mkdtempSync(import_node_path4.default.join(import_node_os.default.tmpdir(), "fatris-chrome-"));
  } else {
    const root = dataDir ? import_node_path4.default.resolve(dataDir, config.browser.userDataRoot) : import_node_path4.default.join(import_node_os.default.tmpdir(), "fatris-profiles");
    userDataDir = import_node_path4.default.join(root, String(profileId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40));
    ensureDir(userDataDir);
  }
  const args = [
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-hang-monitor",
    "--metrics-recording-only",
    "--mute-audio",
    "--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,CalculateNativeWinOcclusion"
  ];
  if (useHeadless) args.push("--headless=new");
  const hostLinux = process.platform === "linux" || process.platform === "android";
  const ciLinux = ["true", "1"].includes(String(process.env.CI || "")) && hostLinux;
  if (config.browser.noSandbox || platform.isTermux || process.env.FATRIS_NO_SANDBOX === "1" || ciLinux) args.push("--no-sandbox");
  if (ciLinux) args.push("--disable-gpu");
  if (hostLinux || platform.isLinux || platform.isTermux) args.push("--disable-dev-shm-usage");
  if (extension.requested) {
    args.push(`--disable-extensions-except=${extension.dir}`, `--load-extension=${extension.dir}`);
  } else if (extension.mode === "off") {
    args.push("--disable-extensions");
  }
  if (proxyInfo) args.push(`--proxy-server=${proxyInfo.server}`);
  args.push(...extraArgs);
  let child;
  let stderrTail;
  try {
    child = (0, import_node_child_process2.spawn)(exe, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: { ...process.env } });
  } catch (err2) {
    throw new FatrisError("BROWSER_LAUNCH_FAILED", `无法启动浏览器：${err2.message}`, { cause: err2 });
  }
  stderrTail = collectStderr(child);
  let exitedEarly = null;
  child.once("exit", (code, signal) => {
    exitedEarly = { code, signal };
  });
  const startedAt = Date.now();
  const timeoutMs = config.browser.launchTimeoutMs;
  const activeFile = import_node_path4.default.join(userDataDir, "DevToolsActivePort");
  let active = null;
  while (Date.now() - startedAt < timeoutMs) {
    if (exitedEarly) break;
    active = readDevToolsActivePort(activeFile);
    if (active) break;
    await sleep(100);
  }
  if (!active) {
    try {
      child.kill();
    } catch {
    }
    if (ephemeral) {
      try {
        import_node_fs5.default.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
      }
    }
    const detail = stderrTail().join(" | ") || (exitedEarly ? `exit ${exitedEarly.code}` : "DevToolsActivePort 未出现");
    throw new FatrisError("BROWSER_LAUNCH_FAILED", `浏览器启动失败（${timeoutMs}ms）：${detail.slice(0, 500)}`);
  }
  let versionInfo = null;
  let cdp = null;
  try {
    const deadline = Date.now() + 5e3;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${active.port}/json/version`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          versionInfo = await res.json();
          break;
        }
      } catch {
      }
      await sleep(80);
    }
    if (!versionInfo?.webSocketDebuggerUrl) throw new Error("无法读取 /json/version");
    cdp = await new CDPConnection(versionInfo.webSocketDebuggerUrl, { connectTimeoutMs: 1e4 }).connect();
    const version = await cdp.send("Browser.getVersion", {}, void 0, { timeoutMs: 5e3 });
    const product = String(version.product || "");
    const m = product.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
    const major = m ? Number(m[1]) : null;
    const fullVersion = m ? `${m[1]}.${m[2]}.${m[3]}.${m[4]}` : null;
    if (!major) throw new Error(`无法解析浏览器版本：${product}`);
    const handle = new BrowserHandle({
      config,
      logger,
      platform,
      cdp,
      child,
      port: active.port,
      wsUrl: versionInfo.webSocketDebuggerUrl,
      userDataDir,
      ephemeral,
      extension,
      version,
      fullVersion,
      major,
      proxy: proxyInfo ? { label: proxyInfo.label } : null,
      proxyCredentials: proxyInfo?.hasCredentials ? { username: proxyInfo.username, password: proxyInfo.password } : null
    });
    handle._stderrTail = stderrTail;
    logger?.info?.("browser_launched", "受控浏览器已启动", {
      browser: version.product,
      headless: useHeadless,
      platform: platform.name,
      extensionMode: extension.mode,
      extensionRequested: extension.requested,
      proxy: proxyInfo?.label || "direct",
      profile: `<profile:${import_node_path4.default.basename(userDataDir)}>`
    });
    return handle;
  } catch (err2) {
    try {
      cdp?.close();
    } catch {
    }
    try {
      child.kill();
    } catch {
    }
    if (ephemeral) {
      try {
        import_node_fs5.default.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
      }
    }
    if (err2 instanceof FatrisError) throw err2;
    throw new FatrisError("BROWSER_LAUNCH_FAILED", `浏览器 CDP 初始化失败：${err2.message}`, { cause: err2, details: { stderr: stderrTail() } });
  }
}

// src/v9/browser/installer.mjs
var import_node_fs6 = __toESM(require("node:fs"), 1);
var import_node_path5 = __toESM(require("node:path"), 1);
var import_node_https = __toESM(require("node:https"), 1);
var import_node_http = __toESM(require("node:http"), 1);
var import_node_child_process3 = require("node:child_process");

// node_modules/fflate/esm/index.mjs
var import_module = require("module");
var require2 = (0, import_module.createRequire)("/");
var Worker;
try {
  Worker = require2("worker_threads").Worker;
} catch (e) {
}
var u8 = Uint8Array;
var u16 = Uint16Array;
var i32 = Int32Array;
var fleb = new u8([
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  1,
  1,
  1,
  1,
  2,
  2,
  2,
  2,
  3,
  3,
  3,
  3,
  4,
  4,
  4,
  4,
  5,
  5,
  5,
  5,
  0,
  /* unused */
  0,
  0,
  /* impossible */
  0
]);
var fdeb = new u8([
  0,
  0,
  0,
  0,
  1,
  1,
  2,
  2,
  3,
  3,
  4,
  4,
  5,
  5,
  6,
  6,
  7,
  7,
  8,
  8,
  9,
  9,
  10,
  10,
  11,
  11,
  12,
  12,
  13,
  13,
  /* unused */
  0,
  0
]);
var clim = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
var freb = function(eb, start) {
  var b = new u16(31);
  for (var i = 0; i < 31; ++i) {
    b[i] = start += 1 << eb[i - 1];
  }
  var r = new i32(b[30]);
  for (var i = 1; i < 30; ++i) {
    for (var j = b[i]; j < b[i + 1]; ++j) {
      r[j] = j - b[i] << 5 | i;
    }
  }
  return { b, r };
};
var _a = freb(fleb, 2);
var fl = _a.b;
var revfl = _a.r;
fl[28] = 258, revfl[258] = 28;
var _b = freb(fdeb, 0);
var fd = _b.b;
var revfd = _b.r;
var rev = new u16(32768);
for (i = 0; i < 32768; ++i) {
  x = (i & 43690) >> 1 | (i & 21845) << 1;
  x = (x & 52428) >> 2 | (x & 13107) << 2;
  x = (x & 61680) >> 4 | (x & 3855) << 4;
  rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
}
var x;
var i;
var hMap = (function(cd, mb, r) {
  var s = cd.length;
  var i = 0;
  var l = new u16(mb);
  for (; i < s; ++i) {
    if (cd[i])
      ++l[cd[i] - 1];
  }
  var le = new u16(mb);
  for (i = 1; i < mb; ++i) {
    le[i] = le[i - 1] + l[i - 1] << 1;
  }
  var co;
  if (r) {
    co = new u16(1 << mb);
    var rvb = 15 - mb;
    for (i = 0; i < s; ++i) {
      if (cd[i]) {
        var sv = i << 4 | cd[i];
        var r_1 = mb - cd[i];
        var v = le[cd[i] - 1]++ << r_1;
        for (var m = v | (1 << r_1) - 1; v <= m; ++v) {
          co[rev[v] >> rvb] = sv;
        }
      }
    }
  } else {
    co = new u16(s);
    for (i = 0; i < s; ++i) {
      if (cd[i]) {
        co[i] = rev[le[cd[i] - 1]++] >> 15 - cd[i];
      }
    }
  }
  return co;
});
var flt = new u8(288);
for (i = 0; i < 144; ++i)
  flt[i] = 8;
var i;
for (i = 144; i < 256; ++i)
  flt[i] = 9;
var i;
for (i = 256; i < 280; ++i)
  flt[i] = 7;
var i;
for (i = 280; i < 288; ++i)
  flt[i] = 8;
var i;
var fdt = new u8(32);
for (i = 0; i < 32; ++i)
  fdt[i] = 5;
var i;
var flrm = /* @__PURE__ */ hMap(flt, 9, 1);
var fdrm = /* @__PURE__ */ hMap(fdt, 5, 1);
var max = function(a) {
  var m = a[0];
  for (var i = 1; i < a.length; ++i) {
    if (a[i] > m)
      m = a[i];
  }
  return m;
};
var bits = function(d, p, m) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8) >> (p & 7) & m;
};
var bits16 = function(d, p) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8 | d[o + 2] << 16) >> (p & 7);
};
var shft = function(p) {
  return (p + 7) / 8 | 0;
};
var slc = function(v, s, e) {
  if (s == null || s < 0)
    s = 0;
  if (e == null || e > v.length)
    e = v.length;
  return new u8(v.subarray(s, e));
};
var ec = [
  "unexpected EOF",
  "invalid block type",
  "invalid length/literal",
  "invalid distance",
  "stream finished",
  "no stream handler",
  ,
  "no callback",
  "invalid UTF-8 data",
  "extra field too long",
  "date not in range 1980-2099",
  "filename too long",
  "stream finishing",
  "invalid zip data"
  // determined by unknown compression method
];
var err = function(ind, msg, nt) {
  var e = new Error(msg || ec[ind]);
  e.code = ind;
  if (Error.captureStackTrace)
    Error.captureStackTrace(e, err);
  if (!nt)
    throw e;
  return e;
};
var inflt = function(dat, st, buf, dict) {
  var sl = dat.length, dl = dict ? dict.length : 0;
  if (!sl || st.f && !st.l)
    return buf || new u8(0);
  var noBuf = !buf;
  var resize = noBuf || st.i != 2;
  var noSt = st.i;
  if (noBuf)
    buf = new u8(sl * 3);
  var cbuf = function(l2) {
    var bl = buf.length;
    if (l2 > bl) {
      var nbuf = new u8(Math.max(bl * 2, l2));
      nbuf.set(buf);
      buf = nbuf;
    }
  };
  var final = st.f || 0, pos = st.p || 0, bt = st.b || 0, lm = st.l, dm = st.d, lbt = st.m, dbt = st.n;
  var tbts = sl * 8;
  do {
    if (!lm) {
      final = bits(dat, pos, 1);
      var type = bits(dat, pos + 1, 3);
      pos += 3;
      if (!type) {
        var s = shft(pos) + 4, l = dat[s - 4] | dat[s - 3] << 8, t = s + l;
        if (t > sl) {
          if (noSt)
            err(0);
          break;
        }
        if (resize)
          cbuf(bt + l);
        buf.set(dat.subarray(s, t), bt);
        st.b = bt += l, st.p = pos = t * 8, st.f = final;
        continue;
      } else if (type == 1)
        lm = flrm, dm = fdrm, lbt = 9, dbt = 5;
      else if (type == 2) {
        var hLit = bits(dat, pos, 31) + 257, hcLen = bits(dat, pos + 10, 15) + 4;
        var tl = hLit + bits(dat, pos + 5, 31) + 1;
        pos += 14;
        var ldt = new u8(tl);
        var clt = new u8(19);
        for (var i = 0; i < hcLen; ++i) {
          clt[clim[i]] = bits(dat, pos + i * 3, 7);
        }
        pos += hcLen * 3;
        var clb = max(clt), clbmsk = (1 << clb) - 1;
        var clm = hMap(clt, clb, 1);
        for (var i = 0; i < tl; ) {
          var r = clm[bits(dat, pos, clbmsk)];
          pos += r & 15;
          var s = r >> 4;
          if (s < 16) {
            ldt[i++] = s;
          } else {
            var c = 0, n = 0;
            if (s == 16)
              n = 3 + bits(dat, pos, 3), pos += 2, c = ldt[i - 1];
            else if (s == 17)
              n = 3 + bits(dat, pos, 7), pos += 3;
            else if (s == 18)
              n = 11 + bits(dat, pos, 127), pos += 7;
            while (n--)
              ldt[i++] = c;
          }
        }
        var lt = ldt.subarray(0, hLit), dt = ldt.subarray(hLit);
        lbt = max(lt);
        dbt = max(dt);
        lm = hMap(lt, lbt, 1);
        dm = hMap(dt, dbt, 1);
      } else
        err(1);
      if (pos > tbts) {
        if (noSt)
          err(0);
        break;
      }
    }
    if (resize)
      cbuf(bt + 131072);
    var lms = (1 << lbt) - 1, dms = (1 << dbt) - 1;
    var lpos = pos;
    for (; ; lpos = pos) {
      var c = lm[bits16(dat, pos) & lms], sym = c >> 4;
      pos += c & 15;
      if (pos > tbts) {
        if (noSt)
          err(0);
        break;
      }
      if (!c)
        err(2);
      if (sym < 256)
        buf[bt++] = sym;
      else if (sym == 256) {
        lpos = pos, lm = null;
        break;
      } else {
        var add = sym - 254;
        if (sym > 264) {
          var i = sym - 257, b = fleb[i];
          add = bits(dat, pos, (1 << b) - 1) + fl[i];
          pos += b;
        }
        var d = dm[bits16(dat, pos) & dms], dsym = d >> 4;
        if (!d)
          err(3);
        pos += d & 15;
        var dt = fd[dsym];
        if (dsym > 3) {
          var b = fdeb[dsym];
          dt += bits16(dat, pos) & (1 << b) - 1, pos += b;
        }
        if (pos > tbts) {
          if (noSt)
            err(0);
          break;
        }
        if (resize)
          cbuf(bt + 131072);
        var end = bt + add;
        if (bt < dt) {
          var shift = dl - dt, dend = Math.min(dt, end);
          if (shift + bt < 0)
            err(3);
          for (; bt < dend; ++bt)
            buf[bt] = dict[shift + bt];
        }
        for (; bt < end; ++bt)
          buf[bt] = buf[bt - dt];
      }
    }
    st.l = lm, st.p = lpos, st.b = bt, st.f = final;
    if (lm)
      final = 1, st.m = lbt, st.d = dm, st.n = dbt;
  } while (!final);
  return bt != buf.length && noBuf ? slc(buf, 0, bt) : buf.subarray(0, bt);
};
var et = /* @__PURE__ */ new u8(0);
var b2 = function(d, b) {
  return d[b] | d[b + 1] << 8;
};
var b4 = function(d, b) {
  return (d[b] | d[b + 1] << 8 | d[b + 2] << 16 | d[b + 3] << 24) >>> 0;
};
var b8 = function(d, b) {
  return b4(d, b) + b4(d, b + 4) * 4294967296;
};
function inflateSync(data, opts) {
  return inflt(data, { i: 2 }, opts && opts.out, opts && opts.dictionary);
}
var td = typeof TextDecoder != "undefined" && /* @__PURE__ */ new TextDecoder();
var tds = 0;
try {
  td.decode(et, { stream: true });
  tds = 1;
} catch (e) {
}
var dutf8 = function(d) {
  for (var r = "", i = 0; ; ) {
    var c = d[i++];
    var eb = (c > 127) + (c > 223) + (c > 239);
    if (i + eb > d.length)
      return { s: r, r: slc(d, i - 1) };
    if (!eb)
      r += String.fromCharCode(c);
    else if (eb == 3) {
      c = ((c & 15) << 18 | (d[i++] & 63) << 12 | (d[i++] & 63) << 6 | d[i++] & 63) - 65536, r += String.fromCharCode(55296 | c >> 10, 56320 | c & 1023);
    } else if (eb & 1)
      r += String.fromCharCode((c & 31) << 6 | d[i++] & 63);
    else
      r += String.fromCharCode((c & 15) << 12 | (d[i++] & 63) << 6 | d[i++] & 63);
  }
};
function strFromU8(dat, latin1) {
  if (latin1) {
    var r = "";
    for (var i = 0; i < dat.length; i += 16384)
      r += String.fromCharCode.apply(null, dat.subarray(i, i + 16384));
    return r;
  } else if (td) {
    return td.decode(dat);
  } else {
    var _a2 = dutf8(dat), s = _a2.s, r = _a2.r;
    if (r.length)
      err(8);
    return s;
  }
}
var slzh = function(d, b) {
  return b + 30 + b2(d, b + 26) + b2(d, b + 28);
};
var zh = function(d, b, z) {
  var fnl = b2(d, b + 28), fn = strFromU8(d.subarray(b + 46, b + 46 + fnl), !(b2(d, b + 8) & 2048)), es = b + 46 + fnl, bs = b4(d, b + 20);
  var _a2 = z && bs == 4294967295 ? z64e(d, es) : [bs, b4(d, b + 24), b4(d, b + 42)], sc = _a2[0], su = _a2[1], off = _a2[2];
  return [b2(d, b + 10), sc, su, fn, es + b2(d, b + 30) + b2(d, b + 32), off];
};
var z64e = function(d, b) {
  for (; b2(d, b) != 1; b += 4 + b2(d, b + 2))
    ;
  return [b8(d, b + 12), b8(d, b + 4), b8(d, b + 20)];
};
function unzipSync(data, opts) {
  var files = {};
  var e = data.length - 22;
  for (; b4(data, e) != 101010256; --e) {
    if (!e || data.length - e > 65558)
      err(13);
  }
  ;
  var c = b2(data, e + 8);
  if (!c)
    return {};
  var o = b4(data, e + 16);
  var z = o == 4294967295 || c == 65535;
  if (z) {
    var ze = b4(data, e - 12);
    z = b4(data, ze) == 101075792;
    if (z) {
      c = b4(data, ze + 32);
      o = b4(data, ze + 48);
    }
  }
  var fltr = opts && opts.filter;
  for (var i = 0; i < c; ++i) {
    var _a2 = zh(data, o, z), c_2 = _a2[0], sc = _a2[1], su = _a2[2], fn = _a2[3], no = _a2[4], off = _a2[5], b = slzh(data, off);
    o = no;
    if (!fltr || fltr({
      name: fn,
      size: sc,
      originalSize: su,
      compression: c_2
    })) {
      if (!c_2)
        files[fn] = slc(data, b, b + sc);
      else if (c_2 == 8)
        files[fn] = inflateSync(data.subarray(b, b + sc), { out: new u8(su) });
      else
        err(14, "unknown compression type " + c_2);
    }
  }
  return files;
}

// src/v9/browser/installer.mjs
var CFT_JSON_URL = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
function fileExists(p) {
  try {
    return Boolean(p) && import_node_fs6.default.existsSync(p) && import_node_fs6.default.statSync(p).isFile();
  } catch {
    return false;
  }
}
function safeLog(logger, level, event, message, fields) {
  try {
    logger?.[level]?.(event, message, fields);
  } catch {
  }
}
function resolveSystemBrowser({ explicitPath = null, platform = detectPlatform(), env = process.env, preferExtension = false, logger = null } = {}) {
  const configured = explicitPath || env.FTS_BROWSER_PATH || "";
  if (configured) {
    if (fileExists(configured)) return { exe: configured, source: "configured" };
    safeLog(logger, "warn", "browser_path_invalid", `BROWSER_PATH 指向的浏览器不存在，将忽略并继续自动检测：${configured}`);
  }
  try {
    const found = findChromeExecutable({ platform, env, explicitPath: null, preferExtension });
    if (found) return { exe: found, source: "system" };
  } catch {
  }
  return null;
}
function readCacheMeta(cacheDir) {
  try {
    const meta = JSON.parse(import_node_fs6.default.readFileSync(import_node_path5.default.join(cacheDir, "current.json"), "utf8"));
    if (meta && fileExists(meta.exe)) return meta;
  } catch {
  }
  return null;
}
function exeFromExtractDir(root, platformKey) {
  const candidates = platformKey === "win64" ? ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"] : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  for (const rel of candidates) {
    const full = import_node_path5.default.join(root, rel);
    if (fileExists(full)) return full;
  }
  return null;
}
function extractZipBuffer(zipBuffer, destDir, logger = null) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const maxEntries = 2e4;
  const maxTotal = 2 * 1024 * 1024 * 1024;
  let files;
  try {
    files = unzipSync(new Uint8Array(buf));
  } catch (err2) {
    throw new Error(`浏览器压缩包解压失败: ${err2.message}`);
  }
  const names = Object.keys(files);
  if (names.length > maxEntries) throw new Error(`浏览器压缩包条目过多: ${names.length}`);
  const root = import_node_path5.default.resolve(destDir);
  ensureDir(root);
  let total = 0;
  for (const name of names) {
    const rel = String(name).replace(/\\/g, "/");
    if (!rel || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || rel.split("/").includes("..")) {
      throw new Error(`浏览器压缩包包含不安全路径: ${rel.slice(0, 120)}`);
    }
    const dest = import_node_path5.default.resolve(root, rel);
    if (!dest.startsWith(root + import_node_path5.default.sep) && dest !== root) throw new Error(`浏览器压缩包路径越界: ${rel.slice(0, 120)}`);
    const data = files[name];
    total += data.byteLength || 0;
    if (total > maxTotal) throw new Error("浏览器压缩包解压后体积超过上限");
    if (!data || data.byteLength === 0) {
      if (rel.endsWith("/")) ensureDir(dest);
      continue;
    }
    ensureDir(import_node_path5.default.dirname(dest));
    import_node_fs6.default.writeFileSync(dest, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    if (process.platform !== "win32" && /(^|\/)(chrome|chrome_crashpad_handler|chrome_sandbox|chrome-wrapper)$/.test(rel)) {
      try {
        import_node_fs6.default.chmodSync(dest, 493);
      } catch {
      }
    }
  }
  safeLog(logger, "info", "browser_zip_extracted", "浏览器依赖已解压", { files: names.length, bytes: total });
  return { files: names.length, bytes: total };
}
function downloadFile(url, dest, { timeoutMs = 18e4, maxRedirects = 5, headers = {}, logger = null, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    let redirects = 0;
    let settled = false;
    const finish = (err2, value) => {
      if (settled) return;
      settled = true;
      err2 ? reject(err2) : resolve(value);
    };
    const visit = (currentUrl) => {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return finish(new Error(`下载地址无效: ${currentUrl}`));
      }
      if (!["https:", "http:"].includes(parsed.protocol)) return finish(new Error("仅支持 http/https 下载"));
      const mod = parsed.protocol === "https:" ? import_node_https.default : import_node_http.default;
      const req = mod.get(parsed, { headers: { "user-agent": "FTS-Queue-Bot-browser-installer", ...headers } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (++redirects > maxRedirects) return finish(new Error("下载重定向次数过多"));
          let next;
          try {
            next = new URL(res.headers.location, parsed).toString();
          } catch {
            return finish(new Error("下载重定向地址无效"));
          }
          return visit(next);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return finish(new Error(`下载失败 HTTP ${res.statusCode}`));
        }
        ensureDir(import_node_path5.default.dirname(dest));
        const tmp = `${dest}.part`;
        const out = import_node_fs6.default.createWriteStream(tmp);
        let bytes = 0;
        let lastReport = Date.now();
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (onProgress && Date.now() - lastReport > 5e3) {
            lastReport = Date.now();
            try {
              onProgress(bytes);
            } catch {
            }
          }
        });
        res.on("error", (err2) => {
          try {
            out.destroy();
          } catch {
          }
          try {
            import_node_fs6.default.rmSync(tmp, { force: true });
          } catch {
          }
          finish(err2);
        });
        out.on("error", (err2) => {
          try {
            import_node_fs6.default.rmSync(tmp, { force: true });
          } catch {
          }
          finish(err2);
        });
        out.on("finish", () => {
          try {
            import_node_fs6.default.renameSync(tmp, dest);
          } catch (err2) {
            return finish(err2);
          }
          safeLog(logger, "info", "browser_download_complete", `浏览器压缩包下载完成（${(bytes / 1048576).toFixed(1)} MB）`);
          finish(null, { bytes, path: dest });
        });
        res.pipe(out);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error("浏览器下载超时")));
      req.on("error", (err2) => finish(err2));
    };
    try {
      visit(url);
    } catch (err2) {
      finish(err2);
    }
  });
}
async function getChromeForTestingInfo({ platformName = process.platform, arch = process.arch, fetchImpl = fetch, timeoutMs = 3e4 } = {}) {
  const platformKey = platformName === "win32" || platformName === "windows" ? "win64" : platformName === "linux" ? "linux64" : null;
  if (!platformKey) throw new Error(`当前平台不支持自动下载 Chrome for Testing: ${platformName}`);
  if (arch !== "x64") throw new Error(`当前 CPU 架构不支持自动下载 Chrome for Testing: ${arch}（可手动设置 BROWSER_PATH）`);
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
  const targetDir = import_node_path5.default.join(cacheDir, info.version, info.platformKey);
  const existing = exeFromExtractDir(targetDir, info.platformKey);
  if (existing) return { exe: existing, version: info.version, source: "managed-cache", browser: "Chrome for Testing" };
  safeLog(logger, "info", "browser_install_start", `未找到可用浏览器，自动下载 Chrome for Testing ${info.version}（${info.platformKey}）到脚本目录 browser-cache，约 150–200 MB，请稍候…`);
  const zipPath = import_node_path5.default.join(cacheDir, info.version, `chrome-${info.platformKey}.zip`);
  ensureDir(import_node_path5.default.dirname(zipPath));
  await downloadImpl(info.url, zipPath, { logger });
  const zip = import_node_fs6.default.readFileSync(zipPath);
  if (zip.length < 1024 * 1024) throw new Error("下载的浏览器压缩包异常偏小，已拒绝解压");
  extractZipBuffer(zip, targetDir, logger);
  const exe = exeFromExtractDir(targetDir, info.platformKey);
  if (!exe) throw new Error("浏览器压缩包解压后未找到可执行文件");
  try {
    import_node_fs6.default.rmSync(zipPath, { force: true });
  } catch {
  }
  const meta = { exe, version: info.version, browser: "Chrome for Testing", platform: info.platformKey, installedAt: (/* @__PURE__ */ new Date()).toISOString() };
  ensureDir(cacheDir);
  import_node_fs6.default.writeFileSync(import_node_path5.default.join(cacheDir, "current.json"), JSON.stringify(meta, null, 2));
  safeLog(logger, "info", "browser_install_complete", `Chrome for Testing ${info.version} 已安装到脚本目录 browser-cache`);
  return { ...meta, source: "auto-installed" };
}
function findPkg() {
  const candidates = ["pkg", "/data/data/com.termux/files/usr/bin/pkg"];
  for (const c of candidates) {
    if (c === "pkg") continue;
    if (fileExists(c)) return c;
  }
  return process.env.PREFIX && fileExists(import_node_path5.default.join(process.env.PREFIX, "bin", "pkg")) ? import_node_path5.default.join(process.env.PREFIX, "bin", "pkg") : null;
}
function installTermuxChromium({ logger = null } = {}) {
  const pkg = findPkg();
  if (!pkg) return { ok: false, reason: "未找到 pkg 命令（请在 Termux 中手动执行: pkg install chromium）" };
  safeLog(logger, "info", "browser_termux_install", "Termux 未找到 Chromium，尝试 pkg install -y chromium（可能需要几分钟）…");
  try {
    const r = (0, import_node_child_process3.spawnSync)(pkg, ["install", "-y", "chromium"], { timeout: 3e5, encoding: "utf8", env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
    if (r.status !== 0) return { ok: false, reason: `pkg install chromium 失败（exit ${r.status}）` };
    return { ok: true };
  } catch (err2) {
    return { ok: false, reason: `自动安装 Termux Chromium 失败: ${err2.message}` };
  }
}
async function ensureManagedBrowser({
  root,
  explicitPath = null,
  autoInstall = true,
  platform = detectPlatform(),
  env = process.env,
  preferExtension = false,
  logger = null,
  fetchImpl = fetch,
  downloadImpl = downloadFile,
  cacheDir = null
} = {}) {
  const found = resolveSystemBrowser({ explicitPath, platform, env, preferExtension, logger });
  if (found) return { path: found.exe, source: found.source };
  const cache = import_node_path5.default.resolve(cacheDir || import_node_path5.default.join(root || process.cwd(), "browser-cache"));
  const meta = readCacheMeta(cache);
  if (meta) return { path: meta.exe, source: "managed-cache", version: meta.version };
  if (!autoInstall) return { path: null, reason: "未找到可用浏览器，且 BROWSER_AUTO_INSTALL 已关闭" };
  if (platform.isTermux) {
    const r = installTermuxChromium({ logger });
    if (r.ok) {
      const found2 = resolveSystemBrowser({ explicitPath, platform, env, preferExtension, logger });
      if (found2) return { path: found2.exe, source: "termux-pkg" };
    }
    return { path: null, reason: r.reason || "Termux Chromium 安装后仍未找到浏览器" };
  }
  try {
    const r = await downloadChromeForTesting({ cacheDir: cache, platformName: platform.isWindows ? "windows" : "linux", arch: platform.arch || process.arch, logger, fetchImpl, downloadImpl });
    return { path: r.exe, source: r.source, version: r.version };
  } catch (err2) {
    return { path: null, reason: `自动下载浏览器失败: ${err2.message}` };
  }
}

// src/v9/ops/index.mjs
var ops_exports = {};
__export(ops_exports, {
  AffinityScheduler: () => AffinityScheduler,
  BanAttributor: () => BanAttributor,
  CAPACITY_POLICIES: () => CAPACITY_POLICIES,
  CST_OFFSET_MS: () => CST_OFFSET_MS,
  DAY_MS: () => DAY_MS,
  DEFAULT_NATIVE_GAS_LIMIT: () => DEFAULT_NATIVE_GAS_LIMIT,
  DEFAULT_PROXY_BAN_COOLDOWN_MS: () => DEFAULT_PROXY_BAN_COOLDOWN_MS,
  DEFAULT_PROXY_CAPACITY: () => DEFAULT_PROXY_CAPACITY,
  DEFAULT_PROXY_COOLDOWN_MS: () => DEFAULT_PROXY_COOLDOWN_MS,
  DEFAULT_PROXY_WINDOW_MS: () => DEFAULT_PROXY_WINDOW_MS,
  DEFAULT_SWEEP_TOKENS: () => DEFAULT_SWEEP_TOKENS,
  DEFAULT_TOKEN_GAS_LIMIT: () => DEFAULT_TOKEN_GAS_LIMIT,
  GWEI: () => GWEI,
  GasLedger: () => GasLedger,
  IP_ROTATE_MODES: () => IP_ROTATE_MODES,
  IpRotationTracker: () => IpRotationTracker,
  MINER_RELEASE_DAYS: () => MINER_RELEASE_DAYS,
  OUTCOME: () => OUTCOME,
  PROXY_DEFAULT_PORTS: () => PROXY_DEFAULT_PORTS2,
  PROXY_PROTOCOLS: () => PROXY_PROTOCOLS,
  PROXY_TYPES: () => PROXY_TYPES,
  PendingTxRegistry: () => PendingTxRegistry,
  ProxyPool: () => ProxyPool,
  SILENT_KINDS: () => SILENT_KINDS,
  SilentFailureTracker: () => SilentFailureTracker,
  _splitHostPort: () => splitHostPort,
  blocksFunding: () => blocksFunding,
  buildFstarWithdrawMins: () => buildFstarWithdrawMins,
  buildV9WithdrawMins: () => buildV9WithdrawMins,
  canDeleteWallet: () => canDeleteWallet,
  clampGasPrice: () => clampGasPrice,
  classifyPermitError: () => classifyPermitError,
  classifyPermitOutcome: () => classifyPermitOutcome,
  classifyRpcOutcome: () => classifyRpcOutcome,
  clearDailyLimitFields: () => clearDailyLimitFields,
  clearDailyLimitPatch: () => clearDailyLimitPatch,
  computeEip1559Fees: () => computeEip1559Fees,
  computeGasLimit: () => computeGasLimit,
  computeLegacyGasPrice: () => computeLegacyGasPrice,
  createProxyFetch: () => createProxyFetch,
  crossCheckRead: () => crossCheckRead,
  cstDayKey: () => cstDayKey,
  cstDayNumber: () => cstDayNumber,
  cstHHMM: () => cstHHMM,
  cstNextMidnightMs: () => cstNextMidnightMs,
  dailyLimitPatch: () => dailyLimitPatch,
  dayKeyCn: () => dayKeyCn,
  defaultEqual: () => defaultEqual,
  describeVerdict: () => describeVerdict,
  evaluateCapacity: () => evaluateCapacity,
  evaluateGasAlert: () => evaluateGasAlert,
  findMissedSweeps: () => findMissedSweeps,
  formatCapacityAlert: () => formatCapacityAlert,
  fromWei: () => fromWei,
  fundSuccessPatch: () => fundSuccessPatch,
  hasActiveMiner: () => hasActiveMiner,
  httpConnectTunnel: () => httpConnectTunnel,
  isDailyLimitCode: () => isDailyLimitCode,
  isDailyLimitError: () => isDailyLimitError,
  isDailyLimitExpired: () => isDailyLimitExpired,
  isDailyLimitMessage: () => isDailyLimitMessage,
  isExitIpChanged: () => isExitIpChanged,
  isGameRecord: () => isGameRecord,
  isPendingSweepRecord: () => isPendingSweepRecord,
  isReserveRecord: () => isReserveRecord,
  isRosterRecord: () => isRosterRecord,
  makeReserveRecord: () => makeReserveRecord,
  maskProxyRaw: () => maskProxyRaw,
  minerProtectionUntil: () => minerProtectionUntil,
  normalizeCapacityPolicy: () => normalizeCapacityPolicy,
  normalizeDailyScope: () => normalizeDailyScope,
  normalizeFstarPosition: () => normalizeFstarPosition,
  normalizeLegacyLock: () => normalizeLegacyLock,
  normalizeLegacyMachine: () => normalizeLegacyMachine,
  normalizeProxyEntry: () => normalizeProxyEntry,
  normalizeReceipt: () => normalizeReceipt,
  normalizeRotateMode: () => normalizeRotateMode,
  normalizeRpcNode: () => normalizeRpcNode,
  normalizeV9Position: () => normalizeV9Position,
  openTunnelThroughProxy: () => openTunnelThroughProxy,
  parseDailyScopes: () => parseDailyScopes,
  parseExitIpResponse: () => parseExitIpResponse,
  parseProxyEndpoint: () => parseProxyEndpoint,
  parseTimeMs: () => parseTimeMs,
  pendingSweepPatch: () => pendingSweepPatch,
  planIpRotation: () => planIpRotation,
  planMinerWithdraw: () => planMinerWithdraw,
  planNativeStep: () => planNativeStep,
  planReserveTopUp: () => planReserveTopUp,
  planWalletSweep: () => planWalletSweep,
  positionStatus: () => positionStatus,
  probeProxyTunnel: () => probeProxyTunnel,
  proxyIdFor: () => proxyIdFor,
  reconcilePendingTx: () => reconcilePendingTx,
  releaseEndMs: () => releaseEndMs,
  requestViaProxy: () => requestViaProxy,
  reserveCount: () => reserveCount,
  rosterCount: () => rosterCount,
  runWalletSweep: () => runWalletSweep,
  socks4Connect: () => socks4Connect,
  socks5Connect: () => socks5Connect,
  startLocalRelay: () => startLocalRelay,
  summarizeMinerScan: () => summarizeMinerScan,
  sweepSafety: () => sweepSafety,
  sweepSuccessPatch: () => sweepSuccessPatch,
  toWei: () => toWei,
  txGasWei: () => txGasWei,
  verdictKey: () => verdictKey,
  verifyReceipt: () => verifyReceipt,
  verifyTransaction: () => verifyTransaction
});

// src/v9/ops/proxy-pool.mjs
var import_node_crypto4 = __toESM(require("node:crypto"), 1);
var DEFAULT_PROXY_CAPACITY = 6;
var DEFAULT_PROXY_WINDOW_MS = 10 * 60 * 1e3;
var DEFAULT_PROXY_COOLDOWN_MS = 5 * 60 * 1e3;
var DEFAULT_PROXY_BAN_COOLDOWN_MS = 60 * 60 * 1e3;
var PROXY_TYPES = Object.freeze(["residential", "datacenter", "mobile", "unknown"]);
function maskProxyRaw(raw) {
  const s = String(raw || "").trim();
  try {
    const u = new URL(s);
    const host = u.hostname + (u.port ? ":" + u.port : "");
    return `${u.protocol}//${u.username || u.password ? "***@" : ""}${host}`;
  } catch {
    return s.replace(/\/\/[^/@]*@/, "//***@").slice(0, 80);
  }
}
function normalizeType(t) {
  const s = String(t || "").trim().toLowerCase();
  if (s === "residential" || s === "res" || s === "住宅") return "residential";
  if (s === "datacenter" || s === "dc" || s === "idc" || s === "机房") return "datacenter";
  if (s === "mobile" || s === "mobile4g" || s === "移动") return "mobile";
  return "unknown";
}
function proxyIdFor(rawUrl) {
  let parsed;
  try {
    parsed = parseProxyUrl(String(rawUrl));
  } catch {
    return null;
  }
  return "px_" + import_node_crypto4.default.createHash("sha256").update(`${parsed.protocol}|${parsed.host}|${parsed.port}`).digest("hex").slice(0, 10);
}
function normalizeProxyEntry(entry) {
  if (entry === null || entry === void 0) return null;
  const isObj = typeof entry === "object";
  const raw = isObj ? entry.url || entry.proxy || entry.server : entry;
  if (!raw || !String(raw).trim()) return null;
  let p;
  try {
    p = parseProxyUrl(String(raw).trim());
  } catch (e) {
    return { error: e.code || "PROXY_URL_INVALID", label: maskProxyRaw(raw), type: isObj ? normalizeType(entry.type) : "unknown", region: null };
  }
  const type = normalizeType(isObj ? entry.type : "");
  const regionRaw = isObj ? entry.region || entry.geo || "" : "";
  const region = String(regionRaw || "").trim().toLowerCase() || null;
  const rpcNodes = isObj && Array.isArray(entry.rpcNodes) ? entry.rpcNodes.map(String).filter(Boolean) : null;
  let q = null;
  try {
    q = new URL(String(raw).trim()).searchParams;
  } catch {
    q = null;
  }
  const pick2 = (a, b) => a !== void 0 && a !== null && a !== "" ? a : b;
  const timeoutRaw = isObj ? pick2(pick2(entry.timeoutMs, entry.timeout), q && pick2(q.get("timeoutMs"), q.get("timeout"))) : q && pick2(q.get("timeoutMs"), q.get("timeout"));
  const timeoutNum = Number(timeoutRaw);
  const timeoutMs = Number.isFinite(timeoutNum) && timeoutNum > 0 ? Math.floor(timeoutNum) : null;
  const boolRaw = isObj ? pick2(pick2(entry.tlsInsecure, entry.insecure), q && pick2(q.get("tlsInsecure"), q.get("insecure"))) : q && pick2(q.get("tlsInsecure"), q.get("insecure"));
  const tlsInsecure = ["1", "true", "yes", "on"].includes(String(boolRaw || "").trim().toLowerCase());
  const sni = isObj && entry.sni ? String(entry.sni) : q && q.get("sni") || null;
  const rotateRaw = isObj ? pick2(entry.rotateUrl, entry.rotateURL || entry.rotate) : null;
  const rotateUrl = rotateRaw ? String(rotateRaw).trim() : null;
  const rotateDelayNum = Number(isObj ? pick2(entry.rotateDelayMs, q && q.get("rotateDelayMs")) : q && q.get("rotateDelayMs"));
  const rotateDelayMs = Number.isFinite(rotateDelayNum) && rotateDelayNum >= 0 ? Math.floor(rotateDelayNum) : null;
  return {
    id: proxyIdFor(raw),
    url: String(raw).trim(),
    protocol: p.protocol,
    host: p.host,
    port: p.port,
    username: p.username,
    password: p.password,
    hasCredentials: p.hasCredentials,
    label: `${p.protocol}://${p.host}:${p.port}`,
    type,
    region,
    rpcNodes,
    name: isObj && entry.name ? String(entry.name).slice(0, 40) : null,
    timeoutMs,
    tlsInsecure,
    sni,
    rotateUrl,
    rotateDelayMs
  };
}
var ProxyPool = class {
  /**
   * @param {object} opts
   * @param {number} [opts.capacity=6]   per-proxy safe permit capacity in one sliding window (C)
   * @param {number} [opts.windowMs]     sliding window length
   * @param {number} [opts.cooldownMs]   cooldown after CAPTCHA / failure threshold
   * @param {number} [opts.banCooldownMs] cooldown after an IP-ban verdict
   * @param {number} [opts.maxFailures=3] consecutive transport failures before auto cooldown
   * @param {Function} [opts.now]
   */
  constructor({
    capacity = DEFAULT_PROXY_CAPACITY,
    windowMs = DEFAULT_PROXY_WINDOW_MS,
    cooldownMs = DEFAULT_PROXY_COOLDOWN_MS,
    banCooldownMs = DEFAULT_PROXY_BAN_COOLDOWN_MS,
    maxFailures = 3,
    now = () => Date.now()
  } = {}) {
    this.capacity = Math.max(1, Math.floor(Number(capacity) || DEFAULT_PROXY_CAPACITY));
    this.windowMs = Math.max(1e3, Number(windowMs) || DEFAULT_PROXY_WINDOW_MS);
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.banCooldownMs = Math.max(0, Number(banCooldownMs) || 0);
    this.maxFailures = Math.max(1, Math.floor(Number(maxFailures) || 3));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.proxies = /* @__PURE__ */ new Map();
    this.invalid = [];
  }
  add(entry) {
    const norm = normalizeProxyEntry(entry);
    if (!norm) return null;
    if (norm.error) {
      this.invalid.push({ label: norm.label, error: norm.error });
      return null;
    }
    const existing = this.proxies.get(norm.id);
    if (existing) {
      existing.type = norm.type;
      existing.region = norm.region;
      existing.label = norm.label;
      existing.rpcNodes = norm.rpcNodes;
      existing.name = norm.name;
      existing.rotateUrl = norm.rotateUrl;
      existing.rotateDelayMs = norm.rotateDelayMs;
      existing.timeoutMs = norm.timeoutMs;
      existing.tlsInsecure = norm.tlsInsecure;
      existing.sni = norm.sni;
      return existing;
    }
    const state = {
      ...norm,
      addedAt: this.now(),
      failures: 0,
      successes: 0,
      latencyMs: 0,
      windowPermits: [],
      captchaEvents: [],
      cooldownUntil: 0,
      banned: false,
      bannedAt: 0,
      banReason: null,
      captchaCount: 0,
      permitCount: 0,
      lastError: null,
      exitIp: null,
      lastExitIp: null,
      lastRotatedAt: 0,
      rotations: 0
    };
    this.proxies.set(norm.id, state);
    return state;
  }
  addMany(entries) {
    for (const e of entries || []) this.add(e);
    return this;
  }
  get(id) {
    return this.proxies.get(id) || null;
  }
  has(id) {
    return this.proxies.has(id);
  }
  list() {
    return [...this.proxies.values()];
  }
  get size() {
    return this.proxies.size;
  }
  _prune(p, now) {
    if (p.windowPermits.length && now - p.windowPermits[0] >= this.windowMs) {
      p.windowPermits = p.windowPermits.filter((t) => now - t < this.windowMs);
    }
    if (p.captchaEvents.length && now - p.captchaEvents[0] >= this.windowMs) {
      p.captchaEvents = p.captchaEvents.filter((t) => now - t < this.windowMs);
    }
  }
  permitsInWindow(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return 0;
    this._prune(p, now);
    return p.windowPermits.length;
  }
  remaining(id, now = this.now()) {
    return Math.max(0, this.capacity - this.permitsInWindow(id, now));
  }
  /**
   * v1.13.0: 封禁不是永久 —— 达到 banCooldownMs 后自动解封(住宅/轮换代理的出口 IP 可能已变)。
   * 解封后首个请求若仍被封会立即再次 markBanned(新的冷却窗口)。
   */
  _maybeUnban(p, now) {
    if (p.banned && p.bannedAt && this.banCooldownMs > 0 && now - p.bannedAt >= this.banCooldownMs) {
      p.banned = false;
      p.bannedAt = 0;
      p.banReason = null;
      p.cooldownUntil = 0;
      p.failures = 0;
      return true;
    }
    return false;
  }
  /** usable = not banned, cooldown over, and window still has permit capacity. */
  isUsable(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return false;
    this._maybeUnban(p, now);
    if (p.banned) return false;
    if (p.cooldownUntil > now) return false;
    return this.permitsInWindow(id, now) < this.capacity;
  }
  /** Usable and not at capacity (alias used by callers that check "can accept permits"). */
  canAccept(id, now = this.now()) {
    return this.isUsable(id, now);
  }
  usableIds(now = this.now()) {
    return this.list().filter((p) => this.isUsable(p.id, now)).map((p) => p.id);
  }
  /** Reserve one permit slot in this proxy's sliding window. False = must queue/rotate. */
  tryAcquirePermit(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return false;
    this._maybeUnban(p, now);
    if (p.banned) return false;
    if (p.cooldownUntil > now) return false;
    this._prune(p, now);
    if (p.windowPermits.length >= this.capacity) return false;
    p.windowPermits.push(now);
    p.permitCount++;
    return true;
  }
  onSuccess(id, { latencyMs = null } = {}) {
    const p = this.get(id);
    if (!p) return;
    p.successes++;
    p.failures = 0;
    p.lastError = null;
    if (latencyMs !== null && Number.isFinite(Number(latencyMs))) {
      p.latencyMs = Math.round(p.latencyMs ? p.latencyMs * 0.7 + Number(latencyMs) * 0.3 : Number(latencyMs));
    }
  }
  onFailure(id, kind = "failure") {
    const p = this.get(id);
    if (!p) return null;
    p.failures++;
    p.lastError = String(kind).slice(0, 120);
    if (p.failures >= this.maxFailures) {
      p.cooldownUntil = Math.max(p.cooldownUntil, this.now() + this.cooldownMs);
    }
    return p.cooldownUntil;
  }
  /** CAPTCHA_REQUIRED is an IP-level rate signal → cool the proxy down, never the wallet. */
  onCaptcha(id, { cooldownMs = this.cooldownMs } = {}) {
    const p = this.get(id);
    if (!p) return 0;
    const now = this.now();
    p.captchaEvents.push(now);
    p.captchaCount++;
    p.cooldownUntil = Math.max(p.cooldownUntil, now + Math.max(0, Number(cooldownMs) || 0));
    return p.cooldownUntil;
  }
  markCooldown(id, ms = this.cooldownMs) {
    const p = this.get(id);
    if (!p) return 0;
    p.cooldownUntil = Math.max(p.cooldownUntil, this.now() + Math.max(0, Number(ms) || 0));
    return p.cooldownUntil;
  }
  markBanned(id, reason = "ip-ban") {
    const p = this.get(id);
    if (!p) return null;
    const now = this.now();
    p.banned = true;
    p.bannedAt = now;
    p.banReason = String(reason || "ip-ban").slice(0, 200);
    p.cooldownUntil = Math.max(p.cooldownUntil, now + this.banCooldownMs);
    return p;
  }
  unban(id) {
    const p = this.get(id);
    if (!p) return null;
    p.banned = false;
    p.bannedAt = 0;
    p.banReason = null;
    p.cooldownUntil = 0;
    p.failures = 0;
    return p;
  }
  /** v1.14.0: 记录代理体检延迟（ms），供亲和调度按速度优先排序。 */
  setLatency(id, latencyMs) {
    const p = this.get(id);
    if (!p) return null;
    const v = Number(latencyMs);
    if (Number.isFinite(v) && v >= 0) p.latencyMs = Math.floor(v);
    return p;
  }
  /** v1.14.0: 记录经代理探测到的出口 IP。 */
  setExitIp(id, ip) {
    const p = this.get(id);
    if (!p) return null;
    const s = String(ip || "").trim();
    if (!s) return p;
    if (p.exitIp && p.exitIp !== s) p.lastExitIp = p.exitIp;
    p.exitIp = s;
    return p;
  }
  /** v1.14.0: 同代理换 IP 成功（新出口 IP 已验证）→ 清 ban/冷却并记录历史，可立即恢复使用。 */
  markRotated(id, { exitIp = null, now = this.now() } = {}) {
    const p = this.get(id);
    if (!p) return null;
    const prev = p.exitIp;
    p.rotations = (p.rotations || 0) + 1;
    p.lastRotatedAt = now;
    if (exitIp) {
      p.lastExitIp = prev && prev !== exitIp ? prev : p.lastExitIp;
      p.exitIp = String(exitIp);
    } else if (prev) {
      p.lastExitIp = prev;
    }
    p.banned = false;
    p.bannedAt = 0;
    p.banReason = null;
    p.cooldownUntil = 0;
    p.failures = 0;
    p.lastError = null;
    p.windowPermits = [];
    p.captchaEvents = [];
    return p;
  }
  /** Credential-free snapshot for logs / UI / alerts. */
  snapshot(now = this.now()) {
    const proxies = this.list().map((p) => {
      this._prune(p, now);
      this._maybeUnban(p, now);
      return {
        id: p.id,
        label: p.label,
        type: p.type,
        region: p.region,
        usable: this.isUsable(p.id, now),
        banned: p.banned,
        banReason: p.banReason,
        bannedAt: p.bannedAt || null,
        cooldownUntil: p.cooldownUntil > now ? p.cooldownUntil : 0,
        inWindow: p.windowPermits.length,
        remaining: Math.max(0, this.capacity - p.windowPermits.length),
        latencyMs: p.latencyMs,
        failures: p.failures,
        successes: p.successes,
        captchaCount: p.captchaCount,
        permitCount: p.permitCount,
        exitIp: p.exitIp || null,
        lastExitIp: p.lastExitIp || null,
        hasRotateUrl: Boolean(p.rotateUrl),
        rotations: p.rotations || 0,
        lastRotatedAt: p.lastRotatedAt || 0
      };
    });
    return {
      capacity: this.capacity,
      windowMs: this.windowMs,
      total: proxies.length,
      usable: proxies.filter((x) => x.usable).length,
      banned: proxies.filter((x) => x.banned).length,
      proxies,
      invalid: this.invalid.slice()
    };
  }
};

// src/v9/ops/capacity.mjs
var CAPACITY_POLICIES = Object.freeze(["warn", "throttle", "block"]);
function normalizeCapacityPolicy(policy) {
  const s = String(policy || "").trim().toLowerCase();
  return CAPACITY_POLICIES.includes(s) ? s : "warn";
}
function countUsableProxies(proxies) {
  if (proxies === null || proxies === void 0) return 0;
  if (typeof proxies === "number") return Math.max(0, Math.floor(proxies));
  if (!Array.isArray(proxies)) return 0;
  return proxies.filter((p) => p === true || p && p.usable !== false && p.usable !== 0 && !p.banned).length;
}
function evaluateCapacity({ wallets = 0, proxies = [], capacity = 6, policy = "warn", windowDemand = 0 } = {}) {
  const C = Math.max(1, Math.floor(Number(capacity) || 6));
  const P = countUsableProxies(proxies);
  const W = Math.max(0, Math.floor(Number(wallets) || 0));
  const demand = Math.max(0, Math.ceil(Number(windowDemand) || 0));
  const pol = normalizeCapacityPolicy(policy);
  const totalCapacity = P * C;
  const neededProxies = W > 0 ? Math.ceil(W / C) : 0;
  const neededForDemand = demand > 0 ? Math.ceil(demand / C) : 0;
  const gapProxies = Math.max(0, neededProxies - P);
  const gapSlots = Math.max(0, W - totalCapacity);
  const demandGap = Math.max(0, demand - totalCapacity);
  const insufficient = gapSlots > 0 || demandGap > 0;
  let severity = "ok";
  if (insufficient) {
    if (P === 0) severity = "critical";
    else if (gapSlots >= W || gapProxies >= Math.max(1, Math.ceil(neededProxies / 2)) || demandGap >= Math.max(1, C)) severity = "high";
    else severity = "medium";
  }
  let action = "none";
  if (insufficient) action = pol === "block" ? "block" : pol === "throttle" ? "throttle" : "warn";
  const suggestAddProxies = Math.max(gapProxies, demandGap > 0 ? neededForDemand - P : 0);
  const activeLimit = Math.min(W, totalCapacity);
  const queued = Math.max(0, W - activeLimit);
  const suggestReduceWallets = gapSlots;
  let message;
  if (!insufficient) {
    message = `资源充足: 可用代理 P=${P}, 活跃钱包 W=${W}, 每代理安全容量 C=${C} -> 承载 ${totalCapacity} >= ${W}`;
  } else {
    const risk = action === "throttle" ? `已按策略自动排队节流: 仅放行 ${activeLimit} 个钱包, 其余 ${queued} 个排队等待, 不会在同一 IP 超额发证` : action === "block" ? "按策略阻止启动，等待确认 (CAPACITY_ACK=true 可确认继续)" : `继续运行将导致排队/冷却/CAPTCHA 风险上升 (调度器仍按每代理容量 C 排队, 不会在同一 IP 超额发证)`;
    message = `资源不足: 可用代理 P=${P}, 活跃钱包 W=${W}, 每代理安全容量 C=${C} -> 承载上限 ${totalCapacity} < 需求 ${Math.max(W, demand)}; 缺口 ${Math.max(gapSlots, demandGap)} 个发证位(需再补 ${suggestAddProxies} 个代理 或 减少 ${suggestReduceWallets} 个钱包); ${risk}`;
  }
  return {
    insufficient,
    severity,
    policy: pol,
    action,
    P,
    W,
    C,
    windowDemand: demand,
    totalCapacity,
    neededProxies,
    neededForDemand,
    gapProxies,
    gapSlots,
    demandGap,
    suggestAddProxies,
    suggestReduceWallets,
    activeLimit,
    queued,
    message
  };
}
function formatCapacityAlert(ev) {
  return `[ALERT][CAPACITY] ${ev.message}`;
}

// src/v9/ops/attribution.mjs
var OUTCOME = Object.freeze({
  SUCCESS: "success",
  NGINX_403: "nginx403",
  CAPTCHA_REQUIRED: "captcha_required",
  CAPTCHA_FAILED: "captcha_failed",
  RATE_LIMITED: "rate_limited",
  // v1.13.0: HTTP 429 / 限流 → IP 级信号(冷却代理)，不是钱包证据
  APP_ERROR: "app_error",
  // 应用层拒绝(未知/拒绝类 code)：候选证据，需隔离验证才定罪
  WALLET_REJECTED: "wallet_rejected",
  // 明确的"钱包被拒"类 code(目前仅合成夹具/未来线上核实后加入)
  REVERT_WALLET: "revert_wallet",
  // 链上钱包级 revert(调用方归类后传入)
  BUSINESS: "business",
  // v1.13.0: 正常业务/竞态结果(轮次变化、许可过期、房间无效、已入场…) —— 永远不是封禁证据
  NETWORK: "network",
  TRANSIENT: "transient"
});
var CAPTCHA_KINDS = /* @__PURE__ */ new Set([OUTCOME.CAPTCHA_REQUIRED, OUTCOME.CAPTCHA_FAILED]);
var WALLET_EVIDENCE_KINDS = /* @__PURE__ */ new Set([OUTCOME.APP_ERROR, OUTCOME.WALLET_REJECTED, OUTCOME.REVERT_WALLET]);
var IP_FAIL_KINDS = /* @__PURE__ */ new Set([OUTCOME.NGINX_403, OUTCOME.CAPTCHA_REQUIRED, OUTCOME.CAPTCHA_FAILED, OUTCOME.RATE_LIMITED, OUTCOME.APP_ERROR, OUTCOME.WALLET_REJECTED]);
var CAPTCHA_ERR_CODES = /* @__PURE__ */ new Set([
  "CAPTCHA_REQUIRED",
  "CAPTCHA_FAILED",
  "CAPTCHA_PAUSED",
  "CAPTCHA_STRATEGY_DISABLED",
  "CAPTCHA_SOLVER_UNAVAILABLE",
  "MANUAL_UNAVAILABLE",
  "CAPTCHA_MAX_ATTEMPTS"
]);
var TRANSIENT_ERR_CODES = /* @__PURE__ */ new Set(["PERMIT_NETWORK_ERROR", "PAGE_FETCH_FAILED", "PROXY_NETWORK_ERROR", "PROXY_UNAVAILABLE", "TIMEOUT"]);
var RATE_LIMIT_ERR_CODES = /* @__PURE__ */ new Set(["RATE_LIMITED", "RATE_LIMIT", "TOO_MANY_REQUESTS", "RATE_LIMIT_EXCEEDED"]);
var BUSINESS_CODES = /* @__PURE__ */ new Set([
  "BAD_ROOM",
  "ROOM_INVALID",
  "ROOM_NOT_FOUND",
  "ROOM_FULL",
  "ROOM_CLOSED",
  "ROOM_DISABLED",
  "ROUND_CHANGED",
  "ROUND_MISMATCH",
  "ROUND_CLOSED",
  "ROUND_ENDED",
  "ROUND_NOT_OPEN",
  "ROUND_AWAITING_VRF",
  "INVALID_ROUND",
  "DAILY_LIMIT",
  "DAILY_ROUND_LIMIT",
  "DAILY_LIMIT_REACHED",
  "LIMIT_REACHED",
  "ALREADY_JOINED",
  "ALREADY_ENTERED",
  "ALREADY_PLAYED",
  "NOT_OPEN",
  "NOT_STARTED",
  "NOT_ELIGIBLE_ROUND",
  // 本地 validatePermit / 登录竞态 / 配置类(FatrisError)
  "PERMIT_ROUND_MISMATCH",
  "PERMIT_EXPIRED",
  "PERMIT_INVALID",
  "PERMIT_BINDING_MISMATCH",
  "CHALLENGE_EXPIRED",
  "BAD_LOGIN_SIGNATURE",
  "INVALID_SIGNATURE",
  "CHALLENGE_RESPONSE_INVALID",
  "SESSION_EXPIRED",
  "session_expired",
  "SESSION_RESPONSE_INVALID",
  "SIGNATURE_INVALID",
  "SIGN_FAILED",
  "USER_CANCELLED",
  "WALLET_REQUIRED",
  "WALLET_ADDRESS_MISMATCH",
  "PROFILE_INVALID",
  "ROUND_REQUIRED",
  "PERMIT_RESPONSE_INVALID",
  "PERMIT_PATH_NOT_ALLOWED",
  "PERMIT_BASE_URL_REQUIRED",
  "PERMIT_TRANSPORT_REQUIRED",
  "CHALLENGE_RESPONSE_INVALID",
  // 2026-12-26 真实观测: FStar 许可 API 在 Node 最小请求头通道返回 403 {"error":"CLIENT_FORBIDDEN","message":"请通过官方 DApp 浏览器页面参与"}；
  // 受管浏览器页面上下文通道正常签发(fatris.fans/fstar/)。属「客户端通道要求」，不是钱包/IP 封禁证据 → BUSINESS。
  "CLIENT_FORBIDDEN"
]);
var WALLET_REJECT_ERR_CODES = /* @__PURE__ */ new Set(["WALLET_REJECTED", "WALLET_BANNED", "WALLET_BLOCKED", "WALLET_RESTRICTED", "WALLET_SUSPENDED", "ACCOUNT_BANNED", "ACCOUNT_SUSPENDED"]);
function classifyPermitOutcome({ status = 0, body = null, errorCode = null, networkError = false } = {}) {
  if (networkError) return { kind: OUTCOME.NETWORK, status: 0, code: null };
  const bodyIsObject = body !== null && typeof body === "object" && !Array.isArray(body);
  const code = errorCode || (bodyIsObject && typeof body.error === "string" ? body.error : null);
  if (status >= 200 && status < 300) return { kind: OUTCOME.SUCCESS, status, code: null };
  const isHtml = typeof body === "string" && /<html|<!doctype|<body|<title|nginx/i.test(body);
  if (status === 403 && (!bodyIsObject || isHtml) && !code) return { kind: OUTCOME.NGINX_403, status, code: null };
  if (code === "CAPTCHA_REQUIRED") return { kind: OUTCOME.CAPTCHA_REQUIRED, status, code };
  if (code === "CAPTCHA_FAILED") return { kind: OUTCOME.CAPTCHA_FAILED, status, code };
  if (status >= 500) return { kind: OUTCOME.TRANSIENT, status, code };
  if (status === 429 || code && RATE_LIMIT_ERR_CODES.has(code)) return { kind: OUTCOME.RATE_LIMITED, status, code };
  if (status === 403 && code && /CAPTCHA/i.test(code)) return { kind: OUTCOME.CAPTCHA_REQUIRED, status, code };
  if (code && WALLET_REJECT_ERR_CODES.has(code)) return { kind: OUTCOME.WALLET_REJECTED, status, code };
  if (code && BUSINESS_CODES.has(code)) return { kind: OUTCOME.BUSINESS, status, code };
  return { kind: OUTCOME.APP_ERROR, status, code: code || null };
}
function classifyPermitError(err2) {
  if (!err2) return { kind: OUTCOME.NETWORK, status: 0, code: null };
  const code = String(err2.code || "");
  const status = Number(err2.status || 0);
  if (CAPTCHA_ERR_CODES.has(code)) return { kind: OUTCOME.CAPTCHA_REQUIRED, status: status || 403, code };
  if (TRANSIENT_ERR_CODES.has(code) || err2.code === "NETWORK_ERROR") return { kind: OUTCOME.NETWORK, status, code: code || null };
  if (/^HTTP_5\d\d$/.test(code) || status >= 500) return { kind: OUTCOME.TRANSIENT, status, code: code || null };
  if (status === 429 || RATE_LIMIT_ERR_CODES.has(code)) return { kind: OUTCOME.RATE_LIMITED, status: status || 429, code: code || null };
  if (status === 403 && /^HTTP_\d+$/.test(code)) return { kind: OUTCOME.NGINX_403, status, code: "HTTP_403" };
  if (WALLET_REJECT_ERR_CODES.has(code)) return { kind: OUTCOME.WALLET_REJECTED, status, code };
  if (BUSINESS_CODES.has(code)) return { kind: OUTCOME.BUSINESS, status, code };
  if (status === 403) return { kind: OUTCOME.APP_ERROR, status, code: code || null };
  if (status === 401 || status === 400 || status === 404 || status === 409) return { kind: OUTCOME.APP_ERROR, status, code: code || null };
  if (/^(PERMIT_|SESSION_|CHALLENGE_|SIGN|WALLET_|PAGE_|ROOM_)/.test(code) && !status) return { kind: OUTCOME.BUSINESS, status, code };
  if (/^HTTP_4\d\d$/.test(code)) return { kind: OUTCOME.APP_ERROR, status, code };
  return { kind: OUTCOME.NETWORK, status, code: code || null };
}
function uniq(arr) {
  return [...new Set(arr)];
}
function lc(s) {
  return String(s || "").toLowerCase();
}
var BanAttributor = class {
  constructor({
    windowMs = 15 * 60 * 1e3,
    minWalletsForIpBan = 2,
    minProxiesForWalletBan = 2,
    maxEvents = 4e3,
    now = () => Date.now()
  } = {}) {
    this.windowMs = Math.max(1e3, Number(windowMs) || 15 * 60 * 1e3);
    this.minWalletsForIpBan = Math.max(2, Math.floor(Number(minWalletsForIpBan) || 2));
    this.minProxiesForWalletBan = Math.max(2, Math.floor(Number(minProxiesForWalletBan) || 2));
    this.maxEvents = Math.max(100, Math.floor(Number(maxEvents) || 4e3));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.events = [];
    this.evaluations = 0;
  }
  record(evt = {}) {
    const e = {
      ts: Number.isFinite(Number(evt.ts)) ? Number(evt.ts) : this.now(),
      wallet: lc(evt.wallet),
      proxyId: evt.proxyId ? String(evt.proxyId) : null,
      channel: evt.channel ? String(evt.channel) : "v9",
      kind: String(evt.kind || OUTCOME.NETWORK),
      code: evt.code ? String(evt.code).slice(0, 80) : null,
      status: Number(evt.status) || 0,
      detail: evt.detail ? String(evt.detail).slice(0, 300) : null
    };
    this.events.push(e);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    return e;
  }
  /** Events newer than `now - windowMs` (and never in the future beyond a small skew). */
  recent(now = this.now(), windowMs = this.windowMs) {
    return this.events.filter((e) => now - e.ts <= windowMs && e.ts <= now + 5e3);
  }
  /**
   * Run all attribution rules over the recent evidence window.
   * Returns { chained: [...], ipBans: [...], walletBans: [...], captchaCooldowns: [...], verdicts: [...] }
   */
  evaluate({ now = this.now(), windowMs = this.windowMs } = {}) {
    this.evaluations++;
    const evs = this.recent(now, windowMs);
    const ipBans = [];
    const walletBans = [];
    const captchaCooldowns = [];
    const verdicts = [];
    const seenIp = /* @__PURE__ */ new Set();
    const byProxy = /* @__PURE__ */ new Map();
    for (const e of evs) {
      if (!e.proxyId) continue;
      if (!byProxy.has(e.proxyId)) byProxy.set(e.proxyId, []);
      byProxy.get(e.proxyId).push(e);
    }
    for (const [proxyId, list] of byProxy) {
      const nginx = list.filter((e) => e.kind === OUTCOME.NGINX_403);
      if (nginx.length) {
        const v = {
          scope: "ip",
          proxyId,
          reason: "nginx403",
          confidence: "high",
          wallets: uniq(nginx.map((e) => e.wallet).filter(Boolean)),
          evidence: nginx.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status, code: e.code })),
          decidedAt: now
        };
        ipBans.push(v);
        verdicts.push(v);
        seenIp.add(proxyId);
      }
    }
    for (const [proxyId, list] of byProxy) {
      if (seenIp.has(proxyId)) continue;
      const bad = list.filter((e) => IP_FAIL_KINDS.has(e.kind) && e.wallet);
      const badWallets = uniq(bad.map((e) => e.wallet));
      if (badWallets.length < this.minWalletsForIpBan) continue;
      const recovered = badWallets.some((w) => {
        const firstBad = Math.min(...bad.filter((e) => e.wallet === w).map((e) => e.ts));
        return evs.some((e) => e.wallet === w && e.kind === OUTCOME.SUCCESS && e.proxyId && e.proxyId !== proxyId && e.ts >= firstBad);
      });
      if (!recovered) continue;
      const v = {
        scope: "ip",
        proxyId,
        reason: "multi-wallet-failure+recovery-on-clean-proxy",
        confidence: "high",
        wallets: badWallets,
        evidence: bad.slice(0, 8).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status, code: e.code })),
        decidedAt: now
      };
      ipBans.push(v);
      verdicts.push(v);
      seenIp.add(proxyId);
    }
    const proxiesWithSuccess = /* @__PURE__ */ new Map();
    for (const e of evs) {
      if (e.kind !== OUTCOME.SUCCESS || !e.proxyId || !e.wallet) continue;
      if (!proxiesWithSuccess.has(e.proxyId)) proxiesWithSuccess.set(e.proxyId, /* @__PURE__ */ new Set());
      proxiesWithSuccess.get(e.proxyId).add(e.wallet);
    }
    const byWallet = /* @__PURE__ */ new Map();
    for (const e of evs) {
      if (!e.wallet) continue;
      if (!byWallet.has(e.wallet)) byWallet.set(e.wallet, []);
      byWallet.get(e.wallet).push(e);
    }
    for (const [wallet, list] of byWallet) {
      const failEvs = list.filter((e) => WALLET_EVIDENCE_KINDS.has(e.kind) && e.proxyId && !seenIp.has(e.proxyId));
      if (!failEvs.length) continue;
      const firstFail = Math.min(...failEvs.map((e) => e.ts));
      if (list.some((e) => e.kind === OUTCOME.SUCCESS && e.ts >= firstFail)) continue;
      const cleanProxies = uniq(failEvs.filter((e) => {
        const winners = proxiesWithSuccess.get(e.proxyId);
        return winners && [...winners].some((w) => w !== wallet);
      }).map((e) => e.proxyId));
      if (cleanProxies.length < this.minProxiesForWalletBan) continue;
      const v = {
        scope: "wallet",
        wallet,
        reason: "rejected-on-multiple-clean-proxies-others-ok",
        confidence: "high",
        proxies: cleanProxies,
        evidence: failEvs.filter((e) => cleanProxies.includes(e.proxyId)).slice(0, 8).map((e) => ({ ts: e.ts, proxyId: e.proxyId, kind: e.kind, status: e.status, code: e.code })),
        decidedAt: now
      };
      walletBans.push(v);
      verdicts.push(v);
    }
    const rateLimitCooldowns = [];
    for (const [proxyId, list] of byProxy) {
      const caps = list.filter((e) => CAPTCHA_KINDS.has(e.kind));
      if (caps.length) {
        captchaCooldowns.push({
          scope: "captcha",
          proxyId,
          action: "cooldown_proxy",
          wallets: uniq(caps.map((e) => e.wallet).filter(Boolean)),
          count: caps.length,
          evidence: caps.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind })),
          decidedAt: now
        });
      }
      const rl = list.filter((e) => e.kind === OUTCOME.RATE_LIMITED);
      if (rl.length) {
        rateLimitCooldowns.push({
          scope: "rate_limit",
          proxyId,
          action: "cooldown_proxy",
          wallets: uniq(rl.map((e) => e.wallet).filter(Boolean)),
          count: rl.length,
          evidence: rl.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status })),
          decidedAt: now
        });
      }
    }
    const verdictKeys = verdicts.map(verdictKey);
    return { now, windowMs, ipBans, walletBans, captchaCooldowns, rateLimitCooldowns, verdicts, verdictKeys, evaluatedEvents: evs.length };
  }
};
function verdictKey(v) {
  if (!v) return "";
  if (v.scope === "ip") return `ip|${v.proxyId}|${v.reason}`;
  if (v.scope === "wallet") return `wallet|${v.wallet}|${v.reason}`;
  if (v.scope === "captcha") return `captcha|${v.proxyId}`;
  return `${v.scope}|${v.reason || ""}`;
}
function describeVerdict(v) {
  if (!v) return "";
  if (v.scope === "ip") return `IP 封禁/限频 代理=${v.proxyId} 原因=${v.reason} 置信度=${v.confidence} 涉及钱包=${(v.wallets || []).length} 证据=${JSON.stringify(v.evidence || [])}`;
  if (v.scope === "wallet") return `钱包受限 钱包=${String(v.wallet).slice(0, 10)}… 原因=${v.reason} 置信度=${v.confidence} 干净代理=${(v.proxies || []).join(",")} 证据=${JSON.stringify(v.evidence || [])}`;
  return JSON.stringify(v);
}

// src/v9/ops/affinity.mjs
var lc2 = (s) => String(s || "").toLowerCase();
function normalizeRpcNode(node, regionMap = {}) {
  if (!node) return null;
  if (typeof node === "string") return { url: node, region: regionMap[node] || null, latencyMs: Number.POSITIVE_INFINITY };
  const url = String(node.url || "");
  if (!url) return null;
  const region = node.region !== void 0 && node.region !== null && node.region !== "" ? String(node.region).trim().toLowerCase() : regionMap[url] ? String(regionMap[url]).trim().toLowerCase() : null;
  const lat = Number(node.latencyMs ?? node.latency);
  return { url, region, latencyMs: Number.isFinite(lat) && lat >= 0 ? lat : Number.POSITIVE_INFINITY };
}
var AffinityScheduler = class {
  /**
   * @param {object} opts
   * @param {import('./proxy-pool.mjs').ProxyPool} opts.pool
   * @param {Array} [opts.rpcNodes]  [{url, region?, latencyMs?}] or url strings
   * @param {object} [opts.regionRpcMap]  url -> region
   * @param {Function} [opts.now]
   */
  constructor({ pool, rpcNodes = [], regionRpcMap = {}, now = () => Date.now(), speedFirst = true } = {}) {
    if (!pool) throw new Error("AffinityScheduler 需要 ProxyPool");
    this.pool = pool;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.regionRpcMap = regionRpcMap || {};
    this.nodes = rpcNodes.map((n) => normalizeRpcNode(n, this.regionRpcMap)).filter(Boolean);
    this.speedFirst = speedFirst !== false;
    this.bindings = /* @__PURE__ */ new Map();
    this.stats = { binds: 0, rebinds: 0, releases: 0, rpcAssignments: 0, rpcUnmatched: 0 };
  }
  setRpcNodes(nodes) {
    this.nodes = (nodes || []).map((n) => normalizeRpcNode(n, this.regionRpcMap)).filter(Boolean);
    return this;
  }
  /** Update latency measurements for a node (e.g. from node pool probes). */
  updateNodeLatency(url, latencyMs) {
    const n = this.nodes.find((x) => x.url === url);
    if (n && Number.isFinite(Number(latencyMs))) n.latencyMs = Number(latencyMs);
  }
  proxyOf(wallet) {
    const b = this.bindings.get(lc2(wallet));
    return b ? b.proxyId : null;
  }
  binding(wallet) {
    return this.bindings.get(lc2(wallet)) || null;
  }
  _effectiveLatency(p) {
    const lat = Number(p && p.latencyMs);
    if (Number.isFinite(lat) && lat > 0) return lat;
    return 6e4;
  }
  _candidates(exclude = []) {
    const ex = new Set((exclude || []).map(String));
    const boundCount = /* @__PURE__ */ new Map();
    for (const b of this.bindings.values()) boundCount.set(b.proxyId, (boundCount.get(b.proxyId) || 0) + 1);
    return this.pool.list().filter((p) => this.pool.isUsable(p.id) && !ex.has(p.id)).sort((a, b) => {
      if (this.speedFirst) {
        const la = this._effectiveLatency(a), lb = this._effectiveLatency(b);
        if (lb !== la) return la - lb;
        const ba2 = boundCount.get(a.id) || 0, bb2 = boundCount.get(b.id) || 0;
        if (ba2 !== bb2) return ba2 - bb2;
        const ra2 = this.pool.remaining(a.id), rb2 = this.pool.remaining(b.id);
        if (rb2 !== ra2) return rb2 - ra2;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      }
      const ra = this.pool.remaining(a.id), rb = this.pool.remaining(b.id);
      if (rb !== ra) return rb - ra;
      const ba = boundCount.get(a.id) || 0, bb = boundCount.get(b.id) || 0;
      if (ba !== bb) return ba - bb;
      if ((a.latencyMs || 0) !== (b.latencyMs || 0)) return (a.latencyMs || 0) - (b.latencyMs || 0);
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
  /**
   * Bind (or return the sticky binding of) a wallet to a usable proxy.
   * Returns proxyId or null when no usable proxy has capacity (caller must queue).
   */
  bindWallet(wallet, { exclude = [] } = {}) {
    const w = lc2(wallet);
    const cur = this.bindings.get(w);
    if (cur && this.pool.isUsable(cur.proxyId) && !(exclude || []).map(String).includes(cur.proxyId)) {
      return cur.proxyId;
    }
    if (cur) this.bindings.delete(w);
    const cands = this._candidates(exclude);
    if (!cands.length) return null;
    const chosen = cands[0];
    this.bindings.set(w, { proxyId: chosen.id, boundAt: this.now(), boundCount: 1 });
    this.stats.binds++;
    return chosen.id;
  }
  /** Drop the current binding and pick a new proxy (excluding the given ones). */
  rebindWallet(wallet, { exclude = [] } = {}) {
    const w = lc2(wallet);
    const prev = this.bindings.get(w);
    this.bindings.delete(w);
    const next = this.bindWallet(w, { exclude });
    if (next) this.stats.rebinds++;
    return next;
  }
  releaseWallet(wallet) {
    if (this.bindings.delete(lc2(wallet))) this.stats.releases++;
  }
  /** v1.13.0: restore persisted wallet→proxy bindings (restart 后保持同一钱包同一出口，不重新洗牌). */
  restoreBindings(map) {
    let n = 0;
    for (const [w, pid] of Object.entries(map || {})) {
      if (w && pid && this.pool.has(pid)) {
        this.bindings.set(lc2(w), { proxyId: String(pid), boundAt: this.now(), boundCount: 1, restored: true });
        n++;
      }
    }
    return n;
  }
  /** v1.13.0: explicit bind (provisioning / migration). Returns true when the proxy exists. */
  forceBind(wallet, proxyId) {
    if (!wallet || !proxyId || !this.pool.has(proxyId)) return false;
    const prev = this.bindings.get(lc2(wallet));
    this.bindings.set(lc2(wallet), { proxyId, boundAt: this.now(), boundCount: prev && prev.proxyId === proxyId ? prev.boundCount || 1 : 1 });
    if (prev && prev.proxyId !== proxyId) this.stats.rebinds++;
    return true;
  }
  /** Serializable wallet→proxy map for persistence (no credentials). */
  exportBindings() {
    const out = {};
    for (const [w, b] of this.bindings) out[w] = b.proxyId;
    return out;
  }
  walletsOnProxy(proxyId) {
    const out = [];
    for (const [w, b] of this.bindings) if (b.proxyId === proxyId) out.push(w);
    return out;
  }
  /**
   * Pick the RPC node for a proxy: same-region first (lowest latency), region-neutral nodes allowed,
   * nodes explicitly labelled with a DIFFERENT region are never used. Banned proxies get no RPC.
   */
  rpcFor(proxyId) {
    const proxy = this.pool.get(proxyId);
    if (!proxy || proxy.banned) return null;
    let cands = this.nodes.filter((n) => n.region === null || proxy.region === null || n.region === proxy.region);
    if (proxy.rpcNodes && proxy.rpcNodes.length) {
      cands = cands.filter((n) => proxy.rpcNodes.includes(n.url));
    }
    if (!cands.length) {
      this.stats.rpcUnmatched++;
      return null;
    }
    if (proxy.region) {
      const sameRegion = cands.filter((n) => n.region === proxy.region);
      if (sameRegion.length) cands = sameRegion;
    }
    let best = null;
    for (const n of cands) {
      if (!best || n.latencyMs < best.latencyMs || n.latencyMs === best.latencyMs && n.url < best.url) best = n;
    }
    this.stats.rpcAssignments++;
    return best;
  }
  /** Complete context for a wallet: proxy egress + matched RPC node (null when not configured). */
  walletContext(wallet, opts = {}) {
    const proxyId = this.bindWallet(wallet, opts);
    if (!proxyId) return { wallet: lc2(wallet), proxyId: null, proxyLabel: null, proxyType: null, proxyRegion: null, rpc: null };
    const p = this.pool.get(proxyId);
    return {
      wallet: lc2(wallet),
      proxyId,
      proxyLabel: p.label,
      proxyType: p.type,
      proxyRegion: p.region,
      rpc: this.rpcFor(proxyId)
    };
  }
  snapshot() {
    return {
      bindings: [...this.bindings.entries()].map(([wallet, b]) => ({ wallet, proxyId: b.proxyId, boundAt: b.boundAt })),
      stats: { ...this.stats },
      nodes: this.nodes.map((n) => ({ url: n.url, region: n.region, latencyMs: Number.isFinite(n.latencyMs) ? n.latencyMs : null }))
    };
  }
};

// src/v9/ops/silent-failure.mjs
var SILENT_KINDS = Object.freeze({
  OK: "ok",
  EMPTY_RESULT: "empty-result",
  MALFORMED_RESULT: "malformed-result",
  RATE_LIMIT_AS_SUCCESS: "rate-limit-as-success",
  RECEIPT_MISSING: "receipt-missing",
  RECEIPT_STATUS_ZERO: "receipt-status-zero",
  NONCE_NOT_ADVANCED: "nonce-not-advanced",
  STATE_STALE: "state-stale",
  STATE_MISMATCH: "state-mismatch",
  TX_HASH_MISMATCH: "tx-hash-mismatch"
});
var RESULT_REQUIRED = /* @__PURE__ */ new Set([
  "eth_blockNumber",
  "eth_chainId",
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getCode",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_sendRawTransaction",
  "eth_getBlockByNumber",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_maxPriorityFeePerGas"
]);
var HEX_REQUIRED = /* @__PURE__ */ new Set(["eth_blockNumber", "eth_gasPrice", "eth_estimateGas", "eth_maxPriorityFeePerGas"]);
function classifyRpcOutcome({ method, result, error = null, httpStatus = 200 } = {}) {
  const m = String(method || "");
  if (error) return { silent: false, ok: false, kind: "rpc-error", detail: String(error.message || error.code || "").slice(0, 160) };
  if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) return { silent: false, ok: false, kind: "http-error", detail: "HTTP " + httpStatus };
  if (result === void 0) return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "result 缺失" };
  if (result === null) {
    if (m === "eth_getTransactionReceipt" || m === "eth_getTransactionByHash" || m === "eth_getBlockByNumber") {
      return { silent: false, ok: false, kind: "not-found", detail: "null" };
    }
    if (RESULT_REQUIRED.has(m)) return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "result=null" };
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  if (typeof result === "string") {
    const s = result.trim();
    if (/rate.?limit|too many requests|over rate/i.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.RATE_LIMIT_AS_SUCCESS, detail: s.slice(0, 120) };
    if (s === "") return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "empty string" };
    if (m === "eth_sendRawTransaction") {
      if (!/^0x[0-9a-fA-F]{64}$/.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: "tx hash 格式异常: " + s.slice(0, 40) };
      return { silent: false, ok: true, kind: SILENT_KINDS.OK };
    }
    if (s === "0x" && (m === "eth_call" || m === "eth_blockNumber" || m === "eth_getBalance" || m === "eth_getTransactionCount" || m === "eth_getCode" || m === "eth_chainId" || m === "eth_estimateGas" || m === "eth_gasPrice")) {
      return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "0x" };
    }
    if (HEX_REQUIRED.has(m) && !/^0x[0-9a-fA-F]+$/.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: s.slice(0, 60) };
    if (m === "eth_chainId" && s === "0x0") return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "chainId=0x0" };
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  if (typeof result === "object") {
    const msg = String(result && result.error && result.error.message || result && result.message || "");
    if (result && result.error || /rate.?limit|too many requests/i.test(msg)) {
      return { silent: true, ok: false, kind: SILENT_KINDS.RATE_LIMIT_AS_SUCCESS, detail: msg.slice(0, 120) };
    }
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  return { silent: false, ok: true, kind: SILENT_KINDS.OK };
}
var SilentFailureTracker = class {
  constructor({ threshold = 2, cooldownMs = 6e4, now = () => Date.now() } = {}) {
    this.threshold = Math.max(1, Math.floor(Number(threshold) || 2));
    this.cooldownMs = Math.max(1e3, Number(cooldownMs) || 6e4);
    this.now = typeof now === "function" ? now : () => Date.now();
    this.nodes = /* @__PURE__ */ new Map();
  }
  _rec(nodeId) {
    const id = String(nodeId || "unknown");
    if (!this.nodes.has(id)) {
      this.nodes.set(id, { nodeId: id, total: 0, streak: 0, successes: 0, cooldownUntil: 0, cooldownCount: 0, byKind: {}, last: null });
    }
    return this.nodes.get(id);
  }
  report(nodeId, kind, detail = "") {
    const rec = this._rec(nodeId);
    const now = this.now();
    rec.total++;
    rec.streak++;
    rec.byKind[kind] = (rec.byKind[kind] || 0) + 1;
    rec.last = { kind, detail: String(detail || "").slice(0, 200), at: now };
    if (rec.streak >= this.threshold) {
      rec.cooldownUntil = Math.max(rec.cooldownUntil, now + this.cooldownMs);
      rec.cooldownCount++;
      rec.streak = 0;
    }
    return rec;
  }
  success(nodeId) {
    const rec = this._rec(nodeId);
    rec.streak = 0;
    rec.successes++;
    return rec;
  }
  isCooling(nodeId) {
    const rec = this.nodes.get(String(nodeId || "unknown"));
    return Boolean(rec && rec.cooldownUntil > this.now());
  }
  cooldownLeft(nodeId) {
    const rec = this.nodes.get(String(nodeId || "unknown"));
    return rec ? Math.max(0, rec.cooldownUntil - this.now()) : 0;
  }
  score(nodeId) {
    const rec = this.nodes.get(String(nodeId || "unknown"));
    if (!rec) return 0;
    return rec.total - rec.successes * 0.1;
  }
  stats() {
    return [...this.nodes.values()].map((r) => ({ ...r, byKind: { ...r.byKind }, last: r.last ? { ...r.last } : null }));
  }
};
function defaultEqual(a, b) {
  const norm = (v) => {
    if (v === null || v === void 0) return String(v);
    if (typeof v === "bigint") return "b:" + v.toString();
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return typeof v + ":" + String(v);
    if (Array.isArray(v) || typeof v === "object" && typeof v.length === "number") return "[" + Array.from(v, norm).join(",") + "]";
    if (typeof v === "object") {
      try {
        return JSON.stringify(v, (k, x) => typeof x === "bigint" ? "b:" + x.toString() : x);
      } catch {
        return String(v);
      }
    }
    return String(v);
  };
  return norm(a) === norm(b);
}
async function crossCheckRead({ primary, secondary, equal = defaultEqual, label = null } = {}) {
  if (typeof primary !== "function") throw new Error("crossCheckRead 需要 primary()");
  let a;
  try {
    a = await primary();
  } catch (e) {
    return { ok: false, kind: "primary-error", label, error: String(e && e.message || e) };
  }
  if (typeof secondary !== "function") return { ok: true, value: a, crossChecked: false, label };
  let b;
  try {
    b = await secondary();
  } catch (e) {
    return { ok: true, value: a, crossChecked: false, label, secondaryError: String(e && e.message || e).slice(0, 160) };
  }
  if (!equal(a, b)) return { ok: false, kind: SILENT_KINDS.STATE_MISMATCH, label, primary: a, secondary: b };
  return { ok: true, value: a, crossChecked: true, label };
}
function normalizeReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") return null;
  const status = typeof receipt.status === "string" ? parseInt(receipt.status, 16) : Number(receipt.status);
  const blockNumber = typeof receipt.blockNumber === "string" ? parseInt(receipt.blockNumber, 16) : Number(receipt.blockNumber);
  const gasUsed = receipt.gasUsed !== void 0 ? BigInt(receipt.gasUsed) : null;
  const priceRaw = receipt.effectiveGasPrice !== void 0 && receipt.effectiveGasPrice !== null ? receipt.effectiveGasPrice : receipt.gasPrice;
  const effectiveGasPrice = priceRaw !== void 0 && priceRaw !== null ? BigInt(priceRaw) : null;
  const txHash = receipt.transactionHash || receipt.hash || null;
  return { status: Number.isFinite(status) ? status : null, blockNumber: Number.isFinite(blockNumber) ? blockNumber : null, gasUsed, effectiveGasPrice, txHash };
}
function verifyReceipt(receipt, { expectedStatus = 1, expectTxHash = null } = {}) {
  const r = normalizeReceipt(receipt);
  if (!r) return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: "receipt 不存在" };
  if (r.status !== expectedStatus) return { ok: false, kind: SILENT_KINDS.RECEIPT_STATUS_ZERO, detail: `status=${r.status}`, receipt: r };
  if (!(r.blockNumber > 0)) return { ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: "blockNumber 无效", receipt: r };
  if (expectTxHash && r.txHash && String(r.txHash).toLowerCase() !== String(expectTxHash).toLowerCase()) {
    return { ok: false, kind: SILENT_KINDS.TX_HASH_MISMATCH, detail: `receipt=${r.txHash} expected=${expectTxHash}`, receipt: r };
  }
  return { ok: true, receipt: r };
}
async function verifyTransaction({
  txHash,
  getReceipt,
  getLatestNonce = null,
  expectedNonce = null,
  checkState = null,
  timeoutMs = 3e4,
  pollMs = 500,
  sleepFn = null
} = {}) {
  const sleep2 = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let lastReceipt = null;
  for (; ; ) {
    try {
      lastReceipt = await getReceipt(txHash);
    } catch {
      lastReceipt = null;
    }
    if (lastReceipt) break;
    if (Date.now() >= deadline) break;
    await sleep2(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  if (lastReceipt) {
    const v = verifyReceipt(lastReceipt, { expectedStatus: 1, expectTxHash: txHash });
    if (!v.ok) return { ok: false, kind: v.kind, detail: v.detail, receipt: v.receipt };
    if (typeof checkState === "function") {
      let stateOk = false;
      try {
        stateOk = Boolean(await checkState(v.receipt));
      } catch {
        stateOk = false;
      }
      if (!stateOk) return { ok: false, kind: SILENT_KINDS.STATE_MISMATCH, detail: "链上状态未按预期变化", receipt: v.receipt };
    }
    if (expectedNonce !== null && typeof getLatestNonce === "function") {
      try {
        const latest2 = Number(await getLatestNonce());
        if (Number.isFinite(latest2) && latest2 <= Number(expectedNonce)) {
          return { ok: false, kind: SILENT_KINDS.NONCE_NOT_ADVANCED, detail: `latest nonce=${latest2} <= ${expectedNonce}`, receipt: v.receipt };
        }
      } catch {
      }
    }
    return { ok: true, receipt: v.receipt };
  }
  let latest = null, pending = null;
  if (typeof getLatestNonce === "function") {
    try {
      latest = Number(await getLatestNonce());
    } catch {
      latest = null;
    }
  }
  if (expectedNonce !== null && latest !== null && Number.isFinite(latest) && latest > Number(expectedNonce)) {
    return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: "nonce 已推进但回执缺失(可能已上链, 需换节点按 txHash 核验, 不得重发)", nonceAdvanced: true };
  }
  return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: "等待回执超时", nonceAdvanced: false, latest, pending };
}
async function reconcilePendingTx({ txHash, nonce, getReceipt, getTransaction = null, getLatestNonce = null, getPendingNonce = null } = {}) {
  let receipt = null;
  try {
    receipt = await getReceipt(txHash);
  } catch {
    receipt = null;
  }
  if (receipt) {
    const v = verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: txHash });
    if (v.ok) return { status: "confirmed", receipt: v.receipt };
    if (v.kind === SILENT_KINDS.RECEIPT_STATUS_ZERO) return { status: "reverted", receipt: v.receipt };
    return { status: "unknown", receipt: v.receipt, detail: v.detail };
  }
  let latest = null, pending = null;
  if (typeof getLatestNonce === "function") {
    try {
      latest = Number(await getLatestNonce());
    } catch {
      latest = null;
    }
  }
  if (typeof getPendingNonce === "function") {
    try {
      pending = Number(await getPendingNonce());
    } catch {
      pending = null;
    }
  }
  const hasNonce = nonce !== null && nonce !== void 0 && Number.isFinite(Number(nonce));
  if (hasNonce) {
    if (latest !== null && Number.isFinite(latest) && latest > Number(nonce)) {
      return { status: "confirmed", receipt: null, detail: "latest nonce 已推进(回执可能被该节点隐藏)" };
    }
    if (pending !== null && Number.isFinite(pending) && pending > Number(nonce)) {
      if (typeof getTransaction === "function") {
        try {
          const t = await getTransaction(txHash);
          if (t) return { status: "pending", detail: `pending nonce=${pending} > ${nonce}` };
        } catch {
        }
        return { status: "pending", detail: `pending nonce=${pending} > ${nonce}(本节点查不到 tx, 可能在途或私有 mempool)` };
      }
      return { status: "pending", detail: `pending nonce=${pending} > ${nonce}` };
    }
    if (pending !== null && latest !== null && pending <= Number(nonce) && latest <= Number(nonce)) {
      if (typeof getTransaction === "function") {
        try {
          const t = await getTransaction(txHash);
          if (t) return { status: "pending", detail: "tx 在 mempool 中" };
        } catch {
        }
      }
      return { status: "dropped", detail: `链上无回执且 nonce 未推进(latest=${latest}, pending=${pending})` };
    }
    return { status: "unknown", latest, pending };
  }
  if (typeof getTransaction === "function") {
    try {
      const t = await getTransaction(txHash);
      if (t) return { status: "pending", detail: "tx 在 mempool 中" };
    } catch {
    }
  }
  return { status: "dropped", detail: "链上无回执且无 tx 记录(无 nonce 信息)" };
}
var PendingTxRegistry = class {
  constructor({ ttlMs = 10 * 60 * 1e3, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = /* @__PURE__ */ new Map();
  }
  prune() {
    const now = this.now();
    for (const [k, v] of this.map) if (now - v.at > this.ttlMs) this.map.delete(k);
  }
  has(key) {
    this.prune();
    return this.map.has(String(key));
  }
  get(key) {
    this.prune();
    return this.map.get(String(key)) || null;
  }
  begin(key, { hash = null, nonce = null, kind = null } = {}) {
    const k = String(key);
    this.prune();
    if (this.map.has(k)) return { existed: true, entry: this.map.get(k) };
    const entry = { key: k, hash, nonce, kind, at: this.now() };
    this.map.set(k, entry);
    return { existed: false, entry };
  }
  resolve(key) {
    this.map.delete(String(key));
  }
  size() {
    this.prune();
    return this.map.size;
  }
};

// src/v9/ops/sweep.mjs
var DEFAULT_SWEEP_TOKENS = Object.freeze(["USDT", "FTS", "FSTAR"]);
var DEFAULT_NATIVE_GAS_LIMIT = 21000n;
var DEFAULT_TOKEN_GAS_LIMIT = 65000n;
var lc3 = (s) => String(s || "").toLowerCase();
var isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
function sweepSafety({ wallet, target, whitelist = [], protectedAddresses = [] } = {}) {
  if (!isAddr(wallet)) return { ok: false, code: "WALLET_INVALID", message: "源钱包地址无效" };
  if (!isAddr(target)) return { ok: false, code: "TARGET_INVALID", message: "归集目标地址无效" };
  if (lc3(wallet) === lc3(target)) return { ok: false, code: "SELF_TARGET", message: "归集目标不能是钱包自身" };
  const prot = new Set((protectedAddresses || []).map(lc3).filter(Boolean));
  if (prot.has(lc3(wallet))) return { ok: false, code: "PROTECTED_SOURCE", message: "源钱包是主账户/列表账户(受保护)，严禁归集其资产" };
  const wl = (whitelist || []).map(lc3).filter(Boolean);
  if (wl.length && !wl.includes(lc3(target))) return { ok: false, code: "TARGET_NOT_WHITELISTED", message: "归集目标不在白名单内" };
  return { ok: true, code: "ok" };
}
function planNativeStep({
  nativeBalanceWei = 0n,
  gasPriceWei = 0n,
  gasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  dustWei = 0n,
  pendingTokenGasWei = 0n
} = {}) {
  const bal = BigInt(nativeBalanceWei);
  const selfReserve = BigInt(gasLimit) * BigInt(gasPriceWei) * BigInt(bufferPct) / 100n;
  const reserve = selfReserve + BigInt(pendingTokenGasWei || 0n);
  if (bal <= 0n) return { skip: true, reason: "zero", amount: 0n, gasReserveWei: reserve };
  if (bal <= reserve) return { skip: true, reason: "insufficient-for-gas-reserve", amount: 0n, gasReserveWei: reserve };
  const amount = bal - reserve;
  if (amount <= BigInt(dustWei || 0n)) return { skip: true, reason: "dust", amount, gasReserveWei: reserve };
  return { skip: false, reason: null, amount, gasReserveWei: reserve };
}
function planWalletSweep({
  address = null,
  nativeBalanceWei = 0n,
  tokenBalances = {},
  tokens = DEFAULT_SWEEP_TOKENS,
  gasPriceWei = 0n,
  tokenGasLimit = {},
  nativeGasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  dustWei = {},
  nativeDustWei = 0n,
  quoteToNative = null
} = {}) {
  const steps = [];
  const skipped = [];
  let tokenGasCostWei = 0n;
  const gp = BigInt(gasPriceWei || 0n);
  const buf = BigInt(bufferPct || 130);
  for (const token of tokens) {
    const bal = BigInt(tokenBalances[token] ?? 0n);
    if (bal <= 0n) {
      skipped.push({ asset: token, reason: "zero" });
      continue;
    }
    const gasLimit = BigInt(tokenGasLimit[token] ?? tokenGasLimit.default ?? DEFAULT_TOKEN_GAS_LIMIT);
    const gasCost = gasLimit * gp * buf / 100n;
    const dust = BigInt(dustWei[token] ?? 0n);
    if (dust > 0n && bal <= dust) {
      skipped.push({ asset: token, reason: "dust", amount: bal });
      continue;
    }
    if (typeof quoteToNative === "function") {
      let valued = null;
      try {
        valued = quoteToNative(token, bal);
      } catch {
        valued = null;
      }
      if (valued !== null && valued !== void 0 && BigInt(valued) > 0n && BigInt(valued) <= gasCost) {
        skipped.push({ asset: token, reason: "below-gas-cost", amount: bal, valueWei: BigInt(valued), gasCostWei: gasCost });
        continue;
      }
    }
    steps.push({ kind: "token", asset: token, amount: bal, gasLimit, gasReserveWei: gasCost });
    tokenGasCostWei += gasCost;
  }
  const native = planNativeStep({
    nativeBalanceWei,
    gasPriceWei: gp,
    gasLimit: nativeGasLimit,
    bufferPct,
    dustWei: nativeDustWei,
    pendingTokenGasWei: tokenGasCostWei
  });
  const selfNativeReserve = BigInt(nativeGasLimit) * gp * buf / 100n;
  let nativeStep = null;
  if (native.skip) skipped.push({ asset: "BNB", reason: native.reason, amount: native.amount, reserveWei: native.gasReserveWei });
  else {
    nativeStep = { kind: "native", asset: "BNB", amount: native.amount, gasLimit: BigInt(nativeGasLimit), gasReserveWei: selfNativeReserve };
    steps.push(nativeStep);
  }
  return {
    address,
    steps,
    skipped,
    tokenGasCostWei,
    nativeGasReserveWei: selfNativeReserve,
    reserveWei: selfNativeReserve + tokenGasCostWei,
    gasPriceWei: gp
  };
}
async function runWalletSweep({
  wallet,
  target,
  chain,
  tokens = DEFAULT_SWEEP_TOKENS,
  whitelist = [],
  protectedAddresses = [],
  dustWei = {},
  nativeDustWei = 0n,
  tokenGasLimit = {},
  nativeGasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  quoteToNative = null,
  maxAttempts = 3,
  onEvent = null
} = {}) {
  const emit = (ev, data) => {
    try {
      if (typeof onEvent === "function") onEvent(ev, Object.assign({ wallet }, data || {}));
    } catch {
    }
  };
  const safety = sweepSafety({ wallet, target, whitelist, protectedAddresses });
  if (!safety.ok) {
    emit("refused", safety);
    return { ok: false, status: "refused", reason: safety.code, message: safety.message, swept: [], skipped: [], gasSpentWei: 0n };
  }
  const w = String(wallet), t = String(target);
  const sleep2 = typeof chain.sleep === "function" ? chain.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const timeoutMs = Number(chain.receiptTimeoutMs) || 3e4;
  const pollMs = Number(chain.pollMs) || 250;
  const waitReceipt = async (hash) => {
    if (typeof chain.waitReceipt === "function") {
      try {
        return await chain.waitReceipt(hash);
      } catch {
        return null;
      }
    }
    const deadline = Date.now() + timeoutMs;
    for (; ; ) {
      let r = null;
      try {
        r = await chain.getReceipt(hash);
      } catch {
        r = null;
      }
      if (r) return r;
      if (Date.now() >= deadline) return null;
      await sleep2(pollMs);
    }
  };
  const failover = async (reason) => {
    if (typeof chain.failover === "function") {
      try {
        await chain.failover(reason);
      } catch {
      }
    }
  };
  const swept = [];
  const skipped = [];
  let gasSpentWei = 0n;
  const finish = async (step, hash, receipt, verifyFn) => {
    const v = verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: hash });
    void normalizeReceipt;
    if (!v.ok) {
      if (v.kind === SILENT_KINDS.RECEIPT_STATUS_ZERO) return { ok: false, hash, reverted: true, error: "reverted", receipt: v.receipt };
      await failover(v.kind);
      return { ok: false, hash, error: v.kind, receipt: v.receipt };
    }
    let stateOk = true;
    try {
      stateOk = verifyFn ? Boolean(await verifyFn(v.receipt)) : true;
    } catch {
      stateOk = false;
    }
    if (!stateOk) {
      await failover("state-not-verified");
      try {
        stateOk = verifyFn ? Boolean(await verifyFn(v.receipt)) : true;
      } catch {
        stateOk = false;
      }
    }
    if (!stateOk) return { ok: false, hash, error: "state-not-verified", receipt: v.receipt };
    return { ok: true, hash, receipt: v.receipt };
  };
  const executeStep = async (step, sendFn, verifyFn) => {
    let lastHash = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (lastHash) {
        let receipt = null;
        try {
          receipt = await chain.getReceipt(lastHash);
        } catch {
          receipt = null;
        }
        if (receipt) {
          const fin = await finish(step, lastHash, receipt, verifyFn);
          if (fin.ok || fin.reverted) return fin;
          lastErr = new Error(fin.error);
          continue;
        }
        if (typeof chain.getTransaction === "function") {
          let tx = null;
          try {
            tx = await chain.getTransaction(lastHash);
          } catch {
            tx = null;
          }
          if (tx) {
            return { ok: false, pending: true, hash: lastHash, error: "still-pending" };
          }
        }
        await failover("previous-tx-dropped");
      }
      try {
        const hash = await sendFn();
        if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(String(hash))) {
          lastErr = new Error("节点返回的 txHash 异常: " + String(hash).slice(0, 40));
          await failover("bad-hash");
          continue;
        }
        lastHash = hash;
        emit("sent", { asset: step.asset, hash, attempt });
        const receipt = await waitReceipt(hash);
        if (!receipt) {
          lastErr = new Error("等待回执超时: " + hash);
          await failover("receipt-missing");
          continue;
        }
        const fin = await finish(step, lastHash, receipt, verifyFn);
        if (fin.ok || fin.reverted) return fin;
        lastErr = new Error(fin.error);
        if (fin.error === "state-not-verified" || fin.error === SILENT_KINDS.RECEIPT_MISSING) return fin;
        await sleep2(Number(chain.retryDelayMs) || 50);
      } catch (e) {
        lastErr = e;
        emit("send-failed", { asset: step.asset, error: String(e && e.message || e).slice(0, 200), attempt });
        await failover("send-failed");
        await sleep2(Number(chain.retryDelayMs) || 50);
      }
    }
    return { ok: false, error: lastErr ? String(lastErr.message || lastErr) : "max-attempts" };
  };
  for (const token of tokens) {
    let bal = 0n;
    try {
      bal = BigInt(await chain.getTokenBalance(token, w));
    } catch (e) {
      skipped.push({ asset: token, reason: "balance-read-failed", error: String(e && e.message || e) });
      continue;
    }
    if (bal <= 0n) {
      skipped.push({ asset: token, reason: "zero" });
      continue;
    }
    const gasLimit = BigInt(tokenGasLimit[token] ?? tokenGasLimit.default ?? DEFAULT_TOKEN_GAS_LIMIT);
    let gasPrice2 = 0n;
    try {
      gasPrice2 = BigInt(await chain.getGasPrice());
    } catch {
      gasPrice2 = 0n;
    }
    const gasCost = gasLimit * gasPrice2 * BigInt(bufferPct) / 100n;
    const dust = BigInt(dustWei[token] ?? 0n);
    if (dust > 0n && bal <= dust) {
      skipped.push({ asset: token, reason: "dust", amount: bal });
      emit("skipped", { asset: token, reason: "dust", amount: bal });
      continue;
    }
    if (typeof quoteToNative === "function") {
      let valued = null;
      try {
        valued = quoteToNative(token, bal);
      } catch {
        valued = null;
      }
      if (valued !== null && valued !== void 0 && BigInt(valued) > 0n && BigInt(valued) <= gasCost) {
        skipped.push({ asset: token, reason: "below-gas-cost", amount: bal, valueWei: BigInt(valued), gasCostWei: gasCost });
        emit("skipped", { asset: token, reason: "below-gas-cost", amount: bal });
        continue;
      }
    }
    const step = { kind: "token", asset: token, amount: bal, gasLimit };
    const fin = await executeStep(
      step,
      () => chain.sendToken({ token, from: w, to: t, amount: bal, gasLimit }),
      async () => {
        const after = BigInt(await chain.getTokenBalance(token, w));
        return after < bal;
      }
    );
    if (fin.ok) {
      swept.push({ asset: token, kind: "token", amount: bal, hash: fin.hash, gasUsed: fin.receipt?.gasUsed ?? null });
      emit("swept", { asset: token, amount: bal, hash: fin.hash });
    } else {
      emit("failed", { asset: token, error: fin.error || "unknown", hash: fin.hash || null });
      return { ok: false, status: "failed", failedAsset: token, error: fin.error || "unknown", swept, skipped, gasSpentWei, pending: Boolean(fin.pending) };
    }
  }
  let nativeBal = 0n;
  try {
    nativeBal = BigInt(await chain.getNativeBalance(w));
  } catch (e) {
    return { ok: false, status: "failed", failedAsset: "BNB", error: "balance-read-failed: " + String(e && e.message || e), swept, skipped, gasSpentWei };
  }
  let gasPrice = 0n;
  try {
    gasPrice = BigInt(await chain.getGasPrice());
  } catch {
    gasPrice = 0n;
  }
  const native = planNativeStep({ nativeBalanceWei: nativeBal, gasPriceWei: gasPrice, gasLimit: nativeGasLimit, bufferPct, dustWei: nativeDustWei, pendingTokenGasWei: 0n });
  if (native.skip) {
    skipped.push({ asset: "BNB", reason: native.reason, amount: native.amount, reserveWei: native.gasReserveWei });
    emit("skipped", { asset: "BNB", reason: native.reason, amount: native.amount });
  } else {
    const amount = native.amount;
    const step = { kind: "native", asset: "BNB", amount, gasLimit: BigInt(nativeGasLimit) };
    const fin = await executeStep(
      step,
      () => chain.sendNative({ from: w, to: t, value: amount, gasLimit: BigInt(nativeGasLimit) }),
      async () => {
        const after = BigInt(await chain.getNativeBalance(w));
        return after < nativeBal && after <= native.gasReserveWei;
      }
    );
    if (fin.ok) {
      swept.push({ asset: "BNB", kind: "native", amount, hash: fin.hash, gasUsed: fin.receipt?.gasUsed ?? null, reserveWei: native.gasReserveWei });
      emit("swept", { asset: "BNB", amount, hash: fin.hash });
    } else {
      emit("failed", { asset: "BNB", error: fin.error || "unknown", hash: fin.hash || null });
      return { ok: false, status: "failed", failedAsset: "BNB", error: fin.error || "unknown", swept, skipped, gasSpentWei, pending: Boolean(fin.pending) };
    }
  }
  const status = swept.length ? "swept" : "empty";
  return { ok: true, status, swept, skipped, gasSpentWei };
}

// src/v9/ops/gas-policy.mjs
var import_ethers3 = require("ethers");
var GWEI = 1000000000n;
function toWei(gweiLike) {
  return (0, import_ethers3.parseUnits)(String(gweiLike), "gwei");
}
function fromWei(wei, decimals = 18) {
  return (0, import_ethers3.formatUnits)(BigInt(wei), decimals);
}
function clampGasPrice(wei, { minGwei = 0.01, maxGwei = 10 } = {}) {
  let v = BigInt(wei);
  const max2 = toWei(maxGwei);
  const min = toWei(minGwei);
  if (min > max2) return max2;
  if (v > max2) v = max2;
  if (v < min) v = min;
  return v;
}
function computeLegacyGasPrice({ baseGasPriceWei = null, fixedGwei = null, minGwei = 0.01, maxGwei = 10, mult = 1.25, accelerate = false, attempt = 1 } = {}) {
  let gp;
  if (fixedGwei !== null && fixedGwei !== void 0 && fixedGwei !== "" && Number(fixedGwei) > 0) {
    gp = toWei(fixedGwei);
  } else {
    const base = baseGasPriceWei !== null && baseGasPriceWei !== void 0 ? BigInt(baseGasPriceWei) : GWEI;
    gp = base * BigInt(Math.round(Number(mult) * 100)) / 100n;
  }
  if (accelerate && Number(attempt) > 1) gp = gp * 130n / 100n;
  return clampGasPrice(gp, { minGwei, maxGwei });
}
function computeEip1559Fees({ baseFeeWei = 0n, priorityFeeWei = null, priorityMaxGwei = 1.5, minGwei = 0.01, maxGwei = 10, mult = 1.25, fixedGwei = null, accelerate = false, attempt = 1 } = {}) {
  const prioMax = toWei(priorityMaxGwei);
  const bump = accelerate && Number(attempt) > 1 ? 130n : 100n;
  let prio = priorityFeeWei !== null && priorityFeeWei !== void 0 ? BigInt(priorityFeeWei) : toWei("0.5");
  prio = prio * bump / 100n;
  if (prio > prioMax) prio = prioMax;
  let maxFee = (BigInt(baseFeeWei || 0n) * 2n + prio) * BigInt(Math.round(Number(mult) * 100)) * bump / 10000n;
  if (maxFee === 0n) maxFee = GWEI;
  maxFee = clampGasPrice(maxFee, { minGwei, maxGwei });
  if (fixedGwei !== null && fixedGwei !== void 0 && fixedGwei !== "" && Number(fixedGwei) > 0) {
    const g = clampGasPrice(toWei(fixedGwei), { minGwei, maxGwei });
    maxFee = g;
    prio = g > prioMax ? prioMax : g;
  }
  if (prio > maxFee) prio = maxFee;
  return { maxFeePerGas: maxFee, maxPriorityFeePerGas: prio };
}
function computeGasLimit(estimate, { bufferPct = 105, cap = 8e5 } = {}) {
  const est = BigInt(estimate);
  let g = est * BigInt(Math.round(Number(bufferPct) || 105)) / 100n;
  if (g < est) g = est;
  const capB = BigInt(cap);
  if (capB > 0n && g > capB) g = capB;
  return g;
}
function txGasWei({ gasUsed, effectiveGasPrice }) {
  return BigInt(gasUsed || 0) * BigInt(effectiveGasPrice || 0);
}
function evaluateGasAlert({ spentTodayWei = 0n, dailyLimitWei = 0n, txGasWei: txWei = 0n, prevAvgTxWei = 0n, spikeFactor = 5 } = {}) {
  const reasons = [];
  const limit = BigInt(dailyLimitWei || 0);
  if (limit > 0n && BigInt(spentTodayWei || 0) >= limit) reasons.push("daily-limit-exceeded");
  const avg = BigInt(prevAvgTxWei || 0);
  const factor = BigInt(Math.max(1, Math.round(Number(spikeFactor) * 100)));
  if (avg > 0n && BigInt(txWei || 0) > avg * factor / 100n) reasons.push("spike");
  return { alert: reasons.length > 0, reasons };
}
function dayKeyCn(ts = Date.now()) {
  return new Date(Number(ts) + 8 * 3600 * 1e3).toISOString().slice(0, 10);
}
var GasLedger = class {
  constructor({ now = () => Date.now(), dayKeyFn = dayKeyCn } = {}) {
    this.now = typeof now === "function" ? now : () => Date.now();
    this.dayKeyFn = dayKeyFn;
    this.days = /* @__PURE__ */ new Map();
  }
  _day(day) {
    if (!this.days.has(day)) this.days.set(day, { wallets: /* @__PURE__ */ new Map(), totalGasUsed: 0n, totalWei: 0n });
    return this.days.get(day);
  }
  record({ address, gasUsed, effectiveGasPrice = 0n, at = null } = {}) {
    const ts = at === null || at === void 0 ? this.now() : Number(at);
    const day = this.dayKeyFn(ts);
    const d = this._day(day);
    const addr = String(address || "").toLowerCase();
    if (!d.wallets.has(addr)) d.wallets.set(addr, { txCount: 0, gasUsed: 0n, gasWei: 0n });
    const w = d.wallets.get(addr);
    const prevAvgTxWei = w.txCount > 0 ? w.gasWei / BigInt(w.txCount) : 0n;
    const used = BigInt(gasUsed || 0);
    const wei = used * BigInt(effectiveGasPrice || 0);
    w.txCount++;
    w.gasUsed += used;
    w.gasWei += wei;
    d.totalGasUsed += used;
    d.totalWei += wei;
    return {
      day,
      address: addr,
      txGasWei: wei,
      prevAvgTxWei,
      walletDay: { txCount: w.txCount, gasUsed: w.gasUsed, gasWei: w.gasWei },
      dayTotalWei: d.totalWei
    };
  }
  walletDay(address, day = null) {
    const k = day || this.dayKeyFn(this.now());
    const d = this.days.get(k);
    if (!d) return { txCount: 0, gasUsed: 0n, gasWei: 0n };
    return d.wallets.get(String(address || "").toLowerCase()) || { txCount: 0, gasUsed: 0n, gasWei: 0n };
  }
  dayTotals(day = null) {
    const k = day || this.dayKeyFn(this.now());
    const d = this.days.get(k);
    return d ? { totalGasUsed: d.totalGasUsed, totalWei: d.totalWei } : { totalGasUsed: 0n, totalWei: 0n };
  }
  toJSON() {
    const out = { version: 1, days: {} };
    for (const [day, d] of this.days) {
      const wallets = {};
      for (const [addr, w] of d.wallets) wallets[addr] = { txCount: w.txCount, gasUsed: w.gasUsed.toString(), gasWei: w.gasWei.toString() };
      out.days[day] = { wallets, totalGasUsed: d.totalGasUsed.toString(), totalWei: d.totalWei.toString() };
    }
    return out;
  }
  load(obj) {
    if (!obj || typeof obj !== "object" || !obj.days) return this;
    this.days = /* @__PURE__ */ new Map();
    for (const [day, d] of Object.entries(obj.days)) {
      const wallets = /* @__PURE__ */ new Map();
      for (const [addr, w] of Object.entries(d && d.wallets || {})) {
        wallets.set(addr, { txCount: Number(w.txCount) || 0, gasUsed: BigInt(w.gasUsed || 0), gasWei: BigInt(w.gasWei || 0) });
      }
      this.days.set(day, { wallets, totalGasUsed: BigInt(d.totalGasUsed || 0), totalWei: BigInt(d.totalWei || 0) });
    }
    return this;
  }
};

// src/v9/ops/proxy-transport.mjs
var import_node_net = __toESM(require("node:net"), 1);
var import_node_tls = __toESM(require("node:tls"), 1);
var import_node_http2 = __toESM(require("node:http"), 1);
var import_node_https2 = __toESM(require("node:https"), 1);
init_errors();
var PROXY_DEFAULT_PORTS2 = Object.freeze({ http: 80, https: 443, socks4: 1080, socks4a: 1080, socks5: 1080, socks5h: 1080 });
var PROXY_PROTOCOLS = Object.freeze(Object.keys(PROXY_DEFAULT_PORTS2));
function urlBool(v) {
  return ["1", "true", "yes", "on"].includes(String(v === void 0 || v === null ? "" : v).trim().toLowerCase());
}
function parseProxyEndpoint(raw) {
  let input = raw;
  let extra = {};
  if (raw && typeof raw === "object") {
    extra = raw;
    input = raw.url || raw.proxy || raw.server || "";
    if (input && typeof input === "object") input = input.url || input.server || "";
  }
  let u;
  try {
    u = new URL(String(input));
  } catch {
    throw new FatrisError("PROXY_URL_INVALID", "代理 URL 无效");
  }
  const protocol = u.protocol.replace(":", "").toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) throw new FatrisError("PROXY_URL_INVALID", `代理协议不受支持: ${protocol}（支持 ${PROXY_PROTOCOLS.join("/")}）`);
  if (!u.hostname) throw new FatrisError("PROXY_URL_INVALID", "代理 URL 缺少主机");
  const port = u.port ? Number(u.port) : PROXY_DEFAULT_PORTS2[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new FatrisError("PROXY_URL_INVALID", "代理端口无效");
  const username = u.username ? decodeURIComponent(u.username) : extra.username !== void 0 && extra.username !== null ? String(extra.username) : extra.user !== void 0 && extra.user !== null ? String(extra.user) : null;
  const password = u.password ? decodeURIComponent(u.password) : extra.password !== void 0 && extra.password !== null ? String(extra.password) : extra.pass !== void 0 && extra.pass !== null ? String(extra.pass) : null;
  const q = u.searchParams;
  const timeoutRaw = extra.timeoutMs ?? extra.timeout ?? q.get("timeoutMs") ?? q.get("timeout");
  const timeoutMs = Number(timeoutRaw);
  const tlsInsecure = urlBool(extra.tlsInsecure ?? extra.insecure ?? q.get("tlsInsecure") ?? q.get("insecure"));
  const sni = extra.sni ? String(extra.sni) : q.get("sni") || null;
  return {
    protocol,
    host: u.hostname,
    port,
    username,
    password,
    hasCredentials: Boolean(username !== null || password !== null),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : null,
    tlsInsecure,
    sni
  };
}
function proxyErr(message, code) {
  const e = new Error(message);
  e.code = code;
  e.proxyError = true;
  return e;
}
var SocketReader = class {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.ended = false;
    this.error = null;
    this._onData = (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this._flush();
    };
    this._onErr = (e) => {
      this.error = e;
      this._flush();
    };
    this._onClose = () => {
      this.ended = true;
      this._flush();
    };
    socket.on("data", this._onData);
    socket.on("error", this._onErr);
    socket.on("close", this._onClose);
  }
  _flush() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length >= w.n) {
        this.waiters.shift();
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        w.resolve(out);
      } else if (this.error) {
        this.waiters.shift();
        w.reject(this.error);
      } else if (this.ended) {
        this.waiters.shift();
        w.reject(proxyErr("代理连接已关闭", "ECONNRESET"));
      } else break;
    }
  }
  read(n) {
    if (this.buf.length >= n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return Promise.resolve(out);
    }
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.reject(proxyErr("代理连接已关闭", "ECONNRESET"));
    return new Promise((resolve, reject) => this.waiters.push({ n, resolve, reject }));
  }
  detach() {
    this.socket.removeListener("data", this._onData);
    this.socket.removeListener("error", this._onErr);
    this.socket.removeListener("close", this._onClose);
    if (this.buf.length) {
      try {
        this.socket.unshift(this.buf);
      } catch {
      }
    }
    this.buf = Buffer.alloc(0);
  }
};
function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = import_node_net.default.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(proxyErr(`连接代理超时 ${host}:${port}`, "ETIMEDOUT"));
    }, timeoutMs);
    sock.once("connect", () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}
async function socks5Connect({ proxyHost, proxyPort, username = null, password = null, host, port, timeoutMs = 15e3 }) {
  const sock = await connectTcp(proxyHost, proxyPort, timeoutMs);
  const reader = new SocketReader(sock);
  try {
    const methods = [0];
    if (username !== null || password !== null) methods.push(2);
    sock.write(Buffer.from([5, methods.length, ...methods]));
    const [ver, method] = await reader.read(2);
    if (ver !== 5) throw proxyErr("SOCKS5 握手版本错误", "PROXY_CONNECT_FAILED");
    if (method === 2) {
      const u = Buffer.from(String(username || ""), "utf8");
      const p = Buffer.from(String(password || ""), "utf8");
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      const [av, st] = await reader.read(2);
      if (av !== 1 || st !== 0) throw proxyErr("SOCKS5 用户名密码认证失败", "PROXY_AUTH_FAILED");
    } else if (method !== 0) {
      throw proxyErr("SOCKS5 代理不接受可用的认证方式", "PROXY_AUTH_FAILED");
    }
    const hb = Buffer.from(String(host), "utf8");
    const portBuf = Buffer.from([Number(port) >> 8 & 255, Number(port) & 255]);
    sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hb.length]), hb, portBuf]));
    const head = await reader.read(4);
    if (head[0] !== 5) throw proxyErr("SOCKS5 响应版本错误", "PROXY_CONNECT_FAILED");
    if (head[1] !== 0) throw proxyErr(`SOCKS5 CONNECT 失败 rep=${head[1]}`, "PROXY_CONNECT_FAILED");
    let len = 0;
    if (head[3] === 1) len = 4;
    else if (head[3] === 3) {
      const l = await reader.read(1);
      len = l[0];
    } else if (head[3] === 4) len = 16;
    else throw proxyErr("SOCKS5 响应地址类型错误", "PROXY_CONNECT_FAILED");
    if (len) await reader.read(len);
    await reader.read(2);
    reader.detach();
    return sock;
  } catch (e) {
    try {
      sock.destroy();
    } catch {
    }
    throw e;
  }
}
async function socks4Connect({ proxyHost, proxyPort, userId = null, host, port, timeoutMs = 15e3, useDomain = false }) {
  const sock = await connectTcp(proxyHost, proxyPort, timeoutMs);
  const reader = new SocketReader(sock);
  try {
    const portBuf = Buffer.from([Number(port) >> 8 & 255, Number(port) & 255]);
    const uid = Buffer.from(String(userId || ""), "utf8");
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host));
    let ipBuf = m ? Buffer.from(m.slice(1).map(Number)) : null;
    let domainPart = Buffer.alloc(0);
    if (!ipBuf || useDomain) {
      ipBuf = Buffer.from([0, 0, 0, 1]);
      domainPart = Buffer.concat([Buffer.from(String(host), "utf8"), Buffer.from([0])]);
    }
    sock.write(Buffer.concat([Buffer.from([4, 1]), portBuf, ipBuf, uid, Buffer.from([0]), domainPart]));
    const head = await reader.read(8);
    if (head[0] !== 0 && head[0] !== 4) throw proxyErr("SOCKS4 响应版本错误", "PROXY_CONNECT_FAILED");
    if (head[1] !== 90) {
      const code = head[1] === 92 || head[1] === 93 ? "PROXY_AUTH_FAILED" : "PROXY_CONNECT_FAILED";
      throw proxyErr(`SOCKS4 CONNECT 被拒绝 cd=0x${Number(head[1]).toString(16)}`, code);
    }
    reader.detach();
    return sock;
  } catch (e) {
    try {
      sock.destroy();
    } catch {
    }
    throw e;
  }
}
async function httpConnectTunnel({ proxy, host, port, timeoutMs = 15e3 }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}`, Connection: "keep-alive" };
    if (proxy.hasCredentials) headers["Proxy-Authorization"] = "Basic " + Buffer.from(`${proxy.username || ""}:${proxy.password || ""}`).toString("base64");
    const lib = proxy.protocol === "https" ? import_node_https2.default : import_node_http2.default;
    const opts = { host: proxy.host, port: proxy.port, method: "CONNECT", path: `${host}:${port}`, headers, timeout: timeoutMs };
    if (proxy.protocol === "https") {
      if (proxy.tlsInsecure) opts.rejectUnauthorized = false;
      if (proxy.sni) opts.servername = proxy.sni;
    }
    const req = lib.request(opts);
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      fn(v);
    };
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        try {
          socket.destroy();
        } catch {
        }
        done(reject, proxyErr(`代理 CONNECT 返回 ${res.statusCode}`, res.statusCode === 407 ? "PROXY_AUTH_FAILED" : "PROXY_CONNECT_FAILED"));
        return;
      }
      if (head && head.length) {
        try {
          socket.unshift(head);
        } catch {
        }
      }
      done(resolve, socket);
    });
    req.once("timeout", () => {
      req.destroy();
      done(reject, proxyErr("代理 CONNECT 超时", "ETIMEDOUT"));
    });
    req.once("error", (e) => done(reject, e));
    req.end();
  });
}
async function openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs = 15e3 } = {}) {
  const proxy = parseProxyEndpoint(proxyUrl);
  const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : proxy.timeoutMs || 15e3;
  if (proxy.protocol === "socks5" || proxy.protocol === "socks5h") {
    return socks5Connect({ proxyHost: proxy.host, proxyPort: proxy.port, username: proxy.username, password: proxy.password, host, port, timeoutMs: t });
  }
  if (proxy.protocol === "socks4" || proxy.protocol === "socks4a") {
    return socks4Connect({ proxyHost: proxy.host, proxyPort: proxy.port, userId: proxy.username, host, port, timeoutMs: t, useDomain: proxy.protocol === "socks4a" });
  }
  return httpConnectTunnel({ proxy, host, port, timeoutMs: t });
}
function normalizeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[String(k).toLowerCase()] = v;
  return out;
}
function requestOverSocket({ socket, isHttps, host, port, path: path7, method, headers, body, timeoutMs, servername }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let tlsSock = null;
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {
      }
      try {
        tlsSock && tlsSock.destroy();
      } catch {
      }
      done(reject, proxyErr("代理请求超时", "ETIMEDOUT"));
    }, timeoutMs);
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    let conn;
    if (isHttps) {
      tlsSock = import_node_tls.default.connect({ socket, servername: servername || host, ALPNProtocols: ["http/1.1"] });
      tlsSock.once("error", (e) => done(reject, e));
      conn = () => tlsSock;
    } else {
      conn = () => socket;
    }
    const lib = isHttps ? import_node_https2.default : import_node_http2.default;
    let req;
    try {
      req = lib.request({ host, port, path: path7, method, headers, createConnection: conn, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const out = { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") };
          try {
            socket.destroy();
          } catch {
          }
          try {
            tlsSock && tlsSock.destroy();
          } catch {
          }
          done(resolve, out);
        });
        res.on("error", (e) => done(reject, e));
      });
    } catch (e) {
      done(reject, e);
      return;
    }
    req.once("error", (e) => done(reject, e));
    req.end(body);
  });
}
async function requestViaProxy({ proxyUrl, url, method = "POST", headers = {}, body = "", timeoutMs = null } = {}) {
  const proxy = parseProxyEndpoint(proxyUrl);
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : proxy.timeoutMs || 2e4;
  timeoutMs = effectiveTimeout;
  const target = new URL(url);
  const isHttps = target.protocol === "https:";
  const host = target.hostname;
  const port = Number(target.port || (isHttps ? 443 : 80));
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body === void 0 || body === null ? "" : String(body), "utf8");
  const reqHeaders = normalizeHeaders(headers);
  reqHeaders.host = target.host;
  reqHeaders["content-length"] = String(bodyBuf.length);
  if (!reqHeaders.connection) reqHeaders.connection = "close";
  const path7 = (target.pathname || "/") + (target.search || "");
  if (proxy.protocol.startsWith("socks")) {
    const socket2 = await openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs });
    return requestOverSocket({ socket: socket2, isHttps, host, port, path: path7, method, headers: reqHeaders, body: bodyBuf, timeoutMs, servername: host });
  }
  if (!isHttps) {
    return new Promise((resolve, reject) => {
      const h = { ...reqHeaders };
      if (proxy.hasCredentials) h["proxy-authorization"] = "Basic " + Buffer.from(`${proxy.username || ""}:${proxy.password || ""}`).toString("base64");
      const lib = proxy.protocol === "https" ? import_node_https2.default : import_node_http2.default;
      const opts = { host: proxy.host, port: proxy.port, method, path: target.href, headers: h };
      if (proxy.protocol === "https") {
        if (proxy.tlsInsecure) opts.rejectUnauthorized = false;
        if (proxy.sni) opts.servername = proxy.sni;
      }
      let settled = false;
      const done = (fn, v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(v);
      };
      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {
        }
        done(reject, proxyErr("代理请求超时", "ETIMEDOUT"));
      }, timeoutMs);
      const req = lib.request(opts, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => done(resolve, { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", (e) => done(reject, e));
      });
      req.once("error", (e) => done(reject, e));
      req.end(bodyBuf);
    });
  }
  const socket = await httpConnectTunnel({ proxy, host, port, timeoutMs });
  return requestOverSocket({ socket, isHttps: true, host, port, path: path7, method, headers: reqHeaders, body: bodyBuf, timeoutMs, servername: host });
}
function createProxyFetch({ proxyUrl, timeoutMs = 2e4 } = {}) {
  return async function proxyFetch(url, init = {}) {
    const r = await requestViaProxy({
      proxyUrl,
      url,
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body ?? "",
      timeoutMs: init.timeoutMs || timeoutMs
    });
    return { status: r.status, headers: r.headers, text: async () => r.text };
  };
}

// src/v9/ops/proxy-relay.mjs
var import_node_http3 = __toESM(require("node:http"), 1);
function splitHostPort(authority) {
  const s = String(authority || "").trim();
  if (!s) return null;
  if (s.startsWith("[")) {
    const i2 = s.indexOf("]");
    if (i2 < 0) return null;
    const host2 = s.slice(1, i2);
    const rest = s.slice(i2 + 1);
    const port2 = rest.startsWith(":") ? Number(rest.slice(1)) : 443;
    return host2 && Number.isInteger(port2) && port2 > 0 && port2 <= 65535 ? { host: host2, port: port2 } : null;
  }
  const i = s.lastIndexOf(":");
  if (i < 0) return { host: s, port: 443 };
  const host = s.slice(0, i), port = Number(s.slice(i + 1));
  return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}
async function startLocalRelay({ proxyUrl, host = "127.0.0.1", port = 0, timeoutMs = null } = {}) {
  if (!proxyUrl) throw new Error("startLocalRelay 需要 proxyUrl");
  const parsed = parseProxyEndpoint(proxyUrl);
  const effTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : parsed.timeoutMs || 2e4;
  const stats = { tunnels: 0, active: 0, failed: 0, plainRequests: 0, lastError: null, lastErrorAt: 0, startedAt: Date.now(), label: `${parsed.protocol}://${parsed.host}:${parsed.port}` };
  const sockets = /* @__PURE__ */ new Set();
  const noteErr = (e) => {
    stats.failed++;
    stats.lastError = String(e && (e.code || e.message) || e).slice(0, 160);
    stats.lastErrorAt = Date.now();
  };
  const server = import_node_http3.default.createServer((req, res) => {
    if (!/^https?:\/\//i.test(String(req.url || ""))) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      stats.plainRequests++;
      try {
        const headers = Object.assign({}, req.headers);
        delete headers["proxy-connection"];
        delete headers["proxy-authorization"];
        const r = await requestViaProxy({ proxyUrl, url: req.url, method: req.method, headers, body: Buffer.concat(chunks), timeoutMs: effTimeout });
        const outHeaders = Object.assign({}, r.headers);
        delete outHeaders["transfer-encoding"];
        delete outHeaders["content-encoding"];
        outHeaders["content-length"] = String(Buffer.byteLength(r.text || ""));
        res.writeHead(r.status || 502, outHeaders);
        res.end(r.text || "");
      } catch (e) {
        noteErr(e);
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        try {
          res.end("relay error");
        } catch {
        }
      }
    });
  });
  server.on("connect", (req, clientSocket, head) => {
    const target = splitHostPort(req.url);
    if (!target) {
      try {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      } catch {
      }
      return;
    }
    sockets.add(clientSocket);
    clientSocket.on("close", () => sockets.delete(clientSocket));
    clientSocket.on("error", () => {
      try {
        clientSocket.destroy();
      } catch {
      }
    });
    stats.tunnels++;
    stats.active++;
    (async () => {
      let upstream = null;
      try {
        upstream = await openTunnelThroughProxy({ proxyUrl, host: target.host, port: target.port, timeoutMs: effTimeout });
        sockets.add(upstream);
        const cleanup = () => {
          sockets.delete(upstream);
          stats.active = Math.max(0, stats.active - 1);
        };
        upstream.once("close", cleanup);
        upstream.once("error", () => {
          try {
            clientSocket.destroy();
          } catch {
          }
        });
        clientSocket.once("close", () => {
          try {
            upstream.destroy();
          } catch {
          }
        });
        clientSocket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: fts-relay/1.0\r\n\r\n");
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } catch (e) {
        noteErr(e);
        try {
          upstream && upstream.destroy();
        } catch {
        }
        try {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
        } catch {
        }
        stats.active = Math.max(0, stats.active - 1);
      }
    })();
  });
  server.on("clientError", (err2, socket) => {
    try {
      socket.destroy();
    } catch {
    }
  });
  server.keepAliveTimeout = 5e3;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const relayPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    host,
    port: relayPort,
    url: `http://${host}:${relayPort}`,
    stats,
    proxyLabel: stats.label,
    async close() {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
        }
      }
      sockets.clear();
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        setTimeout(resolve, 1500);
      });
    }
  };
}
async function probeProxyTunnel({ proxyUrl, host = "fatris.fans", port = 443, timeoutMs = 8e3 } = {}) {
  const t0 = Date.now();
  try {
    const sock = await openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs });
    try {
      sock.destroy();
    } catch {
    }
    return { ok: true, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: String(e && (e.code || e.message) || e).slice(0, 160) };
  }
}

// src/v9/ops/wallet-lifecycle.mjs
var CST_OFFSET_MS = 8 * 3600 * 1e3;
var DAY_MS = 86400 * 1e3;
function cstDayKey(ms = Date.now()) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "";
  try {
    return new Date(n + CST_OFFSET_MS).toISOString().slice(0, 10);
  } catch {
    return "";
  }
}
function cstDayNumber(ms = Date.now()) {
  return Math.floor((Math.floor(Number(ms) / 1e3) + 8 * 3600) / 86400);
}
function cstNextMidnightMs(ms = Date.now()) {
  const n = Number(ms);
  const dayStart = Math.floor((n + CST_OFFSET_MS) / DAY_MS) * DAY_MS - CST_OFFSET_MS;
  return dayStart + DAY_MS;
}
function cstHHMM(ms = Date.now()) {
  const d = new Date(Number(ms) + CST_OFFSET_MS);
  return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
}
var DAILY_LIMIT_CODES = /* @__PURE__ */ new Set([
  "DAILY_LIMIT",
  "DAILY_ROUND_LIMIT",
  "DAILY_LIMIT_REACHED",
  "DAILY_ROUND_LIMIT_REACHED",
  "DAILY_QUOTA_EXCEEDED",
  "DAILY_ENTRY_LIMIT",
  "ROUNDS_REMAINING_ZERO",
  "NO_ROUNDS_REMAINING"
]);
var DAILY_LIMIT_RE = /daily\s*round\s*limit|daily\s*limit|daily\s*quota|rounds?\s*remaining|每日.*(限制|上限|已满|用完)|今日.*(已满|用完)/i;
function isDailyLimitCode(code) {
  return DAILY_LIMIT_CODES.has(String(code || "").trim().toUpperCase());
}
function isDailyLimitMessage(text) {
  return DAILY_LIMIT_RE.test(String(text || ""));
}
function isDailyLimitError(err2) {
  if (!err2) return false;
  if (isDailyLimitCode(err2.code)) return true;
  const parts = [err2.message, err2.shortMessage, err2.reason, err2.info && err2.info.error && err2.info.error.message, err2.data];
  return parts.some((p) => p && isDailyLimitMessage(p));
}
function normalizeDailyScope(scope) {
  const s = String(scope || "").trim().toLowerCase();
  if (s === "v9" || s === "fstar") return s;
  return "all";
}
function dailyLimitPatch({ scope = "all", reason = "", nowMs = Date.now(), ttlMs = 0, prevStatus = null, prevScopes = [] } = {}) {
  const unscoped = normalizeDailyScope(scope);
  let scopes = Array.isArray(prevScopes) ? prevScopes.map(normalizeDailyScope).filter(Boolean) : [];
  if (unscoped === "all") scopes = ["all"];
  else if (!scopes.includes("all") && !scopes.includes(unscoped)) scopes.push(unscoped);
  const until = Number(ttlMs) > 0 ? Number(nowMs) + Number(ttlMs) : cstNextMidnightMs(nowMs);
  return {
    STATUS: "daily_limited",
    DAILY_LIMITED: true,
    DAILY_LIMITED_SCOPE: scopes.join(","),
    DAILY_LIMITED_DAY: cstDayKey(nowMs),
    DAILY_LIMITED_UNTIL: new Date(until).toISOString(),
    DAILY_LIMITED_REASON: String(reason || "daily-limit").slice(0, 200),
    DAILY_LIMITED_AT: new Date(nowMs).toISOString(),
    DAILY_LIMITED_PREV_STATUS: prevStatus || "active"
  };
}
function parseDailyScopes(rec) {
  const raw = rec && rec.DAILY_LIMITED_SCOPE ? String(rec.DAILY_LIMITED_SCOPE) : "";
  const out = /* @__PURE__ */ new Set();
  for (const s of raw.split(",")) {
    const n = normalizeDailyScope(s);
    if (n) out.add(n);
  }
  return out;
}
function isDailyLimitExpired(rec, nowMs = Date.now()) {
  if (!rec) return true;
  const untilMs = Date.parse(String(rec.DAILY_LIMITED_UNTIL || ""));
  if (Number.isFinite(untilMs)) return Number(nowMs) >= untilMs;
  const day = String(rec.DAILY_LIMITED_DAY || "");
  if (day && day !== cstDayKey(nowMs)) return true;
  return !rec.DAILY_LIMITED && String(rec.STATUS || "").toLowerCase() !== "daily_limited";
}
function clearDailyLimitPatch(rec, nowMs = Date.now(), { restoreStatus = null } = {}) {
  if (!rec) return null;
  const hasMark = rec.DAILY_LIMITED === true || String(rec.STATUS || "").toLowerCase() === "daily_limited" || !!rec.DAILY_LIMITED_UNTIL || !!rec.DAILY_LIMITED_DAY;
  if (!hasMark) return null;
  if (!isDailyLimitExpired(rec, nowMs)) return null;
  let status = restoreStatus || rec.DAILY_LIMITED_PREV_STATUS || "active";
  if (String(rec.STATUS || "").toLowerCase() === "swept" || String(rec.STATUS || "").toLowerCase() === "empty") status = rec.STATUS;
  return {
    STATUS: status,
    DAILY_LIMITED: false,
    clearDaily: true
  };
}
function clearDailyLimitFields(rec) {
  if (!rec) return rec;
  delete rec.DAILY_LIMITED;
  delete rec.DAILY_LIMITED_SCOPE;
  delete rec.DAILY_LIMITED_DAY;
  delete rec.DAILY_LIMITED_UNTIL;
  delete rec.DAILY_LIMITED_REASON;
  delete rec.DAILY_LIMITED_AT;
  delete rec.DAILY_LIMITED_PREV_STATUS;
  return rec;
}
function isGameRecord(w) {
  return !!(w && (w.ROLE === "game" || w.MANAGED === true || w.ORIGIN === "auto-created" || w.ORIGIN === "reserve"));
}
function isReserveRecord(w) {
  if (!isGameRecord(w)) return false;
  const st = String(w.STATUS || "").toLowerCase();
  if (w.RESERVE === true || st === "reserve") return true;
  return w.ENABLED === false && w.ORIGIN === "reserve";
}
function isRosterRecord(w) {
  if (!isGameRecord(w) || isReserveRecord(w)) return false;
  const st = String(w.STATUS || "").toLowerCase();
  if (st === "quarantined" || st === "deleted" || st === "retired") return false;
  return w.ENABLED !== false;
}
function rosterCount(wallets) {
  return (wallets || []).filter(isRosterRecord).length;
}
function reserveCount(wallets) {
  return (wallets || []).filter(isReserveRecord).length;
}
function planReserveTopUp(wallets, target) {
  const t = Math.max(0, Math.floor(Number(target) || 0));
  if (t <= 0) return 0;
  return Math.max(0, t - reserveCount(wallets));
}
function makeReserveRecord({ address, privateKey, referrer = null, fundedBy = null, nowMs = Date.now() } = {}) {
  return {
    PRIVATE_KEY: String(privateKey || "").replace(/^0x/i, ""),
    ADDRESS: address,
    REFERRER: referrer || "0x0000000000000000000000000000000000000000",
    ROLE: "game",
    ORIGIN: "reserve",
    MANAGED: true,
    ENABLED: false,
    STATUS: "reserve",
    RESERVE: true,
    FUNDED_BY: fundedBy || "",
    SOURCE: fundedBy || "",
    CREATED_AT: new Date(nowMs).toISOString()
  };
}
function canDeleteWallet({ record, balances = null, dustWei = {}, miners = null, nowMs = Date.now() } = {}) {
  const reasons = [];
  if (!record || !/^0x[a-fA-F0-9]{40}$/.test(String(record.ADDRESS || ""))) return { ok: false, code: "BAD_RECORD", reasons: ["记录无效"] };
  if (!isGameRecord(record)) return { ok: false, code: "NOT_GAME_WALLET", reasons: ["不是脚本生成的游戏钱包(列表/资金账户永不删除)"] };
  if (record.PROTECTED === true) return { ok: false, code: "PROTECTED", reasons: ["受保护账户"] };
  const st = String(record.STATUS || "").toLowerCase();
  const cannotParticipate = st === "quarantined" || record.QUARANTINED === true || st === "disabled" || record.RETIRED === true || record.ENABLED === false && st !== "reserve";
  if (!cannotParticipate) reasons.push("仍可参加游戏(只有已隔离/封禁/停用的钱包才允许删除)");
  if (record.MINER_UNTIL) {
    const until = Date.parse(String(record.MINER_UNTIL));
    if (Number.isFinite(until) && until > Number(nowMs)) reasons.push(`矿机释放期未结束(保护至 ${record.MINER_UNTIL})`);
  }
  if (record.MINER_ACTIVE === true) reasons.push("记录显示仍有在产矿机");
  if (!miners || miners.ok !== true) {
    reasons.push(`无法确认链上无矿机(${miners && miners.error ? miners.error : "未扫描"})`);
  } else if (miners.hasMiner) {
    reasons.push(`仍有 ${miners.positions ? miners.positions.length : "?"} 个矿机仓位(需先撤仓至释放结束或提前撤仓)`);
  }
  if (!balances || balances.ok !== true) {
    reasons.push(`无法确认钱包已无余额(${balances && balances.error ? balances.error : "未读取"})`);
  } else {
    const native = BigInt(balances.nativeWei ?? balances.bnbWei ?? 0n);
    const nativeDust = BigInt(dustWei.BNB ?? dustWei.native ?? 0n);
    if (native > nativeDust) reasons.push(`仍有 BNB ${native.toString()} wei > 灰尘阈值 ${nativeDust.toString()}`);
    for (const [sym, balRaw] of Object.entries(balances.tokens || {})) {
      const bal = BigInt(balRaw || 0n);
      const dust = BigInt(dustWei[sym] ?? 0n);
      if (bal > dust) reasons.push(`仍有 ${sym} ${bal.toString()} > 灰尘阈值 ${dust.toString()}`);
    }
    if (balances.balancesOk === false) reasons.push(balances.balanceError || "部分代币余额读取失败");
  }
  return { ok: reasons.length === 0, code: reasons.length ? "NOT_SAFE" : "ok", reasons };
}
function parseTimeMs(v) {
  if (v === void 0 || v === null || v === "") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}
function isPendingSweepRecord(rec) {
  return !!(rec && (rec.PENDING_SWEEP === true || String(rec.STATUS || "").toLowerCase() === "pending_sweep"));
}
function findMissedSweeps(wallets, nowMs = Date.now()) {
  const today = cstDayKey(nowMs);
  const out = [];
  for (const w of wallets || []) {
    if (!isGameRecord(w) || isReserveRecord(w) || w.PROTECTED === true) continue;
    if (String(w.STATUS || "").toLowerCase() === "quarantined") continue;
    if (isPendingSweepRecord(w)) continue;
    const fundedAt = parseTimeMs(w.LAST_FUNDED_AT) || parseTimeMs(w.REACTIVATED_AT) || parseTimeMs(w.CREATED_AT);
    if (!fundedAt) continue;
    const fundedDay = cstDayKey(fundedAt);
    if (!fundedDay || fundedDay >= today) continue;
    const sweptAt = parseTimeMs(w.SWEPT_AT);
    if (sweptAt && sweptAt >= fundedAt) continue;
    if (String(w.STATUS || "").toLowerCase() === "swept" || String(w.STATUS || "").toLowerCase() === "empty") {
      if (sweptAt) continue;
    }
    out.push(w.ADDRESS);
  }
  return out;
}
function pendingSweepPatch(nowMs = Date.now(), error = "") {
  return {
    PENDING_SWEEP: true,
    PENDING_SWEEP_SINCE: new Date(nowMs).toISOString(),
    SWEEP_FAILED_AT: new Date(nowMs).toISOString(),
    SWEEP_LAST_ERROR: String(error || "").slice(0, 200)
  };
}
function sweepSuccessPatch({ nowMs = Date.now(), trigger = "manual", target = "", status = "swept", quarantined = false, prevStatus = "active" } = {}) {
  const at = new Date(nowMs).toISOString();
  const patch = {
    SWEPT_AT: at,
    LAST_SWEEP_AT: at,
    SWEEP_DAY: cstDayKey(nowMs),
    SWEEP_TRIGGER: trigger,
    SWEEP_TARGET: target,
    PENDING_SWEEP: false,
    SWEEP_ATTEMPTS: 0,
    SWEEP_LAST_ERROR: void 0
  };
  if (quarantined) {
    patch.QUARANTINE_SWEEP_AT = at;
  } else {
    patch.STATUS = status === "swept" ? "swept" : "empty";
  }
  if (prevStatus && !quarantined) patch.DAILY_LIMITED_PREV_STATUS = status === "swept" ? "swept" : "empty";
  return patch;
}
function fundSuccessPatch({ nowMs = Date.now(), funder = "" } = {}) {
  const at = new Date(nowMs).toISOString();
  return {
    STATUS: "active",
    ENABLED: true,
    REACTIVATED_AT: at,
    LAST_FUNDED_AT: at,
    FUND_DAY: cstDayKey(nowMs),
    LAST_FUNDED_BY: funder,
    PENDING_SWEEP: false,
    DAILY_LIMITED: false
  };
}
function blocksFunding(rec, { transferBusy = false } = {}) {
  if (transferBusy) return "transfer-busy";
  if (isPendingSweepRecord(rec)) return "pending-sweep";
  return null;
}

// src/v9/ops/ip-rotation.mjs
var IP_ROTATE_MODES = Object.freeze(["auto", "same", "switch", "vpn"]);
function normalizeRotateMode(mode) {
  const s = String(mode || "").trim().toLowerCase();
  return IP_ROTATE_MODES.includes(s) ? s : "auto";
}
function planIpRotation({
  proxy = null,
  mode = "auto",
  hasVpnCommand = false,
  hasOtherProxy = false,
  attempt = 1,
  maxAttempts = 2,
  now = Date.now(),
  lastSameRotateAt = 0,
  minIntervalMs = 15e3
} = {}) {
  const m = normalizeRotateMode(mode);
  if (attempt > Math.max(1, Number(maxAttempts) || 1)) return { action: "give-up", reason: "max-attempts" };
  const hasRotate = !!(proxy && proxy.rotateUrl);
  const intervalOk = !lastSameRotateAt || now - lastSameRotateAt >= Math.max(0, Number(minIntervalMs) || 0);
  const canSame = hasRotate && intervalOk;
  if (m === "same") {
    if (canSame) return { action: "same-proxy", reason: "configured-same-proxy" };
    if (hasOtherProxy) return { action: "switch-proxy", reason: hasRotate ? "rotate-interval-wait" : "no-rotate-url" };
    return { action: "give-up", reason: hasRotate ? "rotate-interval-wait" : "no-rotate-url" };
  }
  if (m === "switch") {
    if (hasOtherProxy) return { action: "switch-proxy", reason: "configured-switch" };
    if (canSame) return { action: "same-proxy", reason: "no-other-proxy" };
    if (hasVpnCommand) return { action: "vpn", reason: "no-other-proxy" };
    return { action: "give-up", reason: "no-alternative" };
  }
  if (m === "vpn") {
    if (hasVpnCommand) return { action: "vpn", reason: "configured-vpn" };
    if (canSame) return { action: "same-proxy", reason: "no-vpn-command" };
    if (hasOtherProxy) return { action: "switch-proxy", reason: "no-vpn-command" };
    return { action: "give-up", reason: "no-vpn-command" };
  }
  if (canSame) return { action: "same-proxy", reason: "auto-same-proxy" };
  if (hasOtherProxy) return { action: "switch-proxy", reason: "auto-switch-proxy" };
  if (hasVpnCommand) return { action: "vpn", reason: "auto-vpn" };
  if (hasRotate && !intervalOk) return { action: "give-up", reason: "rotate-interval-wait" };
  return { action: "give-up", reason: "no-alternative" };
}
function parseExitIpResponse(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  try {
    const j = JSON.parse(s);
    const v = j && (j.ip || j.origin || j.address || j.query);
    if (typeof v === "string") {
      const first = v.split(",")[0].trim();
      if (/^[0-9a-fA-F:.]{3,45}$/.test(first)) return first;
    }
  } catch {
  }
  const m = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(s);
  if (m) return m[1];
  if (/^[0-9a-fA-F:]{3,45}$/.test(s)) return s;
  return null;
}
function isExitIpChanged(prevIp, nextIp) {
  const a = String(prevIp || "").trim();
  const b = String(nextIp || "").trim();
  if (!b) return false;
  if (!a) return true;
  return a !== b;
}
var IpRotationTracker = class {
  constructor({ minIntervalMs = 15e3, maxAttempts = 2, now = () => Date.now() } = {}) {
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.maxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.state = /* @__PURE__ */ new Map();
    this.stats = { attempts: 0, successes: 0, failures: 0, byAction: {} };
  }
  _get(key) {
    let s = this.state.get(key);
    if (!s) {
      s = { lastAt: 0, attempts: 0, lastAction: null, lastReason: null, lastPrevIp: null, lastNewIp: null, history: [] };
      this.state.set(key, s);
    }
    return s;
  }
  snapshot(key) {
    return this._get(key);
  }
  canAttempt(key, now = this.now()) {
    const s = this._get(key);
    return s.attempts < this.maxAttempts && now - s.lastAt >= this.minIntervalMs;
  }
  lastSameRotateAt(key) {
    return this._get(key).lastAt || 0;
  }
  begin(key, { action, reason, prevIp = null } = {}) {
    const now = this.now();
    const s = this._get(key);
    s.lastAt = now;
    s.attempts++;
    s.lastAction = action;
    s.lastReason = reason;
    s.lastPrevIp = prevIp;
    this.stats.attempts++;
    this.stats.byAction[action] = (this.stats.byAction[action] || 0) + 1;
    return s;
  }
  finish(key, { ok, newIp = null, detail = "" } = {}) {
    const now = this.now();
    const s = this._get(key);
    s.lastNewIp = newIp;
    s.history.push({ at: now, action: s.lastAction, ok: !!ok, prevIp: s.lastPrevIp, newIp, detail: String(detail || "").slice(0, 160) });
    if (s.history.length > 20) s.history.shift();
    if (ok) {
      this.stats.successes++;
      s.attempts = 0;
    } else {
      this.stats.failures++;
    }
    return s;
  }
  reset(key) {
    this.state.delete(key);
  }
};

// src/v9/ops/miners.mjs
var MINER_RELEASE_DAYS = 100;
var DAY_MS2 = 86400 * 1e3;
var CST_OFFSET_MS2 = 8 * 3600 * 1e3;
function big(v, d = 0n) {
  try {
    return BigInt(v ?? d);
  } catch {
    return BigInt(d);
  }
}
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function lc4(s) {
  return String(s || "").toLowerCase();
}
function releaseEndMs(startDay, releaseDays = MINER_RELEASE_DAYS) {
  const sd = num(startDay, 0);
  if (!sd) return 0;
  const days = Math.max(1, Math.floor(num(releaseDays, MINER_RELEASE_DAYS)));
  return (sd + days) * DAY_MS2 - CST_OFFSET_MS2;
}
function normalizeV9Position(id, raw) {
  const r = raw || {};
  const p = {
    channel: "v9-position",
    id: String(id !== void 0 ? id : r.id ?? r[0] ?? "0"),
    account: lc4(r.account !== void 0 ? r.account : r[0]),
    lpAmount: big(r.lpAmount !== void 0 ? r.lpAmount : r[1]),
    initialUsdtLeg: big(r.initialUsdtLeg !== void 0 ? r.initialUsdtLeg : r[2]),
    initialFtsLeg: big(r.initialFtsLeg !== void 0 ? r.initialFtsLeg : r[3]),
    quotaUsd: big(r.quotaUsd !== void 0 ? r.quotaUsd : r[4]),
    releasedUsd: big(r.releasedUsd !== void 0 ? r.releasedUsd : r[5]),
    startDay: num(r.startDay !== void 0 ? r.startDay : r[6]),
    claimedDays: num(r.claimedDays !== void 0 ? r.claimedDays : r[7]),
    machineDone: Boolean(r.machineDone !== void 0 ? r.machineDone : r[8]),
    lockActive: Boolean(r.lockActive !== void 0 ? r.lockActive : r[9]),
    source: num(r.source !== void 0 ? r.source : r[10]),
    offeredTo: lc4(r.offeredTo !== void 0 ? r.offeredTo : r[11]),
    transferCount: num(r.transferCount !== void 0 ? r.transferCount : r[12])
  };
  return p;
}
function normalizeFstarPosition(id, raw) {
  const r = raw || {};
  const p = {
    channel: "fstar-position",
    id: String(id !== void 0 ? id : r.id ?? r[0] ?? "0"),
    owner: lc4(r.owner !== void 0 ? r.owner : r[1]),
    room: num(r.room !== void 0 ? r.room : r[2]),
    lpAmount: big(r.lpAmount !== void 0 ? r.lpAmount : r[3]),
    initialFtsLeg: big(r.initialFtsLeg !== void 0 ? r.initialFtsLeg : r[4]),
    initialFstarLeg: big(r.initialFstarLeg !== void 0 ? r.initialFstarLeg : r[5]),
    totalQuotaUsd: big(r.totalQuotaUsd !== void 0 ? r.totalQuotaUsd : r[6]),
    releasedUsd: big(r.releasedUsd !== void 0 ? r.releasedUsd : r[7]),
    totalClaimedFstar: big(r.totalClaimedFstar !== void 0 ? r.totalClaimedFstar : r[8]),
    startDay: num(r.startDay !== void 0 ? r.startDay : r[9]),
    claimedDays: num(r.claimedDays !== void 0 ? r.claimedDays : r[10]),
    machineDone: Boolean(r.machineDone !== void 0 ? r.machineDone : r[11]),
    lockActive: Boolean(r.lockActive !== void 0 ? r.lockActive : r[12])
  };
  return p;
}
function normalizeLegacyLock(raw) {
  const r = raw || {};
  return {
    channel: "v9-gamelock",
    lpAmount: big(r.lpAmount !== void 0 ? r.lpAmount : r[0]),
    usdtLeg: big(r.usdtLeg !== void 0 ? r.usdtLeg : r[1]),
    ftsLeg: big(r.ftsLeg !== void 0 ? r.ftsLeg : r[2]),
    active: Boolean(r.active !== void 0 ? r.active : r[3])
  };
}
function normalizeLegacyMachine(raw, { channel = "v9-legacy-machine", startDay = null } = {}) {
  const r = raw || {};
  return {
    channel,
    quotaUsd: big(r.quotaUsd !== void 0 ? r.quotaUsd : r[0]),
    releasedUsd: big(r.releasedUsd !== void 0 ? r.releasedUsd : r[1]),
    startDay: startDay !== null ? num(startDay) : num(r.startDay !== void 0 ? r.startDay : r[2]),
    claimedDays: num(r.claimedDays !== void 0 ? r.claimedDays : r[3]),
    active: Boolean(r.active !== void 0 ? r.active : r[4])
  };
}
function positionStatus(pos, { releaseDays = MINER_RELEASE_DAYS, nowMs = Date.now() } = {}) {
  const nowDay = Math.floor((Math.floor(nowMs / 1e3) + 8 * 3600) / 86400);
  if (pos.channel === "v9-gamelock") {
    return {
      ...pos,
      hasMiner: Boolean(pos.active),
      withdrawable: Boolean(pos.active),
      startDay: pos.startDay || nowDay,
      releaseEndAt: pos.active ? releaseEndMs(pos.startDay || nowDay, releaseDays) : 0,
      remainingDays: 0
    };
  }
  const lockActive = pos.lockActive !== void 0 ? Boolean(pos.lockActive) : Boolean(pos.active);
  const machineDone = pos.machineDone !== void 0 ? Boolean(pos.machineDone) : !lockActive;
  const hasMiner = lockActive || !machineDone;
  const endAt = releaseEndMs(pos.startDay || nowDay, releaseDays);
  const lastDay = (pos.startDay || nowDay) + Math.max(1, releaseDays) - 1;
  const remainingDays = Math.max(0, lastDay - nowDay + 1);
  return {
    ...pos,
    lockActive,
    machineDone,
    hasMiner,
    withdrawable: lockActive,
    releaseEndAt: hasMiner ? endAt : 0,
    remainingDays,
    releasedPct: pos.quotaUsd && pos.quotaUsd > 0n ? Math.min(100, Number((pos.releasedUsd || 0n) * 100n / pos.quotaUsd)) : 0
  };
}
function summarizeMinerScan({ address, v9Positions = [], fstarPositions = [], gameLocks = [], machines = [], errors = [], releaseDays = MINER_RELEASE_DAYS, nowMs = Date.now() } = {}) {
  const items = [];
  for (const raw of v9Positions) items.push(positionStatus(raw.channel ? raw : normalizeV9Position(raw.id, raw), { releaseDays, nowMs }));
  for (const raw of fstarPositions) items.push(positionStatus(raw.channel ? raw : normalizeFstarPosition(raw.id, raw), { releaseDays, nowMs }));
  for (const raw of gameLocks) {
    const g = raw.channel ? raw : normalizeLegacyLock(raw);
    if (g.active || g.lpAmount > 0n) items.push(positionStatus(Object.assign({ id: "gamelock" }, g), { releaseDays, nowMs }));
  }
  for (const raw of machines) {
    const m = raw.channel ? raw : normalizeLegacyMachine(raw);
    if (m.active || !m.machineDone && m.quotaUsd > 0n) items.push(positionStatus(Object.assign({ id: raw.id || "legacy-machine" }, m), { releaseDays, nowMs }));
  }
  const active = items.filter((x) => x.hasMiner);
  const until = active.reduce((mx, x) => Math.max(mx, x.releaseEndAt || 0), 0);
  const ok = !(errors && errors.length);
  return {
    address,
    ok,
    error: ok ? null : errors.join("; ").slice(0, 240),
    hasMiner: active.length > 0,
    positions: items,
    activePositions: active,
    releaseEndAt: until,
    protectedUntil: until ? new Date(until).toISOString() : null,
    channels: {
      v9: active.some((x) => String(x.channel).startsWith("v9")),
      fstar: active.some((x) => String(x.channel).startsWith("fstar"))
    }
  };
}
function hasActiveMiner(scan) {
  return !!(scan && (scan.hasMiner || scan.activePositions && scan.activePositions.length));
}
function minerProtectionUntil(scan) {
  if (!scan) return 0;
  return Number(scan.releaseEndAt || (scan.protectedUntil ? Date.parse(scan.protectedUntil) : 0) || 0);
}
function buildFstarWithdrawMins({ lpAmount, totalSupply, reserveFts, reserveFstar, slippageBps = 200 } = {}) {
  const lp = big(lpAmount), ts = big(totalSupply);
  if (ts <= 0n || lp <= 0n) return { minFtsOut: 1n, minFstarOut: 1n };
  const bps = BigInt(Math.max(0, Math.min(9e3, Math.floor(num(slippageBps, 200)))));
  const calc = (reserve) => {
    const share = lp * big(reserve) / ts;
    return share > 100n ? share * (10000n - bps) / 10000n : 1n;
  };
  return { minFtsOut: calc(reserveFts), minFstarOut: calc(reserveFstar) };
}
function buildV9WithdrawMins({ lpAmount, totalSupply, reserveUsdt, reserveFts, slippageBps = 500 } = {}) {
  const lp = big(lpAmount), ts = big(totalSupply);
  if (ts <= 0n || lp <= 0n) return { minUsdt: 1n, minFts: 1n };
  const bps = BigInt(Math.max(0, Math.min(9e3, Math.floor(num(slippageBps, 500)))));
  const calc = (reserve) => {
    const share = lp * big(reserve) / ts;
    return share > 100n ? share * (10000n - bps) / 10000n : 1n;
  };
  return { minUsdt: calc(reserveUsdt), minFts: calc(reserveFts) };
}
function planMinerWithdraw(scan) {
  const steps = [];
  for (const pos of scan && scan.positions || []) {
    if (!pos.withdrawable) continue;
    if (pos.channel === "fstar-position") {
      steps.push({ kind: "contract", channel: pos.channel, positionId: String(pos.id), contract: "fstar-position", method: "withdrawPosition", args: [String(pos.id)], needMins: "fstar", lpAmount: pos.lpAmount });
    } else if (pos.channel === "v9-position") {
      steps.push({ kind: "contract", channel: pos.channel, positionId: String(pos.id), contract: "v9-position", method: "withdrawPosition", args: [String(pos.id)], needMins: "v9", lpAmount: pos.lpAmount });
    } else if (pos.channel === "v9-gamelock") {
      steps.push({ kind: "contract", channel: pos.channel, contract: "game-lock", contractAddr: pos.contractAddr || null, method: "withdrawGameLP", args: [], lpAmount: pos.lpAmount });
    }
  }
  return steps;
}

// src/v9/entry.mjs
var CAPTCHA_MODES = /* @__PURE__ */ new Set(["manual", "local-command", "external", "disabled"]);
var EXTENSION_MODES = /* @__PURE__ */ new Set(["auto", "on", "off"]);
var ctx = null;
var accounts = /* @__PURE__ */ new Map();
var exitHookInstalled = false;
function clampInt(value, fallback, min, max2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max2, Math.max(min, Math.floor(n)));
}
function truthy(value, fallback) {
  if (value === void 0 || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}
function makeLogger(raw) {
  const safe = (level, event, message, fields) => {
    try {
      const fn = raw?.logger?.[level] || raw?.logger?.info;
      if (typeof fn === "function") fn(event, String(message ?? ""), fields || {});
    } catch {
    }
  };
  return {
    debug: (event, message, fields) => {
      if (raw?.logger?.debug) safe("debug", event, message, fields);
    },
    info: (event, message, fields) => safe("info", event, message, fields),
    warn: (event, message, fields) => safe("warn", event, message, fields),
    error: (event, message, fields) => safe("error", event, message, fields)
  };
}
function normalizeConfig(raw = {}) {
  const platform = raw.platform || detectPlatform();
  const root = import_node_path6.default.resolve(raw.root || process.cwd());
  const extensionMode = EXTENSION_MODES.has(String(raw.extensionMode)) ? String(raw.extensionMode) : "auto";
  const captchaMode = CAPTCHA_MODES.has(String(raw.captchaMode)) ? String(raw.captchaMode) : "manual";
  const out = {
    root,
    version: String(raw.version || "1.14.0"),
    gameUrl: String(raw.gameUrl || "https://fatris.fans/dapp/game"),
    permitApiBase: String(raw.permitApiBase || "https://fatris.fans/api/entry-permit").replace(/\/+$/, ""),
    fstarGameUrl: String(raw.fstarGameUrl || "https://fatris.fans/fstar/"),
    fstarApiBase: String(raw.fstarApiBase || "https://fatris.fans/api/fstar-permit").replace(/\/+$/, ""),
    platform,
    browser: {
      auto: truthy(raw.browserAuto, true),
      autoInstall: truthy(raw.browserAutoInstall, true),
      headless: truthy(raw.browserHeadless, true),
      path: String(raw.browserPath || ""),
      proxy: String(raw.browserProxy || ""),
      envVary: truthy(raw.browserEnvVary, true),
      staggerMs: clampInt(raw.browserStaggerMs, 1200, 0, 3e4),
      extensionMode,
      extensionDir: String(raw.extensionDir || "")
    },
    captcha: {
      // v1.11.0: 只有一个开关(自动识别)；求解器由脚本自动安装/调用
      autoSolve: truthy(raw.captchaAutoSolve, true),
      maxAttempts: clampInt(raw.captchaMaxAttempts, 3, 1, 10),
      backoffBaseMs: clampInt(raw.captchaBackoffMs, 1500, 100, 6e4),
      maxBackoffMs: 15e3,
      pauseMs: clampInt(raw.captchaPauseMs, 3e5, 1e3, 864e5),
      refreshBeforeRetry: true,
      solverDir: String(raw.captchaSolverDir || import_node_path6.default.join(root, SOLVER_DIR_NAME)),
      solverTimeoutMs: clampInt(raw.captchaSolverTimeoutMs, 6e4, 5e3, 6e5)
    },
    browserTimeouts: {
      pageMs: clampInt(raw.browserPageTimeoutMs, 2e4, 1e3, 12e4),
      launchMs: clampInt(raw.browserLaunchTimeoutMs, 45e3, 5e3, 3e5)
    },
    logger: makeLogger(raw)
  };
  out.captcha.maxBackoffMs = Math.max(out.captcha.maxBackoffMs, out.captcha.backoffBaseMs);
  out.profiles = {
    v9: { id: "v9", label: "V9", apiBase: out.permitApiBase, pageUrl: out.gameUrl, captchaRefreshBody: null },
    fstar: { id: "fstar", label: "FStar", apiBase: out.fstarApiBase, pageUrl: out.fstarGameUrl, captchaRefreshBody: (room) => ({ room }) }
  };
  return out;
}
var browsers = /* @__PURE__ */ new Map();
function newBrowserState(key, proxy) {
  return {
    key,
    proxy: proxy || null,
    // { id?, url, label?, timeoutMs? } 上游代理（含凭证，仅内部使用，绝不写日志）
    handle: null,
    launching: null,
    disabledUntil: 0,
    extensionChecked: false,
    extensionPending: null,
    lastError: null,
    pageFailures: 0,
    relay: null
    // 本地中继（startLocalRelay 返回）
  };
}
function reset() {
  for (const bs of browsers.values()) {
    try {
      bs.handle?.child?.kill();
    } catch {
    }
    try {
      if (bs.relay) bs.relay.close().catch(() => {
      });
    } catch {
    }
  }
  browsers = /* @__PURE__ */ new Map();
  accounts = /* @__PURE__ */ new Map();
}
function configure(raw = {}) {
  reset();
  ctx = normalizeConfig(raw);
  return getStatus();
}
function extensionDirFor() {
  const configured = ctx.browser.extensionDir;
  const candidates = [];
  if (configured) candidates.push(import_node_path6.default.resolve(ctx.root, configured));
  candidates.push(import_node_path6.default.join(ctx.root, "dist", "extension"), import_node_path6.default.join(ctx.root, "extension"));
  const def = defaultExtensionDir({ cwd: ctx.root });
  if (def) candidates.push(def);
  for (const dir of candidates) {
    try {
      if (import_node_fs7.default.existsSync(import_node_path6.default.join(dir, "manifest.json"))) return dir;
    } catch {
    }
  }
  return null;
}
function browserConfigFor(noSandbox = false) {
  return {
    browser: {
      executablePath: "",
      headless: ctx.browser.headless,
      extensionMode: ctx.browser.extensionMode,
      selectorTimeoutMs: 5e3,
      pageTimeoutMs: ctx.browserTimeouts.pageMs,
      launchTimeoutMs: ctx.browserTimeouts.launchMs,
      noSandbox: Boolean(noSandbox),
      keepOpen: false,
      userDataRoot: "browser-profiles"
    },
    network: {
      chainId: 56,
      permitBaseUrl: ctx.permitApiBase,
      gameUrl: ctx.gameUrl
    },
    logging: {}
  };
}
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const bs of browsers.values()) {
      const child = bs?.handle?.child;
      try {
        if (child && !child.killed) child.kill();
      } catch {
      }
    }
  });
}
function maskProxyForLog(proxy) {
  if (!proxy) return "direct";
  if (proxy.label) return String(proxy.label);
  try {
    const u = new URL(proxy.url);
    return `${u.protocol}//${u.username || u.password ? "***@" : ""}${u.hostname}${u.port ? ":" + u.port : ""}`;
  } catch {
    return "proxy";
  }
}
function proxyKeyOf(proxy) {
  if (!proxy) return "direct";
  if (proxy.id) return "px_" + String(proxy.id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  let h = 2166136261;
  const s = String(proxy.url || proxy.label || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return "pxh_" + (h >>> 0).toString(16);
}
var ANTI_LEAK_ARGS = [
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-quic"
];
async function launchManagedBrowser(bs) {
  const preferExtension = ctx.browser.extensionMode !== "off" && !ctx.platform.isTermux;
  const usingProxy = Boolean(bs.proxy && bs.proxy.url);
  ctx.logger.info("browser_resolve", `正在定位/准备受管浏览器…${usingProxy ? "（代理出口 " + maskProxyForLog(bs.proxy) + "）" : ""}`, { auto: ctx.browser.auto, platform: ctx.platform.name, proxy: maskProxyForLog(bs.proxy) });
  const resolved = await ensureManagedBrowser({
    root: ctx.root,
    explicitPath: ctx.browser.path || null,
    autoInstall: ctx.browser.autoInstall,
    platform: ctx.platform,
    env: process.env,
    preferExtension,
    logger: ctx.logger,
    fetchImpl: fetch,
    downloadImpl: downloadFile
  });
  if (!resolved.path) {
    ctx.logger.warn("browser_unavailable", `未找到可用浏览器：${resolved.reason || "未知原因"}；不阻塞 V9 流程，改用 Node 最小请求头（仅 content-type/authorization）。可在 [18] 浏览器自动化 里设置 BROWSER_PATH 或开启自动安装。`);
    bs.disabledUntil = Date.now() + 3e5;
    bs.lastError = resolved.reason || "browser-unavailable";
    return null;
  }
  const extDir = preferExtension ? extensionDirFor() : null;
  const extNote = ctx.browser.extensionMode === "off" ? "扩展关闭" : ctx.platform.isTermux ? "Termux 强制禁用扩展" : extDir ? "扩展可用（加载结果启动后校验）" : "未找到扩展文件（auto 自动降级）";
  ctx.logger.info("browser_selected", `受管浏览器来源: ${resolved.source}${resolved.version ? " " + resolved.version : ""}；${extNote}${usingProxy ? "；出口代理 " + maskProxyForLog(bs.proxy) : ""}`);
  let launchProxy = null;
  let extraArgs = [];
  if (usingProxy) {
    try {
      if (!bs.relay) bs.relay = await startLocalRelay({ proxyUrl: bs.proxy.url, timeoutMs: bs.proxy.timeoutMs || null });
      launchProxy = { raw: bs.relay.url };
      extraArgs = ANTI_LEAK_ARGS;
    } catch (err2) {
      ctx.logger.warn("proxy_relay_failed", `代理 ${maskProxyForLog(bs.proxy)} 本地中继启动失败：${String(err2?.message || err2).slice(0, 160)}；该代理暂不可用（绝不降级直连）`);
      bs.disabledUntil = Date.now() + 6e4;
      bs.lastError = String(err2?.message || err2);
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
        profileId: bs.key === "direct" ? "autofts-v9" : `autofts-${bs.key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24)}`,
        proxy: launchProxy,
        headless: ctx.platform.isTermux ? true : ctx.browser.headless,
        ephemeral: false,
        extraArgs
      });
      if (noSandbox) ctx.logger.warn("browser_nosandbox_retry", "浏览器首次启动遇到沙箱/zygote 限制，已用 --no-sandbox 重试（仅本进程，受控隔离 profile）");
      return handle;
    } catch (err2) {
      const sandboxIssue = /sandbox|zygote|SUID|setuid|namespace/i.test(String(err2?.message || ""));
      if (attempt === 0 && sandboxIssue && !ctx.platform.isTermux) {
        ctx.logger.warn("browser_launch_sandbox_retry", `浏览器启动受沙箱限制，尝试加 --no-sandbox 重试：${String(err2.message).slice(0, 140)}`);
        continue;
      }
      ctx.logger.warn("browser_launch_failed", `受控浏览器启动失败：${String(err2.message || err2).slice(0, 220)}${usingProxy ? "（代理 " + maskProxyForLog(bs.proxy) + "）" : ""}；继续用 Node 最小请求头（不绕过官方校验）。`);
      bs.disabledUntil = Date.now() + 3e5;
      bs.lastError = String(err2.message || err2);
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
    } catch (err2) {
      ctx.logger.warn("browser_init_failed", `浏览器初始化异常：${String(err2.message || err2).slice(0, 200)}；改用 Node 最小请求头。`);
      bs.disabledUntil = Date.now() + 3e5;
      bs.lastError = String(err2.message || err2);
      return null;
    } finally {
      bs.launching = null;
    }
  })();
  return bs.launching;
}
function browserStateFor(proxy) {
  const key = proxyKeyOf(proxy);
  let bs = browsers.get(key);
  if (!bs) {
    const p = proxy || (key === "direct" && ctx.browser.proxy ? { url: ctx.browser.proxy } : null);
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
    browserKey: null,
    // 当前 page 属于哪个代理浏览器（proxyKeyOf）
    proxyKey: "direct",
    // 本次许可申请应使用的代理
    proxy: null,
    // { id?, url, label?, timeoutMs? }
    client: null,
    clientTransportKind: null,
    clientTransportKey: null,
    captchaManager: null,
    pausedUntil: 0,
    pauseReason: null,
    pageFailureAt: 0,
    pageFailureKey: null
  };
}
async function ensureAccountPage(acct) {
  if (!ctx.browser.auto) return;
  const wantKey = acct.proxyKey || "direct";
  if (acct.page) {
    if (acct.browserKey === wantKey) return;
    try {
      await acct.page.close();
    } catch {
    }
    acct.page = null;
    acct.contextId = null;
    acct.browserKey = null;
  }
  if (acct.pageFailureAt && acct.pageFailureKey === wantKey && Date.now() - acct.pageFailureAt < 3e5) return;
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
        headless: ctx.browser.headless
      });
      await page.applyEnvironment(env, { fullVersion: handle.fullVersion });
      acct.env = env;
    }
    const profile = ctx.profiles[acct.profile];
    page.baseUrl = profile.apiBase;
    await page.navigate(profile.pageUrl);
    await page.waitForOrigin(new URL(profile.pageUrl).origin, { timeoutMs: ctx.browserTimeouts.pageMs });
    if (!bs.extensionChecked) {
      if (!bs.extensionPending) {
        bs.extensionPending = Promise.resolve().then(() => handle.detectExtension(page)).then((extension) => {
          bs.extensionChecked = true;
          const mode = extension?.mode || ctx.browser.extensionMode;
          if (extension?.requested) ctx.logger.info("browser_extension", `扩展加载结果(${maskProxyForLog(bs.proxy)}): ${extension.loaded ? "已加载 " + (extension.id || "") : "未加载明确降级 CDP-only"}`);
          else if (mode === "on") ctx.logger.warn("browser_extension", "显式要求扩展但未请求加载，将按扩展加载失败处理");
        }).catch((err2) => {
          bs.extensionChecked = true;
          ctx.logger.warn("browser_extension_failed", `扩展加载失败：${String(err2.message || err2).slice(0, 200)}；继续时按 CDP-only/Node 最小请求头处理`);
          if (ctx.browser.extensionMode === "on") {
            bs.lastError = String(err2.message || err2);
            bs.disabledUntil = Date.now() + 3e5;
          }
        }).finally(() => {
          bs.extensionPending = null;
        });
      }
      await bs.extensionPending;
    }
    if (ctx.browser.extensionMode === "on" && !handle.extension?.loaded) {
      throw new FatrisError("EXTENSION_LOAD_FAILED", "显式要求加载扩展，但扩展没有加载成功；请检查 EXTENSION_DIR/浏览器是否支持 --load-extension");
    }
    acct.page = page;
    acct.contextId = contextId;
    acct.browserKey = wantKey;
    ctx.logger.info("browser_page_ready", `${profile.label} 账号浏览器上下文已就绪${bs.proxy ? `（出口代理 ${maskProxyForLog(bs.proxy)}）` : ""}${acct.env ? `（环境画像 ${acct.env.locale}/${acct.env.timezone}，${acct.env.viewport.width}×${acct.env.viewport.height}）` : ""}`);
  } catch (err2) {
    try {
      await page?.close();
    } catch {
    }
    acct.page = null;
    acct.contextId = null;
    acct.browserKey = null;
    acct.pageFailureAt = Date.now();
    acct.pageFailureKey = wantKey;
    bs.pageFailures++;
    ctx.logger.warn("browser_page_failed", `${ctx.profiles[acct.profile].label} 账号浏览器上下文初始化失败：${String(err2.message || err2).slice(0, 220)}；该账号本次改用 Node 最小请求头（不绕过官方校验）。`);
    if (bs.pageFailures >= 2 || ctx.browser.extensionMode === "on") {
      const h = bs.handle;
      bs.handle = null;
      try {
        await h?.close();
      } catch {
      }
      bs.disabledUntil = Date.now() + 3e5;
    }
  }
}
function captchaFor(acct) {
  if (acct.captchaManager) return acct.captchaManager;
  const config = { captcha: ctx.captcha };
  const strategy = ctx.captcha.autoSolve ? createAutoStrategy({ solverDir: ctx.captcha.solverDir, logger: ctx.logger, timeoutMs: ctx.captcha.solverTimeoutMs }) : createDisabledStrategy();
  const manager = new CaptchaManager({
    config,
    logger: ctx.logger,
    strategy,
    onState: (state) => {
      if (state.pausedUntil) {
        acct.pausedUntil = Number(state.pausedUntil) || acct.pausedUntil;
        acct.pauseReason = state.pauseReason || acct.pauseReason;
      } else if (state.lastStatus === "accepted") {
        acct.pausedUntil = 0;
        acct.pauseReason = null;
      }
    }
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
  return Math.floor((h >>> 0) / 4294967296 * ctx.browser.staggerMs);
}
function pageTransportFor(acct) {
  return {
    kind: "page",
    async request({ path: requestPath, body, token = null }) {
      const res = await acct.page.postPermitApi({
        path: requestPath,
        body,
        token,
        preferExtension: ctx.browser.extensionMode !== "off"
      });
      return { status: res.status, body: res.body };
    }
  };
}
function createProxiedTransport({ baseUrl, proxyUrl, timeoutMs = 3e4, strict = false, fallbackDirect = false, headersBuilder = null, logger = null }) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return {
    kind: "proxy",
    async request({ path: requestPath, body, token = null }) {
      const headers = headersBuilder ? headersBuilder({ path: requestPath, body, token }) : buildMinimalHeaders({ token });
      const payload = JSON.stringify(body ?? {});
      try {
        const r = await requestViaProxy({ proxyUrl, url: `${base}${requestPath}`, method: "POST", headers, body: payload, timeoutMs });
        let parsed = r.text;
        try {
          parsed = r.text ? JSON.parse(r.text) : {};
        } catch {
        }
        return { status: r.status, body: parsed };
      } catch (err2) {
        if (strict || !fallbackDirect) {
          throw new FatrisError("PROXY_NETWORK_ERROR", `代理请求失败（严格模式，不降级直连）：${String(err2?.message || err2).slice(0, 160)}`, { cause: err2, retryable: true });
        }
        logger?.warn?.("proxy_failed_direct_fallback", "代理请求失败，按默认策略降级直连并告警", { errorCode: err2?.code || "PROXY_ERROR", detail: String(err2?.message || err2).slice(0, 120) });
        try {
          const resp = await fetch(`${base}${requestPath}`, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
          const text = await resp.text();
          let parsed = text;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
          }
          return { status: resp.status, body: parsed };
        } catch (e2) {
          throw new FatrisError("PERMIT_NETWORK_ERROR", `许可服务网络错误：${e2.message}`, { cause: e2, retryable: true });
        }
      }
    }
  };
}
async function acquirePermit({ profile = "v9", address, privateKey, room, expectedRound, proxy = null, proxyUrl = null, proxyStrict = false, proxyFallbackDirect = false } = {}) {
  if (!ctx) throw new FatrisError("V9_NOT_CONFIGURED", "V9/FStar 许可引擎尚未配置");
  const profileId = String(profile || "v9").toLowerCase();
  const star = ctx.profiles[profileId];
  if (!star) throw new FatrisError("PROFILE_INVALID", `未知的许可通道: ${profileId}`);
  const addr = String(address || "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new FatrisError("WALLET_REQUIRED", "缺少有效钱包地址");
  if (!privateKey) throw new FatrisError("WALLET_REQUIRED", "缺少钱包私钥");
  const roomNumber = Number(room);
  if (!Number.isInteger(roomNumber) || roomNumber < 0 || roomNumber > 255) throw new FatrisError("ROOM_INVALID", "房间号无效");
  const exp = String(expectedRound ?? "");
  if (!/^\d+$/.test(exp) || BigInt(exp) <= 0n) throw new FatrisError("ROUND_REQUIRED", "缺少当前开放的 expectedRound");
  const walletKey = addr.toLowerCase();
  const key = `${profileId}|${walletKey}`;
  let acct = accounts.get(key);
  if (!acct) {
    acct = newAccount(addr, profileId);
    accounts.set(key, acct);
  }
  if (acct.pausedUntil && acct.pausedUntil > Date.now()) {
    throw new CaptchaPausedError(`${star.label} 验证码暂停窗口内（原因: ${acct.pauseReason || "paused"}），到期后自动恢复`, { pausedUntil: acct.pausedUntil, reason: acct.pauseReason || "paused" });
  }
  const delay = deterministicDelay(`${profileId}|${walletKey}`, roomNumber, exp);
  if (delay > 0) await sleep(delay);
  let proxySpec = null;
  if (proxy && typeof proxy === "object") proxySpec = { id: proxy.id || null, url: proxy.url || proxy.proxy || proxy.server || null, label: proxy.label || null, timeoutMs: proxy.timeoutMs || null };
  else if (proxy) proxySpec = { url: String(proxy) };
  else if (proxyUrl) proxySpec = { url: String(proxyUrl) };
  if (proxySpec && !proxySpec.url) proxySpec = null;
  acct.proxy = proxySpec;
  acct.proxyKey = proxyKeyOf(proxySpec);
  if (ctx.browser.auto) await ensureAccountPage(acct);
  let transport;
  const pageUsable = Boolean(acct.page) && acct.browserKey === acct.proxyKey;
  if (pageUsable) {
    transport = pageTransportFor(acct);
  } else if (proxySpec) {
    transport = createProxiedTransport({
      baseUrl: star.apiBase,
      proxyUrl: proxySpec.url,
      timeoutMs: proxySpec.timeoutMs || 3e4,
      strict: Boolean(proxyStrict),
      fallbackDirect: proxyFallbackDirect === true,
      headersBuilder: ({ token }) => buildMinimalHeaders({ token }),
      logger: ctx.logger
    });
  } else {
    transport = createNodeTransport({
      baseUrl: star.apiBase,
      fetchImpl: fetch,
      timeoutMs: 3e4,
      headersBuilder: ({ token }) => buildMinimalHeaders({ token })
    });
  }
  if (!acct.client || acct.clientTransportKind !== transport.kind) {
    const wallet = new LocalWalletAdapter({ privateKey });
    if (wallet.address.toLowerCase() !== walletKey) throw new FatrisError("WALLET_ADDRESS_MISMATCH", "私钥与账号地址不一致，拒绝签名");
    acct.client = new EntryPermitClient({
      baseUrl: star.apiBase,
      walletAddress: addr,
      wallet,
      transport,
      logger: ctx.logger,
      maxAuthRetries: 1,
      captchaManager: captchaFor(acct),
      captchaRefreshBody: star.captchaRefreshBody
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
    } catch (err2) {
      if (err2?.code === "CAPTCHA_PAUSED" || err2?.code === "USER_CANCELLED" || err2?.code === "CAPTCHA_STRATEGY_DISABLED" || err2?.code === "MANUAL_UNAVAILABLE" || err2?.code === "CAPTCHA_SOLVER_UNAVAILABLE") {
        const snap = acct.captchaManager?.snapshot?.() || {};
        acct.pausedUntil = Number(err2.pausedUntil || snap.pausedUntil) || Date.now() + ctx.captcha.pauseMs;
        acct.pauseReason = err2.reason || snap.pauseReason || err2.code || "paused";
        ctx.logger.warn("captcha_paused_account", `[${star.label}] 账号 ${addr.slice(0, 10)}… 验证码暂停约 ${Math.ceil((acct.pausedUntil - Date.now()) / 1e3)} 秒（原因 ${acct.pauseReason}）；不影响其他账号和其他星。`);
      }
      throw err2;
    }
  };
  const prevLock = acct.lock || Promise.resolve();
  const chained = prevLock.then(runPermit, runPermit);
  acct.lock = chained.catch(() => {
  });
  raw = await chained;
  const valid = validatePermit(raw, { wallet: addr, room: roomNumber, expectedRound: exp, nowSec: Math.floor(Date.now() / 1e3) });
  return { profile: profileId, permit: valid.permit, signature: valid.signature };
}
function getStatus() {
  if (!ctx) return { configured: false };
  const bsList = [...browsers.values()];
  const main = browsers.get("direct") || bsList[0] || null;
  const extHandle = main && main.handle && main.handle.extension ? main.handle.extension : bsList.find((b) => b.handle && b.handle.extension)?.handle.extension || null;
  return {
    configured: true,
    version: ctx.version,
    browserAuto: ctx.browser.auto,
    browserReady: bsList.some((bs) => Boolean(bs.handle)),
    browserDisabledUntil: main?.disabledUntil || 0,
    browsers: bsList.map((bs) => ({
      key: bs.key,
      proxy: maskProxyForLog(bs.proxy),
      ready: Boolean(bs.handle),
      disabledUntil: bs.disabledUntil || 0,
      lastError: bs.lastError || null,
      tunnels: bs.relay ? bs.relay.stats.tunnels : 0,
      relayFailed: bs.relay ? bs.relay.stats.failed : 0
    })),
    extension: extHandle ? {
      mode: extHandle.mode || ctx.browser.extensionMode,
      requested: Boolean(extHandle.requested),
      loaded: Boolean(extHandle.loaded),
      id: extHandle.id || null,
      degraded: Boolean(extHandle.degraded),
      degradedReason: extHandle.degradedReason || null
    } : null,
    accounts: [...accounts.values()].map((a) => ({
      profile: a.profile,
      address: a.address,
      page: Boolean(a.page),
      transport: a.page ? "page" : "node",
      proxy: a.proxyKey || "direct",
      pausedUntil: a.pausedUntil || 0,
      envId: a.env?.id || null
    })),
    lastError: main?.lastError || null
  };
}
async function close() {
  const list = [...browsers.values()];
  browsers = /* @__PURE__ */ new Map();
  for (const bs of list) {
    const h = bs.handle;
    bs.handle = null;
    if (h) {
      try {
        await h.close();
      } catch {
      }
    }
    if (bs.relay) {
      try {
        await bs.relay.close();
      } catch {
      }
      bs.relay = null;
    }
  }
  accounts = /* @__PURE__ */ new Map();
}
var _test = {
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
  createProxiedTransport
};
var ops = ops_exports;
globalThis.__FTSV9 = {
  configure,
  acquirePermit,
  getStatus,
  close,
  ops: ops_exports,
  _test
};
var entry_default = globalThis.__FTSV9;
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  OPS,
  _test,
  acquirePermit,
  close,
  configure,
  getStatus,
  ops
});
