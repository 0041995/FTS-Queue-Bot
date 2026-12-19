#!/usr/bin/env node
/**
 * Generates the decorative PNG icons referenced by manifest.json.
 * Zero dependencies: plain Node (zlib) PNG encoder + a tiny anti-aliased
 * raster drawing (dark rounded tile, gold orbit ring, gold diamond).
 *
 * Usage: node extension/scripts/generate-icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'icons');
const SUPERSAMPLE = 4;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function insideRoundedRect(x, y, size, radius) {
  const half = size / 2;
  if (Math.abs(x - half) > half || Math.abs(y - half) > half) return false;
  const dx = Math.abs(x - half) - (half - radius);
  const dy = Math.abs(y - half) - (half - radius);
  if (dx <= 0 && dy <= 0) return true;
  const qx = Math.max(dx, 0);
  const qy = Math.max(dy, 0);
  return qx * qx + qy * qy <= radius * radius;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** Returns [r, g, b, a] with 0..1 normalized channels. */
function sample(x, y, size) {
  if (!insideRoundedRect(x, y, size, size * 0.215)) return [0, 0, 0, 0];

  const t = y / size;
  let r = lerp(36, 13, t);
  let g = lerp(21, 8, t);
  let b = lerp(61, 28, t);

  const dx = x - size / 2;
  const dy = y - size / 2;
  const distance = Math.hypot(dx, dy) / size;

  // Warm glow behind the centre mark.
  const glow = Math.max(0, 1 - distance / 0.42);
  r += glow * 18;
  g += glow * 11;
  b += glow * 5;

  // Gold orbit ring.
  if (distance >= 0.246 && distance <= 0.334) {
    r = 245;
    g = 197;
    b = 66;
  }

  // Gold diamond in the centre.
  const diamond = Math.abs(dx) / (size * 0.108) + Math.abs(dy) / (size * 0.158);
  if (diamond <= 1) {
    const edge = diamond > 0.82;
    r = 255;
    g = edge ? 214 : 233;
    b = edge ? 112 : 166;
  }

  return [r / 255, g / 255, b / 255, 1];
}

function renderRgba(size) {
  const high = size * SUPERSAMPLE;
  const out = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const [r, g, b, a] = sample(x * SUPERSAMPLE + sx + 0.5, y * SUPERSAMPLE + sy + 0.5, high);
          sumR += r * a;
          sumG += g * a;
          sumB += b * a;
          sumA += a;
        }
      }
      const index = (y * size + x) * 4;
      if (sumA > 0) {
        out[index] = Math.round((sumR / sumA) * 255);
        out[index + 1] = Math.round((sumG / sumA) * 255);
        out[index + 2] = Math.round((sumB / sumA) * 255);
        out[index + 3] = Math.round((sumA / samples) * 255);
      }
    }
  }
  return out;
}

function encodePng(size, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, renderRgba(size));
  const target = path.join(OUT_DIR, `icon${size}.png`);
  fs.writeFileSync(target, png);
  process.stdout.write(`wrote ${path.relative(process.cwd(), target)} (${png.length} bytes)\n`);
}
