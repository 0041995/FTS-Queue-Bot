#!/usr/bin/env node
/**
 * FTS-Queue-Bot — build the optional "Fatris Page Bridge" MV3 extension.
 *
 *   node build/build-extension.mjs            build dist artifacts (needs the local signing key)
 *   node build/build-extension.mjs --verify   verify existing dist artifacts (needs no private key)
 *
 * Inputs:
 *   VERSION                                  single source of truth for the version (e.g. 1.11.0)
 *   extension/**                             extension source (manifest.json has NO key on purpose)
 *   build/extension-key.pem                  persistent RSA signing key (LOCAL ONLY, never committed/distributed)
 *   build/extension-id.lock.json             pinned extension ID / public key hash (committed)
 *
 * Outputs (all committed except the key):
 *   dist/extension/**                        unpacked extension with the public key injected into manifest.key
 *   dist/autofts-extension-<version>.zip     deterministic ZIP of the runtime files only
 *   dist/autofts-extension-<version>.crx     CRX3 (RSA-SHA256) signed by the persistent key
 *   dist/extension-id.txt / .json            ID + hashes of the generated artifacts
 *   dist/extension-public-key.pem            public half of the signing key (SPKI PEM)
 *
 * Dependencies: Node >= 20 and fflate@0.8.2 (the only runtime import outside Node built-ins).
 * This repository intentionally has no package.json, so install it locally without saving, e.g.
 *   npm install --prefix . fflate@0.8.2 --no-save --ignore-scripts
 * or place node_modules/fflate here / expose another copy through NODE_PATH (see loadFflate below).
 *
 * The build never imports src/core.js or anything outside build/ + extension/ + VERSION, and never
 * touches the system-script artifacts in dist/ (only dist/extension and the extension payload files).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extensionIdFromPublicKeyDer, extensionIdFromManifestKey, isExtensionId } from './extension-identity.mjs';
import { buildCrx3, parseCrx3 } from './extension-package.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUILD_DIR = path.join(ROOT, 'build');
const DIST_DIR = path.join(ROOT, 'dist');
const EXT_SRC_DIR = path.join(ROOT, 'extension');
const EXT_DIST_DIR = path.join(DIST_DIR, 'extension');
const KEY_FILE = path.join(BUILD_DIR, 'extension-key.pem');
const LOCK_FILE = path.join(BUILD_DIR, 'extension-id.lock.json');
const VERSION_FILE = path.join(ROOT, 'VERSION');

/** The public ID is a project constant: a different key must never silently change it. */
const FIXED_EXTENSION_ID = 'ngpbbjlfpnheagpianioeohabfhgheld';
const ARTIFACT_PREFIX = 'autofts-extension';
const TARGET_ORIGINS = ['https://fatris.fans/*', 'http://127.0.0.1/*', 'http://localhost/*'];
const ALLOWED_PERMISSIONS = ['storage'];

/**
 * Fixed wall-clock timestamp written into every ZIP entry. fflate encodes DOS timestamps from the
 * *local* calendar fields of the Date, so a local-time string (no timezone offset) yields the same
 * encoded bytes on every machine/timezone. Noon avoids any midnight DST edge cases.
 */
const FIXED_ZIP_MTIME = '2026-01-01T12:00:00';
const ZIP_LEVEL = 6;

/** Directories that are developer-only and must never be shipped inside the extension. */
const RUNTIME_EXCLUDED_PREFIXES = ['test/', 'scripts/', 'node_modules/'];
const RUNTIME_IGNORED_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Names that must never be packaged, even if somebody drops one into extension/. */
const FORBIDDEN_RUNTIME_NAME_PATTERNS = [
  /(^|\/)\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(?:extension-key|private[-_.]?key|id_rsa|id_ed25519)(?:\.|$)/i,
  /(^|\/)[^/]*(?:wallet|mnemonic|seed[-_.]?phrase|secret)[^/]*$/i,
  /(^|\/)package(?:-lock)?\.json$/i,
];

const PRIVATE_KEY_MARKER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const TEXT_FILE_PATTERN = /\.(?:js|mjs|cjs|json|md|txt|html|htm|css|svg)$/i;

// ---------------------------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------------------------

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeFile(file, data, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode });
  try { fs.chmodSync(file, mode); } catch { /* Windows */ }
}

function listFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
  }
  return out;
}

