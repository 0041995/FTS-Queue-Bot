#!/usr/bin/env node
/**
 * 自动加密回归测试 (v1.11.0: 免密码自动加密)
 *
 * 覆盖:
 *   1) 明文 wallets.json + 不设任何环境变量 -> 自动加密(v2, secret.key)，文件不含明文私钥/地址
 *   2) 已是 v2 自动加密 -> 跳过不重复加密
 *   3) 旧版 v1 密码加密 + 环境里有旧密码(一次性迁移) -> 自动迁移为 v2；之后不再需要密码
 *   4) 旧版 v1 密码加密 + 环境没有密码 -> 不加密、不索要密码(返回 false)
 *   5) 缺 secret.key 的 v2 文件 -> 不重复加密、不损坏原文件
 *   6) config.json 的 GitHub Token: encryptConfigSecret/decryptConfigSecret 往返
 *   7) 空账号列表 -> 跳过
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const ROOT = path.dirname(__dirname);
const text = fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8');
function extract(name) {
  const start = text.indexOf(name);
  if (start < 0) throw new Error('找不到 ' + name);
  let depth = 0;
  for (let j = text.indexOf('{', start); j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}') { depth--; if (depth === 0) return text.slice(start, j + 1); }
  }
}
const encSrc = text.slice(text.indexOf("const CRYPTO = require('crypto');"), text.indexOf('// ---------------- 钱包管理子命令'));
let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n + (d ? ' -> ' + d : '')); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-autoenc-'));
const walletsFile = path.join(tmp, 'wallets.json');
const secretFile = path.join(tmp, 'secret.key');
const plain = { wallets: [{ ADDRESS: '0x1234567890abcdef1234567890abcdef12345678', PRIVATE_KEY: 'a'.repeat(64), REFERRER: '0x456' }] };
let warnings = [];
let logs = [];
function build() {
  const stubs = {
    require, fs, path, WALLETS_FILE: walletsFile, ROOT: tmp, process,
    info: (t, m) => { logs.push(String(m)); }, warn: (t, m) => { warnings.push(String(m)); }, warnOnce: (t, m) => { warnings.push(String(m)); },
    ok: () => { }, fatal: () => { }, exitFlush: () => { }, formatError: (e) => (e && e.message) || String(e)
  };
  const body = encSrc + '\nreturn { autoEncryptWallets, decryptWalletsFile, decryptWalletsObject, readWalletsPlain, writeWalletsPlain, encryptConfigSecret, decryptConfigSecret, encryptWalletsFile, getOrCreateSecretKey };';
  return new Function(...Object.keys(stubs), body)(...Object.values(stubs));
}
function resetPlain() { try { fs.unlinkSync(secretFile); } catch (e) { } fs.writeFileSync(walletsFile, JSON.stringify(plain), { mode: 0o600 }); }
function readFileObj() { return JSON.parse(fs.readFileSync(walletsFile, 'utf8')); }
function isEncrypted() { return readFileObj().encrypted === true; }
(async () => {
  delete process.env.FTS_WALLET_PASSWORD;
  warnings = [];

  // 1) 明文 + 无任何环境变量 -> 自动加密
  resetPlain();
  let api = build();
  const r1 = api.autoEncryptWallets();
  const f1 = readFileObj();
  check('无环境变量: 明文 -> 自动加密', r1 === true && isEncrypted() && f1.auto === true && f1.v === 2, JSON.stringify({ r1, v: f1.v }));
  check('落盘文件不含明文私钥/地址', !JSON.stringify(f1).includes(plain.wallets[0].PRIVATE_KEY) && !JSON.stringify(f1).includes(plain.wallets[0].ADDRESS.slice(2)));
  check('自动生成 secret.key(64hex)', fs.existsSync(secretFile) && /^[0-9a-f]{64}$/.test(fs.readFileSync(secretFile, 'utf8').trim()));
  const back = api.readWalletsPlain();
  check('加密后可透明解密(账号还原)', back.encrypted === true && back.plain.wallets.length === 1 && back.plain.wallets[0].ADDRESS === plain.wallets[0].ADDRESS);
  const iv1 = f1.iv;
  const r1b = api.autoEncryptWallets();
  check('已是 v2 自动加密 -> 跳过不重复加密', r1b === false && readFileObj().iv === iv1);

  // 2) 旧版 v1 密码加密 + 环境有旧密码 -> 迁移为 v2
  try { fs.unlinkSync(secretFile); } catch (e) { }
  const v1 = api.encryptWalletsFile(plain, 'oldpass123');
  fs.writeFileSync(walletsFile, JSON.stringify(v1));
  delete process.env.FTS_WALLET_PASSWORD;
  api = build();
  warnings = [];
  const r2 = api.autoEncryptWallets();
  check('旧版 v1 + 无旧密码环境变量 -> 不加密不索要密码(保持 v1)', r2 === false && readFileObj().v === 1 && readFileObj().auto !== true && warnings.join(' ').includes('旧版密码加密'), warnings.join(' | '));
  process.env.FTS_WALLET_PASSWORD = 'oldpass123';
  api = build();
  warnings = [];
  const r3 = api.autoEncryptWallets();
  const f3 = readFileObj();
  check('旧版 v1 + 旧密码环境变量 -> 自动迁移为 v2 自动加密', r3 === true && f3.encrypted === true && f3.v === 2 && f3.auto === true, JSON.stringify({ r3, v: f3.v, auto: f3.auto }));
  delete process.env.FTS_WALLET_PASSWORD;
  api = build();
  let migOk = false;
  try { migOk = api.decryptWalletsObject(f3).wallets[0].PRIVATE_KEY === plain.wallets[0].PRIVATE_KEY; } catch (e) { migOk = false; }
  check('迁移后不再需要任何密码/环境变量即可解密', migOk);

  // 3) 缺 secret.key 的 v2 文件 -> 不覆盖/不损坏
  const savedKey = fs.readFileSync(secretFile, 'utf8');
  fs.unlinkSync(secretFile);
  const before = fs.readFileSync(walletsFile, 'utf8');
  const r4 = api.autoEncryptWallets();
  check('缺 secret.key 的 v2 文件 -> 跳过且原文件不变', r4 === false && fs.readFileSync(walletsFile, 'utf8') === before);
  let eMiss = null;
  try { api.readWalletsPlain(); } catch (e) { eMiss = e; }
  check('缺 secret.key 读取 -> SECRET_KEY_MISSING 明确报错', eMiss && eMiss.code === 'SECRET_KEY_MISSING');
  fs.writeFileSync(secretFile, savedKey);

  // 4) GitHub Token 加解密往返
  api = build();
  const tok = 'ghp_AbCdEf0123456789';
  const blob = api.encryptConfigSecret(tok);
  check('Token 加解密往返(ftssec1:)', blob.startsWith('ftssec1:') && api.decryptConfigSecret(blob) === tok && !blob.includes(tok));

  // 5) 空账号列表 -> 跳过
  fs.writeFileSync(walletsFile, JSON.stringify({ wallets: [] }));
  warnings = []; logs = [];
  const r5 = api.autoEncryptWallets();
  check('空账号列表 -> 跳过不加密', r5 === false && JSON.parse(fs.readFileSync(walletsFile, 'utf8')).wallets.length === 0 && (warnings.concat(logs)).join(' ').includes('没有账号'));

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
  console.log('');
  if (fail === 0) { console.log('✅ 全部通过 (' + pass + ' 项)'); process.exit(0); }
  console.log('❌ ' + fail + ' 项失败 / 共 ' + (pass + fail) + ' 项'); process.exit(1);
})().catch(e => { console.error('测试异常:', e && e.stack || e); process.exit(3); });
