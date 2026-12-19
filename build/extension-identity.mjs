import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const EXTENSION_ID_ALPHABET = 'abcdefghijklmnop';

/** Chrome extension ID = first 16 bytes of SHA-256(SPKI DER), each nibble mapped 0-f -> a-p. */
export function extensionIdFromPublicKeyDer(publicKeyDer) {
  const hash = crypto.createHash('sha256').update(publicKeyDer).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += EXTENSION_ID_ALPHABET[(hash[i] >> 4) & 0x0f] + EXTENSION_ID_ALPHABET[hash[i] & 0x0f];
  }
  return id;
}

export function extensionIdFromManifestKey(base64Key) {
  if (!base64Key) return null;
  return extensionIdFromPublicKeyDer(Buffer.from(String(base64Key), 'base64'));
}

export function publicKeyDerFromPem(pem) {
  const pub = crypto.createPublicKey(pem);
  return pub.export({ type: 'spki', format: 'der' });
}

export function extensionIdFromPem(pem) {
  return extensionIdFromPublicKeyDer(publicKeyDerFromPem(pem));
}

export function readExtensionManifest(extensionDir) {
  const file = path.join(extensionDir, 'manifest.json');
  return { file, manifest: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

export function extensionIdFromDir(extensionDir) {
  try {
    const { manifest } = readExtensionManifest(extensionDir);
    return extensionIdFromManifestKey(manifest.key);
  } catch {
    return null;
  }
}

export function isExtensionId(value) {
  return typeof value === 'string' && /^[a-p]{32}$/.test(value);
}