function assertSafeRelative(rel) {
  check(typeof rel === 'string' && rel.length > 0, `invalid relative path in runtime file set: ${JSON.stringify(rel)}`);
  check(!rel.includes('\\') && !path.posix.isAbsolute(rel) && !rel.split('/').includes('..'),
    `unsafe relative path in runtime file set: ${rel}`);
}

function isExcludedSource(rel) {
  if (RUNTIME_EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return true;
  return RUNTIME_IGNORED_BASENAMES.has(path.posix.basename(rel));
}

function assertNoPrivateKeyText(rel, bytes) {
  if (!TEXT_FILE_PATTERN.test(rel)) return;
  const text = Buffer.from(bytes).toString('utf8');
  check(!PRIVATE_KEY_MARKER.test(text), `private key material found in text file: ${rel}`);
}

function assertSameFileSet(actual, expected, context) {
  const a = [...actual].sort(compareCodePoints);
  const b = [...expected].sort(compareCodePoints);
  check(new Set(a).size === actual.length, `${context}: duplicate entries`);
  check(JSON.stringify(a) === JSON.stringify(b),
    `${context} mismatch:\n  expected: ${b.join(', ')}\n  actual:   ${a.join(', ')}`);
}

// ---------------------------------------------------------------------------------------------
// Inputs and contract validation
// ---------------------------------------------------------------------------------------------

function readVersion() {
  const raw = fs.readFileSync(VERSION_FILE, 'utf8').replace(/^\uFEFF/, '').trim();
  check(/^\d+\.\d+\.\d+$/.test(raw), `VERSION must be a plain semver string, got ${JSON.stringify(raw)}`);
  return raw;
}

/** Exactly the files that ship in the unpacked extension, the ZIP and (plus CRX header) the CRX. */
function runtimeFileSet(manifest) {
  const set = new Set([
    'manifest.json',
    'background.js',
    'content.js',
    'page-bridge.js',
    'src/protocol.js',
    'README.md',
  ]);
  for (const entry of manifest.content_scripts || []) {
    for (const js of entry.js || []) set.add(js);
  }
  for (const icon of Object.values(manifest.icons || {})) set.add(icon);
  for (const icon of Object.values(manifest.action?.default_icon || {})) set.add(icon);
  return [...set].sort(compareCodePoints);
}

function validateManifest(manifest, version, { source, manifestKey = null }) {
  const where = source ? 'extension/manifest.json' : 'dist extension manifest.json';
  check(manifest && typeof manifest === 'object' && !Array.isArray(manifest), `${where}: not a JSON object`);
  check(manifest.manifest_version === 3, `${where}: manifest_version must be 3`);
  check(manifest.version === version, `${where}: version ${JSON.stringify(manifest.version)} != VERSION ${version}`);
  check(typeof manifest.name === 'string' && manifest.name.length > 0, `${where}: missing name`);
  check(manifest.minimum_chrome_version === '111', `${where}: minimum_chrome_version must be 111`);
  check(JSON.stringify(manifest.permissions) === JSON.stringify(ALLOWED_PERMISSIONS),
    `${where}: permissions must stay ${JSON.stringify(ALLOWED_PERMISSIONS)}`);
  const hosts = Array.isArray(manifest.host_permissions) ? [...manifest.host_permissions].sort(compareCodePoints) : [];
  check(JSON.stringify(hosts) === JSON.stringify([...TARGET_ORIGINS].sort(compareCodePoints)),
    `${where}: host_permissions must stay exactly ${TARGET_ORIGINS.join(', ')}`);
  for (const forbiddenField of [
    'update_url', 'optional_permissions', 'externally_connectable', 'web_accessible_resources',
    'options_page', 'options_ui', 'devtools_page', 'side_panel',
  ]) {
    check(!Object.prototype.hasOwnProperty.call(manifest, forbiddenField), `${where}: forbidden field ${forbiddenField}`);
  }
  check(manifest.background?.service_worker === 'background.js' && manifest.background?.type === 'module',
    `${where}: background must be the background.js module service worker`);
  check(manifest.action && !manifest.action.default_popup, `${where}: action with no popup is expected`);
  check(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 2,
    `${where}: exactly two content scripts expected`);
  for (const entry of manifest.content_scripts) {
    check(entry.run_at === 'document_start' && entry.all_frames === false, `${where}: content script timing/frame contract changed`);
    const matches = [...entry.matches].sort(compareCodePoints);
    check(JSON.stringify(matches) === JSON.stringify([...TARGET_ORIGINS].sort(compareCodePoints)),
      `${where}: content script matches must stay exactly ${TARGET_ORIGINS.join(', ')}`);
  }
  const mainWorld = manifest.content_scripts.find((entry) => (entry.js || []).includes('page-bridge.js'));
  const isolatedWorld = manifest.content_scripts.find((entry) => (entry.js || []).includes('content.js'));
  check(mainWorld?.world === 'MAIN' && isolatedWorld?.world === 'ISOLATED',
    `${where}: page-bridge.js must be MAIN and content.js must be ISOLATED`);
  check(JSON.stringify(manifest.icons) === JSON.stringify(manifest.action.default_icon),
    `${where}: icons and action.default_icon must match`);
  check(Object.keys(manifest.icons || {}).join(',') === '16,32,48,128', `${where}: icon sizes must be 16/32/48/128`);

  if (source) {
    check(!Object.prototype.hasOwnProperty.call(manifest, 'key'),
      'extension/manifest.json must NOT contain "key"; the build injects the public key into dist/ only');
    const text = JSON.stringify(manifest);
    check(!/"(?:private_key|privateKey|mnemonic|seed_phrase|secret)"\s*:/.test(text),
      'extension/manifest.json contains secret-like fields');
  } else {
    check(typeof manifestKey === 'string' && manifestKey.length > 0, 'manifestKey is required for the runtime manifest');
    check(manifest.key === manifestKey, 'dist manifest.key does not equal the base64 SPKI public key derived from the signing key/lock');
    check(extensionIdFromManifestKey(manifest.key) === FIXED_EXTENSION_ID,
      `dist manifest.key derives extension ID ${extensionIdFromManifestKey(manifest.key)}, expected ${FIXED_EXTENSION_ID}`);
  }
}

/** The JS bundles hard-code the same version as manifest/background; a mismatch would be a silent bug. */
function assertSourceVersionConstants(version) {
  const probes = [
    ['src/protocol.js', /export const EXTENSION_VERSION = '([^']+)';/],
    ['page-bridge.js', /const VERSION = '([^']+)';/],
    ['content.js', /const VERSION = '([^']+)';/],
  ];
  for (const [rel, pattern] of probes) {
    const source = fs.readFileSync(path.join(EXT_SRC_DIR, rel), 'utf8');
    const match = pattern.exec(source);
    check(match, `cannot find the version constant in extension/${rel}`);
    check(match[1] === version, `extension/${rel} version constant ${match[1]} != VERSION ${version}`);
  }
}

