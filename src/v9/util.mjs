import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const VERSION = '1.12.0';

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

export function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error('aborted'));
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function getByPath(obj, dotted) {
  const parts = String(dotted).split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null || !hasOwn(Object(cur), part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setByPath(obj, dotted, value) {
  const parts = String(dotted).split('.').filter(Boolean);
  if (parts.length === 0) throw new Error('empty path');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (cur[part] == null || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
      if (!/^\d+$/.test(parts[i + 1])) cur[part] = {};
      else cur[part] = [];
    }
    cur = cur[part];
  }
  cur[parts.at(-1)] = value;
  return obj;
}

export function deepClone(value) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // fall through to JSON clone
    }
  }
  return JSON.parse(JSON.stringify(value));
}

export function deepMerge(base, override) {
  if (Array.isArray(base) || Array.isArray(override)) return deepClone(override ?? base);
  if (base && override && typeof base === 'object' && typeof override === 'object') {
    const out = { ...base };
    for (const key of Object.keys(override)) {
      out[key] = key in base ? deepMerge(base[key], override[key]) : deepClone(override[key]);
    }
    return out;
  }
  return override === undefined ? deepClone(base) : deepClone(override);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (fallback !== undefined && err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

export function atomicWriteJson(file, value, { mode = 0o600 } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    // Windows does not implement POSIX mode bits reliably.
  }
  return file;
}

export function atomicWriteText(file, text, { mode = 0o600 } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    // ignored on Windows
  }
  return file;
}

export function hashSeed(input) {
  const h = crypto.createHash('sha256').update(String(input)).digest();
  return h.readUInt32LE(0) || 1;
}

/** Small deterministic PRNG. Not cryptographic. */
export function mulberry32(seed) {
  let a = (typeof seed === 'number' ? seed : hashSeed(seed)) >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomInt(rng, min, max) {
  const lo = Math.ceil(Math.min(min, max));
  const hi = Math.floor(Math.max(min, max));
  return lo + Math.floor(rng() * (hi - lo + 1));
}

export function randomBetween(rng, min, max) {
  return min + rng() * (max - min);
}

export function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length];
}

export function shortAddress(address) {
  const s = String(address || '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return s ? '<address>' : '';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

export function isAddress(value) {
  return /^0x[0-9a-fA-F]{40}$/.test(String(value || ''));
}

export function isoOrNull(value) {
  if (value == null) return null;
  const n = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
}

export function safeString(value, max = 500) {
  return String(value ?? '').slice(0, max);
}

export function normalizePathForCompare(value) {
  return path.resolve(value).toLowerCase();
}

export function withTimeout(promise, ms, label = 'operation', signal) {
  if (!ms || ms <= 0) return Promise.resolve(promise);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  const abort = new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason || new Error('aborted'));
    else signal?.addEventListener?.('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
  });
  return Promise.race([Promise.resolve(promise), timeout, abort]).finally(() => clearTimeout(timer));
}

export function parseUserAgentBrowserMajor(userAgent) {
  const m = String(userAgent || '').match(/(?:Chrome|Chromium|HeadlessChrome)\/(\d+)/);
  return m ? Number(m[1]) : null;
}

export function parseDurationMs(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const m = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return fallback;
  const n = Number(m[1]);
  const unit = (m[2] || 'ms').toLowerCase();
  return unit === 'ms' ? n : unit === 's' ? n * 1000 : unit === 'm' ? n * 60000 : n * 3600000;
}

export function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push({ absolute: full, relative: path.relative(base, full).split(path.sep).join('/') });
  }
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(file) {
  return sha256Hex(fs.readFileSync(file));
}

export function truncateMiddle(text, max = 80) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, Math.ceil(max / 2) - 1) + '…' + s.slice(-Math.floor(max / 2));
}

