import crypto from 'node:crypto';
import { extensionIdFromPublicKeyDer } from './extension-identity.mjs';

export const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
export const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'ascii');

export function encodeVarint(value) {
  let n = BigInt(value);
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

export function decodeVarint(buf, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error('varint truncated');
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > 70n) throw new Error('varint too long');
  }
}

export function encodeFieldBytes(fieldNumber, bytes) {
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([encodeVarint((BigInt(fieldNumber) << 3n) | 2n), encodeVarint(payload.length), payload]);
}

export function encodeFieldVarint(fieldNumber, value) {
  return Buffer.concat([encodeVarint((BigInt(fieldNumber) << 3n) | 0n), encodeVarint(value)]);
}

export function parseProtoFields(buffer) {
  const fields = [];
  let pos = 0;
  while (pos < buffer.length) {
    const key = decodeVarint(buffer, pos);
    pos = key.next;
    const fieldNumber = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    if (wireType === 0) {
      const v = decodeVarint(buffer, pos);
      fields.push({ fieldNumber, wireType, value: v.value });
      pos = v.next;
    } else if (wireType === 2) {
      const len = decodeVarint(buffer, pos);
      pos = len.next;
      const end = pos + Number(len.value);
      if (end > buffer.length) throw new Error('length-delimited field exceeds buffer');
      fields.push({ fieldNumber, wireType, value: buffer.subarray(pos, end) });
      pos = end;
    } else if (wireType === 1) {
      fields.push({ fieldNumber, wireType, value: buffer.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 5) {
      fields.push({ fieldNumber, wireType, value: buffer.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

function publicKeyDerFromPem(pem) {
  return crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
}

/**
 * Build a CRX3 package. Layout: "Cr24" | uint32le(3) | uint32le(headerLen) | CrxFileHeader | zip.
 * CrxFileHeader: sha256_with_rsa(proof{public_key,signature}) + signed_header_data(SignedData{crx_id}).
 * RSA-SHA256 PKCS#1 v1.5 signature covers:
 *   "CRX3 SignedData\0" | uint32le(len(signed_header_data)) | signed_header_data | zip.
 */
export function buildCrx3({ zip, privateKeyPem, publicKeyPem = null }) {
  if (!Buffer.isBuffer(zip) || zip.length === 0) throw new Error('zip archive must be a non-empty Buffer');
  const publicKeyDer = publicKeyPem ? publicKeyDerFromPem(publicKeyPem) : crypto.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' });
  const crxId = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  const signedHeaderData = encodeFieldBytes(1, crxId);
  const signedPayload = Buffer.concat([CRX3_SIGNED_DATA_PREFIX, uint32le(signedHeaderData.length), signedHeaderData, zip]);
  const signature = crypto.sign('sha256', signedPayload, { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING });
  const proof = Buffer.concat([encodeFieldBytes(1, publicKeyDer), encodeFieldBytes(2, signature)]);
  const header = Buffer.concat([encodeFieldBytes(2, proof), encodeFieldBytes(10000, signedHeaderData)]);
  const crx = Buffer.concat([CRX3_MAGIC, uint32le(3), uint32le(header.length), header, zip]);
  return {
    buffer: crx,
    crxId: crxId.toString('hex'),
    extensionId: extensionIdFromPublicKeyDer(publicKeyDer),
    headerLength: header.length,
    zipOffset: 12 + header.length,
    publicKeyDer,
    signature,
  };
}

export function uint32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(Number(n) >>> 0, 0);
  return b;
}

/** Parse and cryptographically verify a CRX3 archive. */
export function parseCrx3(crx, { verify = true } = {}) {
  const buf = Buffer.isBuffer(crx) ? crx : Buffer.from(crx);
  if (buf.length < 16 || !buf.subarray(0, 4).equals(CRX3_MAGIC)) throw new Error('not a CRX3 file (bad magic)');
  const version = buf.readUInt32LE(4);
  if (version !== 3) throw new Error(`unsupported CRX version ${version}`);
  const headerLength = buf.readUInt32LE(8);
  const zipOffset = 12 + headerLength;
  if (zipOffset > buf.length) throw new Error('CRX header length exceeds file');
  const header = buf.subarray(12, zipOffset);
  const zip = buf.subarray(zipOffset);
  if (zip.length < 4 || zip[0] !== 0x50 || zip[1] !== 0x4b) throw new Error('embedded ZIP signature missing');
  const fields = parseProtoFields(header);
  const proofs = fields.filter((f) => f.fieldNumber === 2).map((f) => {
    const pf = parseProtoFields(f.value);
    return {
      publicKey: pf.find((x) => x.fieldNumber === 1)?.value || null,
      signature: pf.find((x) => x.fieldNumber === 2)?.value || null,
    };
  });
  const signedField = fields.find((f) => f.fieldNumber === 10000);
  if (!signedField) throw new Error('CRX3 header has no signed_header_data');
  const signedHeaderData = signedField.value;
  const signedFields = parseProtoFields(signedHeaderData);
  const crxIdBytes = signedFields.find((f) => f.fieldNumber === 1)?.value || null;
  if (!crxIdBytes || crxIdBytes.length !== 16) throw new Error('CRX3 signed_header_data has no 16-byte crx_id');
  const proof = proofs.find((p) => p.publicKey && p.signature);
  if (!proof) throw new Error('CRX3 header has no RSA proof');
  const publicKeyDer = proof.publicKey;
  const computedCrxId = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  const signedPayload = Buffer.concat([CRX3_SIGNED_DATA_PREFIX, uint32le(signedHeaderData.length), signedHeaderData, zip]);
  let signatureValid = false;
  try {
    const key = crypto.createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
    signatureValid = crypto.verify('sha256', signedPayload, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, proof.signature);
  } catch { signatureValid = false; }
  const crxIdMatches = computedCrxId.equals(crxIdBytes);
  const zipHash = crypto.createHash('sha256').update(zip).digest('hex');
  return {
    version,
    headerLength,
    zipOffset,
    zip,
    zipSha256: zipHash,
    crxId: crxIdBytes.toString('hex'),
    extensionId: extensionIdFromPublicKeyDer(publicKeyDer),
    publicKeyDer,
    signatureValid,
    crxIdMatches,
    proofCount: proofs.length,
    ok: verify ? signatureValid && crxIdMatches && computedCrxId.equals(crxIdBytes) : true,
  };
}