/**
 * Resolve fflate. Normal ESM resolution from this file finds <repo>/node_modules/fflate (or an
 * ancestor). As a convenience for local builds without installing, NODE_PATH entries and
 * FFLATE_MODULE_PATH are also honoured when they point at a fflate package/directory.
 */
async function loadFflate() {
  try {
    const mod = await import('fflate');
    if (mod && typeof mod.zipSync === 'function' && typeof mod.unzipSync === 'function') return mod;
  } catch { /* try the explicit fallbacks below */ }

  const candidates = [];
  if (process.env.FFLATE_MODULE_PATH) {
    const raw = process.env.FFLATE_MODULE_PATH;
    candidates.push(raw, path.join(raw, 'esm', 'index.mjs'), path.join(raw, 'fflate', 'esm', 'index.mjs'));
  }
  for (const dir of String(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'fflate', 'esm', 'index.mjs'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const mod = await import(pathToFileURL(path.resolve(candidate)).href);
        if (mod && typeof mod.zipSync === 'function' && typeof mod.unzipSync === 'function') return mod;
      }
    } catch { /* try the next candidate */ }
  }
  throw new Error(
    'Cannot load fflate@0.8.2. Install it locally (no package.json is committed): ' +
    '`npm install --prefix . fflate@0.8.2 --no-save --ignore-scripts`, or point NODE_PATH at a directory that contains fflate/.',
  );
}

// ---------------------------------------------------------------------------------------------
// Signing key, public key and pinned ID lock
// ---------------------------------------------------------------------------------------------

