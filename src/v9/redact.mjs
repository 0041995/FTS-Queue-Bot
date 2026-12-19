const SECRET_KEY_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|sessionToken|accessToken|refreshToken|privateKey|private_key|mnemonic|seed|seedPhrase|password|passwd|passphrase|walletPassword|captchaAnswer|answer|apiKey|secret|x-ui-token|signature|loginSignature|permitSignature)$/i;
const SECRET_KEY_FRAGMENT_RE = /(private.?key|secret|password|passwd|captchaAnswer|authorization|cookie|token$|apiKey|mnemonic|passphrase)/i;
const FULL_PATH_KEY_RE = /^(?:userDataDir|profileDir|walletPath|vaultPath|dataDir)$/i;
const PUBLIC_HEX_KEYS = new Set(['txHash', 'transactionHash', 'hash', 'blockHash', 'parentHash']);

export function maskAddress(address) {
  const s = String(address || '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return '';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

export function displayProfileDir(dir) {
  if (!dir) return '';
  // Paths may come from another OS (e.g. Windows userDataDir shown while running tests on Linux).
  // Split on both separators so the display never falls back to the full path.
  const parts = String(dir).split(/[\\/]+/).filter(Boolean);
  return `<profile:${parts.pop() || 'profile'}>`;
}

export function redactString(input, { publicHex = false } = {}) {
  let s = String(input ?? '');
  // Data URLs can be large; never dump captcha bitmap bytes.
  s = s.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+/g, (m) => `<redacted:image-data-url:${m.length}chars>`);
  // URL embedded credentials.
  s = s.replace(/\b((?:https?|socks5h?|wss?):\/\/)([^\s/@:]+):([^\s/@]+)@/gi, '$1<redacted>@');
  // Bearer and GitHub tokens.
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>');
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '<redacted:github-token>');
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, '<redacted:github-token>');
  // JWT-like values.
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<redacted:jwt>');
  // Login / wallet signatures (130 hex chars incl. 0x).
  s = s.replace(/\b0x[0-9a-fA-F]{128,132}\b/g, '<redacted:signature-like>');
  if (!publicHex) {
    // Any 32-byte hex in free text is treated as secret-like. Structured public hashes opt out.
    s = s.replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, '<redacted:hex64>');
  }
  // 32-byte hex without 0x is handled above too; keep long base64 secrets out of logs.
  s = s.replace(/\b[A-Za-z0-9+/]{100,}={0,2}\b/g, (m) => (/^[A-Za-z0-9+/]+={0,2}$/.test(m) && !m.startsWith('http') ? `<redacted:long-token:${m.length}chars>` : m));
  return s;
}

const HARD_SECRET_KEY_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|sessionToken|accessToken|refreshToken|privateKey|private_key|mnemonic|seed|seedPhrase|password|passwd|passphrase|walletPassword|captchaAnswer|answer|apiKey|secret|x-ui-token|signature|loginSignature|permitSignature|captchaId|externalApiKey)$/i;
const HARD_SECRET_KEY_FRAGMENT_RE = /(private.?key|secret|password|passwd|captchaAnswer|authorization|cookie|token$|apiKey|mnemonic|passphrase|signature)/i;

function isSecretKey(key) {
  return SECRET_KEY_RE.test(key) || SECRET_KEY_FRAGMENT_RE.test(key);
}

function isHardSecretKey(key) {
  return HARD_SECRET_KEY_RE.test(key) || HARD_SECRET_KEY_FRAGMENT_RE.test(key);
}

function isAddressKey(key) {
  return /^(?:address|walletAddress|player|owner|from|to)$/i.test(key);
}

export function redactValue(value, { key = '', publicHex = false, depth = 0, seen = new WeakSet(), hardOnly = false } = {}) {
  if (depth > 8) return '<max-depth>';
  if (value == null) return value;
  if (typeof value === 'string') {
    if (hardOnly ? isHardSecretKey(key) : isSecretKey(key)) return '<redacted>';
    if (FULL_PATH_KEY_RE.test(key)) return displayProfileDir(value);
    if (/^(?:url|proxyUrl|proxy|uri|endpoint)$/i.test(key)) return redactString(value);
    if (!hardOnly && isAddressKey(key) && /^0x[0-9a-fA-F]{40}$/.test(value)) return maskAddress(value);
    return redactString(value, { publicHex: publicHex || PUBLIC_HEX_KEYS.has(key) });
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return `<${typeof value}>`;
  if (typeof value === 'object') {
    if (seen.has(value)) return '<circular>';
    seen.add(value);
    if (Array.isArray(value)) {
      const out = value.map((v) => redactValue(v, { key, depth: depth + 1, seen, hardOnly }));
      seen.delete(value);
      return out;
    }
    if (value instanceof Error) {
      const out = {
        name: value.name,
        code: value.code,
        message: redactString(value.message || ''),
      };
      seen.delete(value);
      return out;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (hardOnly ? isHardSecretKey(k) : isSecretKey(k)) {
        out[k] = '<redacted>';
      } else if (FULL_PATH_KEY_RE.test(k)) {
        out[k] = displayProfileDir(v);
      } else {
        out[k] = redactValue(v, { key: k, publicHex: PUBLIC_HEX_KEYS.has(k), depth: depth + 1, seen, hardOnly });
      }
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

export function redact(input, opts = {}) {
  return redactValue(input, opts);
}

/** Strip error objects down to safe public fields for UI/logs. */
export function safeError(err) {
  if (!err) return null;
  return {
    code: String(err.code || 'ERROR'),
    message: redactString(String(err.message || err.code || 'error')).slice(0, 500),
  };
}

export { SECRET_KEY_RE, FULL_PATH_KEY_RE };
