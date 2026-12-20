import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(EXT_DIR, 'manifest.json');
const manifestText = fs.readFileSync(MANIFEST_PATH, 'utf8');
const manifest = JSON.parse(manifestText);

const TARGET_PATTERNS = ['https://fatris.fans/*', 'http://127.0.0.1/*', 'http://localhost/*'];

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectPng(filePath) {
  const buffer = fs.readFileSync(filePath);
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  let offset = 8;
  const chunks = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buffer.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(buffer.subarray(offset + 4, offset + 8 + length));
    assert.equal(storedCrc, computedCrc, `CRC for ${type} chunk`);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  assert.equal(offset, buffer.length, 'no trailing bytes after IEND');
  assert.equal(chunks[0].type, 'IHDR');
  assert.equal(chunks.at(-1).type, 'IEND');
  assert.equal(chunks.at(-1).data.length, 0);

  const ihdr = chunks[0].data;
  assert.equal(ihdr.length, 13);
  const info = {
    width: ihdr.readUInt32BE(0),
    height: ihdr.readUInt32BE(4),
    bitDepth: ihdr[8],
    colorType: ihdr[9],
    compression: ihdr[10],
    filter: ihdr[11],
    interlace: ihdr[12],
  };
  assert.equal(info.bitDepth, 8);
  assert.equal(info.colorType, 6); // RGBA
  assert.equal(info.compression, 0);
  assert.equal(info.filter, 0);
  assert.equal(info.interlace, 0);

  const idat = Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data));
  const raw = zlib.inflateSync(idat);
  assert.equal(raw.length, (info.width * 4 + 1) * info.height, 'decoded scanline length');
  for (let y = 0; y < info.height; y += 1) {
    assert.equal(raw[y * (info.width * 4 + 1)], 0, `filter byte for row ${y}`);
  }
  return info;
}

test('manifest.json is a minimal MV3 manifest at version 1.11.0', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.11.0');
  assert.equal(typeof manifest.name, 'string');
  assert.ok(manifest.name.length > 0);
  assert.equal(manifest.minimum_chrome_version, '111');
});

test('manifest permissions are minimal and target only the three expected origins', () => {
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.deepEqual([...manifest.host_permissions].sort(), [...TARGET_PATTERNS].sort());
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);

  for (const forbidden of [
    'tabs',
    'webRequest',
    'webRequestBlocking',
    'cookies',
    'declarativeNetRequest',
    'declarativeNetRequestWithHostAccess',
    'debugger',
    'proxy',
    'nativeMessaging',
    'downloads',
    'history',
    'management',
    'scripting',
    'activeTab',
    'alarms',
  ]) {
    assert.equal(manifest.permissions.includes(forbidden), false, `forbidden permission: ${forbidden}`);
  }
  assert.equal(manifestText.includes('<all_urls>'), false);
  assert.equal(manifestText.includes('*://*/*'), false);
  assert.equal(manifestText.includes('chrome://'), false);
});

test('background is a module service worker and there is no popup or management UI', () => {
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.background.type, 'module');
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)));
  assert.equal(manifest.action.default_popup, undefined);
  assert.equal(manifest.options_page, undefined);
  assert.equal(manifest.options_ui, undefined);
  assert.equal(manifest.devtools_page, undefined);
  assert.equal(manifest.side_panel, undefined);
  assert.equal(manifest.action.default_title, 'Fatris Page Bridge');
  assert.equal(fs.existsSync(path.join(EXT_DIR, 'popup.html')), false);
});

test('content scripts: page bridge in MAIN, content.js in ISOLATED, both at document_start on the same three origins', () => {
  assert.equal(Array.isArray(manifest.content_scripts), true);
  assert.equal(manifest.content_scripts.length, 2);

  for (const entry of manifest.content_scripts) {
    assert.deepEqual([...entry.matches].sort(), [...TARGET_PATTERNS].sort());
    assert.equal(entry.run_at, 'document_start');
    assert.equal(entry.all_frames, false);
    assert.equal(entry.js.length, 1);
    assert.ok(fs.existsSync(path.join(EXT_DIR, entry.js[0])), entry.js[0]);
  }

  const pageBridge = manifest.content_scripts.find((entry) => entry.js.includes('page-bridge.js'));
  const content = manifest.content_scripts.find((entry) => entry.js.includes('content.js'));
  assert.ok(pageBridge, 'page-bridge.js entry');
  assert.ok(content, 'content.js entry');
  assert.equal(pageBridge.world, 'MAIN');
  assert.equal(content.world, 'ISOLATED');
});

test('manifest.key is intentionally omitted until the build injects the public key; no secret material is present', () => {
  assert.equal(Object.prototype.hasOwnProperty.call(manifest, 'key'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(manifest, 'update_url'), false);
  assert.equal(/"(private_key|privateKey|mnemonic|seed|secret)"/i.test(manifestText), false);
});

test('icons are valid RGBA PNGs at 16/32/48/128 and are wired through the manifest', () => {
  const sizes = [16, 32, 48, 128];
  assert.deepEqual(Object.keys(manifest.icons).map(Number).sort((a, b) => a - b), sizes);
  assert.deepEqual(Object.keys(manifest.action.default_icon).map(Number).sort((a, b) => a - b), sizes);

  for (const size of sizes) {
    const iconPath = path.join(EXT_DIR, manifest.icons[String(size)]);
    assert.equal(manifest.action.default_icon[String(size)], manifest.icons[String(size)]);
    assert.equal(iconPath, path.join(EXT_DIR, 'icons', `icon${size}.png`));
    assert.ok(fs.existsSync(iconPath), iconPath);
    const info = inspectPng(iconPath);
    assert.equal(info.width, size);
    assert.equal(info.height, size);
  }
});

test('all JS files exist and no script uses console logging', () => {
  for (const relative of ['background.js', 'content.js', 'page-bridge.js', 'src/protocol.js', 'scripts/generate-icons.mjs']) {
    const source = fs.readFileSync(path.join(EXT_DIR, relative), 'utf8');
    assert.equal(/\bconsole\s*\./.test(source), false, `${relative} must not log via console`);
  }
});