function loadPrivateKeyPem() {
  const envPem = process.env.FTS_EXTENSION_KEY_PEM || process.env.FATRIS_EXTENSION_KEY_PEM;
  if (envPem) {
    const pem = envPem.replace(/\\n/g, '\n');
    check(PRIVATE_KEY_MARKER.test(pem), 'FTS_EXTENSION_KEY_PEM / FATRIS_EXTENSION_KEY_PEM does not contain a PEM private key');
    return pem;
  }
  check(fs.existsSync(KEY_FILE),
    'Missing extension signing key: build/extension-key.pem is intentionally not committed. ' +
    'Use the prebuilt dist + `node build/build-extension.mjs --verify`, restore the persistent key locally, ' +
    'or inject it through FTS_EXTENSION_KEY_PEM. A new key changes the fixed ID and is rejected by build/extension-id.lock.json.');
  return fs.readFileSync(KEY_FILE, 'utf8');
}

function publicKeyFromPrivateKey(privateKeyPem) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  check(privateKey.asymmetricKeyType === 'rsa', `extension signing key must be RSA, got ${privateKey.asymmetricKeyType}`);
  const publicKey = crypto.createPublicKey(privateKey);
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const extensionId = extensionIdFromPublicKeyDer(publicKeyDer);
  check(isExtensionId(extensionId) && extensionId === FIXED_EXTENSION_ID,
    `signing key derives extension ID ${extensionId}, but the fixed ID is ${FIXED_EXTENSION_ID}; refusing to build`);
  return { publicKeyDer, publicKeyPem, extensionId, publicKeySha256: sha256(publicKeyDer) };
}

/** Validate the lock on its own (no private key needed): ID constant, hash and PEM must agree. */
function validateLock(lock) {
  check(lock && typeof lock === 'object' && !Array.isArray(lock), 'build/extension-id.lock.json is not an object');
  check(lock.extensionId === FIXED_EXTENSION_ID && isExtensionId(lock.extensionId),
    `extension-id lock ID ${JSON.stringify(lock.extensionId)} != fixed ID ${FIXED_EXTENSION_ID}`);
  check(typeof lock.publicKeyPem === 'string' && lock.publicKeyPem.includes('BEGIN PUBLIC KEY'),
    'extension-id lock has no publicKeyPem');
  const der = crypto.createPublicKey(lock.publicKeyPem).export({ type: 'spki', format: 'der' });
  check(extensionIdFromPublicKeyDer(der) === FIXED_EXTENSION_ID,
    'extension-id lock publicKeyPem does not derive the fixed extension ID');
  check(sha256(der) === lock.publicKeySha256, 'extension-id lock publicKeySha256 does not match its publicKeyPem');
  return der;
}

/** Build-time pinning: the lock must exist (or be bootstrapped for the fixed ID only) and match the key. */
function checkKeyAgainstLock(key) {
  if (!fs.existsSync(LOCK_FILE)) {
    const created = { extensionId: key.extensionId, publicKeySha256: key.publicKeySha256, publicKeyPem: key.publicKeyPem };
    writeFile(LOCK_FILE, JSON.stringify(created, null, 2) + '\n');
    console.log(`[extension] wrote extension ID lock: ${path.relative(ROOT, LOCK_FILE)} (${key.extensionId})`);
    return created;
  }
  const lock = readJson(LOCK_FILE);
  const lockDer = validateLock(lock);
  check(lock.extensionId === key.extensionId,
    `fixed extension ID changed: lock=${lock.extensionId} current=${key.extensionId}. Refusing to rebuild with a different key.`);
  check(lock.publicKeySha256 === key.publicKeySha256, 'extension public key hash changed from lock');
  check(lock.publicKeyPem.trim() === key.publicKeyPem.trim(), 'extension public key PEM changed from lock');
  check(lockDer.equals(key.publicKeyDer), 'extension public key DER changed from lock');
  return lock;
}

// ---------------------------------------------------------------------------------------------
// Deterministic ZIP + private-key leak checks
// ---------------------------------------------------------------------------------------------

/** files: [{ rel, bytes }] -> canonical ZIP bytes (sorted names, fixed mtime, fixed level). */
function buildCanonicalZip(fflate, files) {
  const entries = {};
  const sorted = [...files].sort((a, b) => compareCodePoints(a.rel, b.rel));
  for (const { rel, bytes } of sorted) {
    entries[rel] = [new Uint8Array(bytes), { level: ZIP_LEVEL, mtime: FIXED_ZIP_MTIME }];
  }
  return Buffer.from(fflate.zipSync(entries, { level: ZIP_LEVEL }));
}

