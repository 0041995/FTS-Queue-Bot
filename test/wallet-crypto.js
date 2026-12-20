#!/usr/bin/env node
/**
 * 钱包/Token 加密回归测试 (v1.11.0: 自动加密免密码)
 *
 * 验证:
 *   1) 旧版 v1(用户密码) AES-256-GCM: 不含明文 / 正确密码还原 / 错误密码拒绝 / 篡改拒绝 / 随机 salt
 *   2) 新版 v2(secret.key 自动加密): 不含明文(私钥+地址) / 解密还原 / 错误密钥拒绝 / 篡改拒绝 / 随机 salt
 *   3) decryptWalletsObject 分派: v2 缺 secret.key -> SECRET_KEY_MISSING；v1 无环境变量 -> LEGACY_PASSWORD_REQUIRED
 *      (脚本任何地方都不向用户索要密码)
 *   4) config.json 的 GitHub Token 字符串(ftssec1:...)加解密往返 / 篡改返回空 / 缺 secret.key 返回空
 *
 * 用法: node test/wallet-crypto.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const nodeCrypto = require('crypto');
const ROOT = path.dirname(__dirname);
const SRC = path.join(ROOT, 'src', 'core.js');
const text = fs.readFileSync(SRC, 'utf8');

function extract(sig, endSig) {
  const s = text.indexOf(sig);
  if (s < 0) throw new Error('找不到 ' + sig);
  const e = text.indexOf(endSig, s);
  if (e < 0) throw new Error('找不到 ' + endSig);
  return text.slice(s, e);
}
const cryptoSrc = extract("const CRYPTO = require('crypto');", '// 自动加密(v1.11.0)');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-wcrypt-'));
const secretFile = path.join(tmpDir, 'secret.key');
let lastWarn = '';
let lastWarnOnce = '';
const stubs = {
  require, path, fs, process, ROOT: tmpDir,
  WALLETS_FILE: path.join(tmpDir, 'wallets.json'),
  warn: (t, m) => { lastWarn = m; }, warnOnce: (t, m) => { lastWarnOnce = m; },
  info: () => { }, ok: () => { }, formatError: (e) => (e && e.message) || String(e), exitFlush: () => { }
};
const factory = new Function(...Object.keys(stubs), cryptoSrc + '\nreturn {encryptWalletsFile, decryptWalletsFile, deriveKey, encryptWalletsAuto, decryptWalletsObject, readSecretKey, getOrCreateSecretKey, encryptConfigSecret, decryptConfigSecret, readWalletsPlain, writeWalletsPlain};');
const api = factory(...Object.values(stubs));

const PK = 'a'.repeat(64);
const ADDR = '0x1234567890abcdef1234567890abcdef12345678';
const plain = { wallets: [{ PRIVATE_KEY: PK, ADDRESS: ADDR, REFERRER: '0x456' }] };
const errors = [];
const assert = (c, m) => { if (!c) errors.push(m); };

(async () => {
  // ---- 1) 旧版 v1 密码加密(兼容保留) ----
  const enc = api.encryptWalletsFile(plain, 'mypassword123');
  assert(enc.encrypted === true && enc.v === 1, 'v1 应标记为加密且 v=1');
  const encStr = JSON.stringify(enc);
  assert(!encStr.includes(PK), 'v1 密文不应包含明文私钥');
  console.log('✅ v1 密文不含明文私钥');
  const dec = api.decryptWalletsFile(enc, 'mypassword123');
  assert(dec.wallets[0].PRIVATE_KEY === PK, 'v1 解密后私钥应还原');
  console.log('✅ v1 正确密码解密还原');
  let wrongRejected = false;
  try { api.decryptWalletsFile(enc, 'wrongpassword'); } catch (e) { wrongRejected = true; }
  assert(wrongRejected, 'v1 错误密码应被拒绝');
  console.log('✅ v1 错误密码被拒绝');
  const tampered = JSON.parse(encStr);
  tampered.data = (tampered.data[0] === 'a' ? 'b' : 'a') + tampered.data.slice(1);
  let tamperRejected = false;
  try { api.decryptWalletsFile(tampered, 'mypassword123'); } catch (e) { tamperRejected = true; }
  assert(tamperRejected, 'v1 篡改密文应被 GCM 拒绝');
  console.log('✅ v1 篡改密文被 GCM 认证拒绝');
  const enc2 = api.encryptWalletsFile(plain, 'mypassword123');
  assert(enc.salt !== enc2.salt && enc.data !== enc2.data, 'v1 两次加密应产生不同 salt/密文');
  console.log('✅ v1 随机 salt（防彩虹表）');

  // ---- 2) 新版 v2 自动加密(secret.key) ----
  const secret = api.getOrCreateSecretKey();
  assert(/^[0-9a-f]{64}$/.test(secret), 'secret.key 应为 64 位 hex');
  assert(fs.existsSync(secretFile) && fs.readFileSync(secretFile, 'utf8').trim() === secret, 'secret.key 应落盘且内容一致');
  console.log('✅ 自动密钥 secret.key 已生成(64 位 hex)');
  const encA = api.encryptWalletsAuto(plain, secret);
  const encAStr = JSON.stringify(encA);
  assert(encA.encrypted === true && encA.auto === true && encA.v === 2, 'v2 应标记 auto + v=2');
  assert(!encAStr.includes(PK), 'v2 密文不应包含明文私钥');
  assert(!encAStr.includes(ADDR.slice(2)), 'v2 密文不应包含明文钱包地址');
  console.log('✅ v2 密文不含明文私钥/钱包地址');
  const decA = api.decryptWalletsFile(encA, secret);
  assert(decA.wallets[0].PRIVATE_KEY === PK && decA.wallets[0].ADDRESS === ADDR, 'v2 解密后私钥/地址应还原');
  console.log('✅ v2 正确密钥解密还原');
  let wrongKeyRejected = false;
  try { api.decryptWalletsFile(encA, 'f'.repeat(64)); } catch (e) { wrongKeyRejected = true; }
  assert(wrongKeyRejected, 'v2 错误密钥应被拒绝');
  console.log('✅ v2 错误密钥被拒绝');
  const tamperedA = JSON.parse(encAStr);
  tamperedA.data = (tamperedA.data[0] === 'a' ? 'b' : 'a') + tamperedA.data.slice(1);
  let tamperARejected = false;
  try { api.decryptWalletsFile(tamperedA, secret); } catch (e) { tamperARejected = true; }
  assert(tamperARejected, 'v2 篡改密文应被 GCM 拒绝');
  console.log('✅ v2 篡改密文被 GCM 认证拒绝');
  const encB = api.encryptWalletsAuto(plain, secret);
  assert(encA.salt !== encB.salt && encA.data !== encB.data, 'v2 两次加密应产生不同 salt/密文');
  console.log('✅ v2 随机 salt（防彩虹表）');

  // ---- 3) decryptWalletsObject 分派 ----
  delete process.env.FTS_WALLET_PASSWORD;
  const dObj = api.decryptWalletsObject(encA);
  assert(dObj.wallets[0].PRIVATE_KEY === PK, 'v2 经 secret.key 文件解密应还原');
  console.log('✅ decryptWalletsObject(v2) 自动读取 secret.key 解密');
  fs.renameSync(secretFile, secretFile + '.bak');
  let eMissing = null;
  try { api.decryptWalletsObject(encA); } catch (e) { eMissing = e; }
  assert(eMissing && eMissing.code === 'SECRET_KEY_MISSING', 'v2 缺 secret.key 应抛 SECRET_KEY_MISSING');
  console.log('✅ v2 缺 secret.key -> SECRET_KEY_MISSING（不会退回明文/不会索要密码）');
  fs.renameSync(secretFile + '.bak', secretFile);

  let eLegacy = null;
  try { api.decryptWalletsObject(enc); } catch (e) { eLegacy = e; }
  assert(eLegacy && eLegacy.code === 'LEGACY_PASSWORD_REQUIRED', 'v1 无环境变量应抛 LEGACY_PASSWORD_REQUIRED');
  console.log('✅ v1 无环境变量 -> LEGACY_PASSWORD_REQUIRED（脚本不交互索要密码）');
  process.env.FTS_WALLET_PASSWORD = 'mypassword123';
  const dLeg = api.decryptWalletsObject(enc);
  assert(dLeg.wallets[0].PRIVATE_KEY === PK, 'v1 + 旧密码环境变量应能解密(一次性迁移用)');
  delete process.env.FTS_WALLET_PASSWORD;
  console.log('✅ v1 + 旧密码环境变量可解密（仅用于一次性迁移）');

  // ---- 4) writeWalletsPlain 统一写 v2 加密 ----
  const wf = path.join(tmpDir, 'wallets.json');
  api.writeWalletsPlain(plain, { quiet: true });
  const onDisk = JSON.parse(fs.readFileSync(wf, 'utf8'));
  assert(onDisk.encrypted === true && onDisk.auto === true, 'writeWalletsPlain 应写成 v2 自动加密');
  assert(!JSON.stringify(onDisk).includes(PK), '落盘文件不应含明文私钥');
  const rp = api.readWalletsPlain();
  assert(rp.encrypted === true && rp.plain.wallets[0].ADDRESS === ADDR, 'readWalletsPlain 应透明解密');
  console.log('✅ writeWalletsPlain/readWalletsPlain 透明自动加解密');

  // ---- 5) config.json 的 GitHub Token 加密(ftssec1:) ----
  const tok = 'ghp_TestToken1234567890abcdef';
  const blob = api.encryptConfigSecret(tok);
  assert(blob.startsWith('ftssec1:') && !blob.includes(tok), 'Token 密文应以 ftssec1: 开头且不含明文');
  assert(api.decryptConfigSecret(blob) === tok, 'Token 密文应能解密还原');
  console.log('✅ GitHub Token 加密保存/解密还原(ftssec1:)');
  // 直接篡改 base64 里的密文 hex 更可靠:
  const envObj = JSON.parse(Buffer.from(blob.slice(8), 'base64').toString('utf8'));
  envObj.data = (envObj.data[0] === 'a' ? 'b' : 'a') + envObj.data.slice(1);
  const tamperedBlob = 'ftssec1:' + Buffer.from(JSON.stringify(envObj)).toString('base64');
  assert(api.decryptConfigSecret(tamperedBlob) === '', '篡改的 Token 密文应解密失败返回空');
  console.log('✅ Token 密文被篡改 -> 解密返回空(拒绝)');
  fs.renameSync(secretFile, secretFile + '.bak');
  assert(api.decryptConfigSecret(blob) === '', '缺 secret.key 时 Token 解密返回空');
  fs.renameSync(secretFile + '.bak', secretFile);
  console.log('✅ 缺 secret.key -> Token 解密返回空');

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { }
  console.log('');
  if (errors.length === 0) { console.log('✅ 全部通过: 钱包/Token 加密安全可靠'); process.exit(0); }
  console.log('❌ 失败:'); errors.forEach(e => console.log('   -', e));
  process.exit(1);
})().catch(e => { console.error(e); process.exit(2); });