/**
 * Extra guard against shipping the signing key: every long base64 body line of the private key PEM
 * must be absent from the ZIP, the CRX and the public-key file. (The public key itself is expected
 * in the manifest, the CRX header and dist/extension-public-key.pem.)
 */
function assertPrivateKeyMaterialAbsent(privateKeyPem, artifacts) {
  const bodyLines = privateKeyPem
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 40 && !line.startsWith('-----'));
  check(bodyLines.length > 0, 'signing key PEM has no base64 body to check');
  for (const { name, bytes } of artifacts) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    for (const line of bodyLines) {
      check(!buf.includes(Buffer.from(line, 'ascii')), `private key material leaked into ${name}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------

function build(fflate, version) {
  // 1) Source contract: manifest version, pinned permissions/origins, version constants, runtime set.
  const srcManifestBytes = fs.readFileSync(path.join(EXT_SRC_DIR, 'manifest.json'));
  check(!PRIVATE_KEY_MARKER.test(srcManifestBytes.toString('utf8')), 'extension/manifest.json contains private key material');
  const srcManifest = JSON.parse(srcManifestBytes.toString('utf8'));
  validateManifest(srcManifest, version, { source: true });
  assertSourceVersionConstants(version);
  const names = runtimeFileSet(srcManifest);
  for (const rel of names) assertSafeRelative(rel);

  const sourceFiles = listFiles(EXT_SRC_DIR);
  const sourceByRel = new Map(sourceFiles.map((file) => [file.rel, file.full]));
  for (const file of sourceFiles) {
    if (isExcludedSource(file.rel)) continue;
    check(!FORBIDDEN_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(file.rel)),
      `refusing to package forbidden/sensitive file from extension/: ${file.rel}`);
    check(names.includes(file.rel),
      `extension/${file.rel} is not in the runtime file set derived from manifest.json; ` +
      'add it to the manifest or remove it so the shipped file set stays explicit');
  }
  for (const rel of names) {
    check(sourceByRel.has(rel), `extension/${rel} is required by the runtime file set but is missing`);
    check(!FORBIDDEN_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(rel)), `forbidden runtime file name: ${rel}`);
    assertNoPrivateKeyText(rel, fs.readFileSync(sourceByRel.get(rel)));
  }

  // 2) Signing key -> public key -> pinned ID -> lock.
  const privateKeyPem = loadPrivateKeyPem();
  const key = publicKeyFromPrivateKey(privateKeyPem);
  checkKeyAgainstLock(key);
  const manifestKey = key.publicKeyDer.toString('base64');
  check(extensionIdFromManifestKey(manifestKey) === key.extensionId, 'manifest key does not derive the pinned extension ID');

  // 3) Unpacked extension with the public key injected into the manifest only (source stays keyless).
  const outManifestBytes = Buffer.from(JSON.stringify({ ...srcManifest, key: manifestKey }, null, 2) + '\n', 'utf8');
  const runtimeBytes = new Map();
  for (const rel of names) {
    runtimeBytes.set(rel, rel === 'manifest.json' ? outManifestBytes : fs.readFileSync(sourceByRel.get(rel)));
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.rmSync(EXT_DIST_DIR, { recursive: true, force: true });
  for (const rel of names) writeFile(path.join(EXT_DIST_DIR, rel), runtimeBytes.get(rel));

  // 4) ZIP (deterministic) + CRX3 (RSA-SHA256, PKCS#1 v1.5 signatures are deterministic).
  const zipName = `${ARTIFACT_PREFIX}-${version}.zip`;
  const crxName = `${ARTIFACT_PREFIX}-${version}.crx`;
  const zipPath = path.join(DIST_DIR, zipName);
  const crxPath = path.join(DIST_DIR, crxName);
  for (const stale of [zipPath, crxPath]) fs.rmSync(stale, { force: true });

  const zipBytes = buildCanonicalZip(fflate, names.map((rel) => ({ rel, bytes: runtimeBytes.get(rel) })));
  writeFile(zipPath, zipBytes);
  const crx = buildCrx3({ zip: zipBytes, privateKeyPem });
  writeFile(crxPath, crx.buffer);

  // 5) Public metadata (never the private key).
  writeFile(path.join(DIST_DIR, 'extension-id.txt'), key.extensionId + '\n');
  writeFile(path.join(DIST_DIR, 'extension-public-key.pem'), key.publicKeyPem);
  const crxBytes = fs.readFileSync(crxPath);
  const zipSha256 = sha256(zipBytes);
  const idJson = {
    version,
    extensionId: key.extensionId,
    publicKeySha256: key.publicKeySha256,
    manifestKeySha256: sha256(Buffer.from(manifestKey, 'base64')),
    zip: { file: zipName, sha256: zipSha256, bytes: zipBytes.length },
    crx: { file: crxName, sha256: sha256(crxBytes), bytes: crxBytes.length, crxId: crx.crxId },
  };
  writeFile(path.join(DIST_DIR, 'extension-id.json'), JSON.stringify(idJson, null, 2) + '\n');

  // 6) Defense in depth: no long private-key body line may appear in any shipped artifact.
  assertPrivateKeyMaterialAbsent(privateKeyPem, [
    { name: zipName, bytes: zipBytes },
    { name: crxName, bytes: crxBytes },
    { name: 'dist/extension-public-key.pem', bytes: Buffer.from(key.publicKeyPem, 'utf8') },
    { name: 'dist/extension-id.json', bytes: Buffer.from(JSON.stringify(idJson, null, 2) + '\n', 'utf8') },
    ...names.map((rel) => ({ name: `dist/extension/${rel}`, bytes: runtimeBytes.get(rel) })),
  ]);

  return { zipName, crxName, zipBytes, crxBytes, key };
}

// ---------------------------------------------------------------------------------------------
// Verification (works on a fresh clone without the private key)
// ---------------------------------------------------------------------------------------------

function verifyArtifacts(fflate, version) {
  const zipName = `${ARTIFACT_PREFIX}-${version}.zip`;
  const crxName = `${ARTIFACT_PREFIX}-${version}.crx`;
  const zipPath = path.join(DIST_DIR, zipName);
  const crxPath = path.join(DIST_DIR, crxName);
  const idTxtPath = path.join(DIST_DIR, 'extension-id.txt');
  const idJsonPath = path.join(DIST_DIR, 'extension-id.json');
  const publicKeyPath = path.join(DIST_DIR, 'extension-public-key.pem');
  for (const file of [zipPath, crxPath, idTxtPath, idJsonPath, publicKeyPath, path.join(EXT_DIST_DIR, 'manifest.json')]) {
    check(fs.existsSync(file), `missing extension artifact: ${path.relative(ROOT, file)} (run node build/build-extension.mjs)`);
  }

  // 1) Lock and public key agree, and both derive the pinned ID. No private key is needed.
  const lock = readJson(LOCK_FILE);
  const lockDer = validateLock(lock);
  const publicKeyPem = fs.readFileSync(publicKeyPath, 'utf8');
  const publicKeyDer = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const extensionId = extensionIdFromPublicKeyDer(publicKeyDer);
  const publicKeySha256 = sha256(publicKeyDer);
  const manifestKey = publicKeyDer.toString('base64');
  check(extensionId === FIXED_EXTENSION_ID, `public key file derives ${extensionId}, expected ${FIXED_EXTENSION_ID}`);
  check(publicKeyDer.equals(lockDer), 'dist/extension-public-key.pem does not match build/extension-id.lock.json');
  check(publicKeyPem.trim() === lock.publicKeyPem.trim(), 'dist/extension-public-key.pem PEM differs from lock');
  check(publicKeySha256 === lock.publicKeySha256, 'dist public key hash differs from lock');
  check(extensionIdFromManifestKey(manifestKey) === extensionId, 'manifest key does not derive the extension ID');

  // 2) Source and dist manifests: same contract, key only in dist, canonical injected bytes.
  const srcManifest = readJson(path.join(EXT_SRC_DIR, 'manifest.json'));
  validateManifest(srcManifest, version, { source: true });
  assertSourceVersionConstants(version);
  const names = runtimeFileSet(srcManifest);
  for (const rel of names) assertSafeRelative(rel);

  const distManifestBytes = fs.readFileSync(path.join(EXT_DIST_DIR, 'manifest.json'));
  const distManifest = JSON.parse(distManifestBytes.toString('utf8'));
  validateManifest(distManifest, version, { source: false, manifestKey });
  check(extensionIdFromManifestKey(distManifest.key) === extensionId, 'dist manifest key derives a different ID');
  const expectedDistManifestBytes = Buffer.from(JSON.stringify({ ...srcManifest, key: manifestKey }, null, 2) + '\n', 'utf8');
  check(distManifestBytes.equals(expectedDistManifestBytes),
    'dist/extension/manifest.json differs from the canonical manifest built from extension/manifest.json + injected key');

  const distFiles = listFiles(EXT_DIST_DIR);
  const distNames = distFiles.map((file) => file.rel);
  assertSameFileSet(distNames, names, 'dist/extension file set');
  for (const file of distFiles) {
    check(!FORBIDDEN_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(file.rel)),
      `forbidden/sensitive file inside dist/extension: ${file.rel}`);
    const bytes = fs.readFileSync(file.full);
    assertNoPrivateKeyText(`dist/extension/${file.rel}`, bytes);
    if (file.rel !== 'manifest.json') {
      const srcPath = path.join(EXT_SRC_DIR, file.rel);
      check(fs.existsSync(srcPath) && fs.readFileSync(srcPath).equals(bytes),
        `dist/extension/${file.rel} is stale or differs from extension/${file.rel}; rebuild the extension`);
    }
  }
  for (const file of listFiles(EXT_SRC_DIR)) {
    if (isExcludedSource(file.rel)) continue;
    check(!FORBIDDEN_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(file.rel)),
      `forbidden/sensitive file inside extension/: ${file.rel}`);
    check(names.includes(file.rel), `extension/${file.rel} is not part of the explicit runtime file set; rebuild contract needed`);
  }

  // 3) ZIP: exact same file set/bytes as dist/extension, correct manifest, no dev/sensitive files,
  //    and byte-identical to a canonical rebuild with the fixed timestamp/order/level.
  const zipBytes = fs.readFileSync(zipPath);
  check(zipBytes.length > 4 && zipBytes[0] === 0x50 && zipBytes[1] === 0x4b, `${zipName} is not a ZIP file`);
  check(!PRIVATE_KEY_MARKER.test(zipBytes.toString('latin1')), `${zipName} contains private key text`);
  const zipFiles = fflate.unzipSync(new Uint8Array(zipBytes));
  const zipNames = Object.keys(zipFiles);
  assertSameFileSet(zipNames, names, 'ZIP file set');
  for (const rel of names) {
    check(!rel.startsWith('test/') && !rel.startsWith('scripts/') && !rel.startsWith('node_modules/'),
      `developer-only file shipped in ZIP: ${rel}`);
    check(!FORBIDDEN_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(rel)), `forbidden/sensitive file in ZIP: ${rel}`);
    check(Object.prototype.hasOwnProperty.call(zipFiles, rel), `ZIP is missing ${rel}`);
    const fromZip = Buffer.from(zipFiles[rel]);
    const fromDist = fs.readFileSync(path.join(EXT_DIST_DIR, rel));
    check(fromZip.equals(fromDist), `ZIP entry ${rel} differs from dist/extension/${rel}`);
    assertNoPrivateKeyText(`ZIP:${rel}`, fromZip);
  }
  const zipManifest = JSON.parse(Buffer.from(zipFiles['manifest.json']).toString('utf8'));
  validateManifest(zipManifest, version, { source: false, manifestKey });
  check(zipManifest.version === version, `ZIP manifest version ${zipManifest.version} != ${version}`);
  check(zipManifest.key === manifestKey, 'ZIP manifest.key differs from the injected public key');
  check(extensionIdFromManifestKey(zipManifest.key) === extensionId, 'ZIP manifest.key derives a different extension ID');
  const rebuiltZip = buildCanonicalZip(fflate, names.map((rel) => ({ rel, bytes: Buffer.from(zipFiles[rel]) })));
  check(rebuiltZip.equals(zipBytes),
    `${zipName} is not byte-identical to its canonical deterministic rebuild (fixed mtime/order/level); rebuild it`);

  // 4) CRX3: header layout, RSA-SHA256 signature, crx_id, public key, embedded ZIP fidelity.
  const crxBytes = fs.readFileSync(crxPath);
  check(!PRIVATE_KEY_MARKER.test(crxBytes.toString('latin1')), `${crxName} contains private key text`);
  const crx = parseCrx3(crxBytes);
  check(crx.version === 3, `CRX version ${crx.version} != 3`);
  check(crx.signatureValid === true, 'CRX3 RSA-SHA256 signature is invalid');
  check(crx.crxIdMatches === true, 'CRX3 signed_header_data crx_id does not match the public key hash');
  check(crx.ok === true, 'CRX3 self-verification failed');
  check(crx.extensionId === extensionId && crx.extensionId === FIXED_EXTENSION_ID,
    `CRX3 public key derives ${crx.extensionId}, expected ${extensionId}`);
  check(crx.proofCount >= 1, 'CRX3 header has no RSA proof');
  check(Buffer.from(crx.publicKeyDer).equals(publicKeyDer), 'CRX3 embedded public key differs from dist/extension-public-key.pem');
  const expectedCrxId = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16).toString('hex');
  check(crx.crxId === expectedCrxId, `CRX3 crx_id ${crx.crxId} != sha256(publicKeyDer)[:16] ${expectedCrxId}`);
  const zipSha256 = sha256(zipBytes);
  const crxSha256 = sha256(crxBytes);
  check(crx.zipSha256 === zipSha256, 'CRX3 embedded ZIP hash differs from the standalone ZIP');
  check(Buffer.from(crx.zip).equals(zipBytes), 'CRX3 embedded ZIP bytes differ from the standalone ZIP');
  check(crxBytes.subarray(crx.zipOffset).equals(zipBytes), 'CRX3 payload offset does not point at the standalone ZIP');

  // 5) Sidecar metadata must describe the actual bytes on disk.
  check(fs.readFileSync(idTxtPath, 'utf8').trim() === extensionId, 'dist/extension-id.txt does not contain the pinned extension ID');
  const idJson = readJson(idJsonPath);
  const expectedIdJson = {
    version,
    extensionId,
    publicKeySha256,
    manifestKeySha256: sha256(Buffer.from(manifestKey, 'base64')),
    zip: { file: zipName, sha256: zipSha256, bytes: zipBytes.length },
    crx: { file: crxName, sha256: crxSha256, bytes: crxBytes.length, crxId: crx.crxId },
  };
  check(JSON.stringify(idJson) === JSON.stringify(expectedIdJson),
    `dist/extension-id.json is stale or has unexpected fields:\n  expected: ${JSON.stringify(expectedIdJson)}\n  actual:   ${JSON.stringify(idJson)}`);

  return {
    version,
    extensionId,
    publicKeySha256,
    crxId: crx.crxId,
    zipName,
    zipSha256,
    zipBytes: zipBytes.length,
    crxName,
    crxSha256,
    crxBytes: crxBytes.length,
    files: names,
  };
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const known = new Set(['--verify', '--check']);
  const unknown = args.filter((arg) => !known.has(arg));
  if (unknown.length) {
    console.error(`[extension] unknown argument(s): ${unknown.join(' ')}\nusage: node build/build-extension.mjs [--verify]`);
    process.exitCode = 2;
    return;
  }
  const verifyOnly = args.includes('--verify') || args.includes('--check');
  const version = readVersion();
  const fflate = await loadFflate();

  if (verifyOnly) {
    const info = verifyArtifacts(fflate, version);
    console.log(`[extension] verify OK (no private key required): v${info.version} ${info.extensionId}`);
    console.log(`[extension]   ${info.zipName}  ${info.zipBytes} B  sha256 ${info.zipSha256}`);
    console.log(`[extension]   ${info.crxName}  ${info.crxBytes} B  sha256 ${info.crxSha256}  crx_id ${info.crxId}`);
    console.log(`[extension]   runtime files (${info.files.length}): ${info.files.join(', ')}`);
    return;
  }

  const built = build(fflate, version);
  const info = verifyArtifacts(fflate, version);
  console.log(`[extension] built FTS-Queue-Bot extension v${info.version} (fixed ID ${info.extensionId})`);
  console.log(`[extension]   dist/extension/             ${info.files.length} runtime files (manifest key injected; source manifest left keyless)`);
  console.log(`[extension]   ${info.zipName}  ${info.zipBytes} B  sha256 ${info.zipSha256}`);
  console.log(`[extension]   ${info.crxName}  ${info.crxBytes} B  sha256 ${info.crxSha256}  crx_id ${info.crxId}`);
  console.log(`[extension]   self-verification passed: CRX3 RSA-SHA256 signature, crx_id, ZIP manifest version/key, ZIP file set, pinned ID/lock, no private key material in artifacts`);
  check(built.zipName === info.zipName && built.crxName === info.crxName, 'internal error: built artifact names differ from verified names');
}

main().catch((err) => {
  console.error('[extension] FAILED:', err?.stack || err);
  process.exitCode = 1;
});
