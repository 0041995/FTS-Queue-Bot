#!/usr/bin/env node
'use strict';
/**
 * FTS 脚本自更新器（支持私有仓库 / 公开仓库）
 * 用法:
 *   node update.js --check  --current=1.8.0 --asset=autofts.sh [--quiet]
 *   node update.js --apply  --current=1.8.0 --asset=autofts.sh
 *   node update.js --auto   --current=1.8.0 --asset=autofts.sh
 * 配置: config.json 里 UPDATE_REPO / UPDATE_TOKEN；也可用环境变量
 *   FTS_UPDATE_REPO / FTS_UPDATE_TOKEN
 *
 * v1.11.0:
 *   - GitHub 更新 Token 自动加密：config.json 的 UPDATE_TOKEN_ENC（ftssec1:…，scrypt + AES-256-GCM，
 *     密钥为本目录 secret.key）；兼容旧明文 UPDATE_TOKEN 与环境变量 FTS_UPDATE_TOKEN
 *   - 支持 FTS_GITHUB_API_BASE 覆盖 API 基址（自建镜像 / 测试）
 *   - 配套 scripts/update.sh / update.ps1 在缺 Node/npm 时自动安装运行时与依赖
 * v1.10.0:
 *   - 私有仓库实测：github.com/.../releases/download/... 即使带 PAT 也返回 404；
 *     下载改为先试 browser_download_url（公开仓库直链），失败回退 API asset 端点
 *     （asset.url + Accept: application/octet-stream，302 到签名 CDN URL）
 *   - 鉴权头改用 Authorization: Bearer <token>（API 与 asset 端点均接受）
 * v1.7.1:
 *   - cmpVer 正确处理预发布版本号（1.8.0-beta < 1.8.0）
 *   - 403 区分"限流"与"需要 token"，限流后退避而不是每 10 秒刷 API
 *   - 下载改用 browser_download_url，绕开未认证 API asset 端点的 403
 *   - 用 GitHub API 的 digest 交叉校验脚本本体与 SHA256SUMS.txt
 *   - 校验和行精确匹配文件名；Windows 备份保留多份
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const argv = process.argv.slice(2);
const argOf = k => {
  const p = argv.find(a => a.indexOf('--' + k + '=') === 0);
  return p ? p.slice(k.length + 3) : null;
};
const has = k => argv.includes('--' + k);
const MODE = has('apply') ? 'apply' : (has('auto') ? 'auto' : 'check');
const QUIET = has('quiet') || MODE === 'auto';

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; }
}
const cfg = readJson(path.join(DIR, 'config.json')) || {};
// v1.11.0: GitHub 更新 Token 自动加密存储(config.json 的 UPDATE_TOKEN_ENC, 密钥为本目录 secret.key)。
// 兼容旧的明文 UPDATE_TOKEN 与环境变量 FTS_UPDATE_TOKEN。
function readSecretKey(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'secret.key'), 'utf8').trim();
    if (/^[0-9a-fA-F]{64,}$/.test(raw) && raw.length % 2 === 0) return raw.toLowerCase();
  } catch (e) { }
  return null;
}
function decryptConfigSecret(blob, dir) {
  if (typeof blob !== 'string' || !blob.startsWith('ftssec1:')) return '';
  const secret = readSecretKey(dir);
  if (!secret) return '';
  try {
    const env = JSON.parse(Buffer.from(blob.slice('ftssec1:'.length), 'base64').toString('utf8'));
    const key = crypto.scryptSync(secret, Buffer.from(env.salt, 'hex'), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(env.tag, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'hex')), decipher.final()]);
    key.fill(0);
    return dec.toString('utf8');
  } catch (e) { return ''; }
}
function getUpdateToken() {
  if (process.env.FTS_UPDATE_TOKEN) return process.env.FTS_UPDATE_TOKEN;
  const enc = decryptConfigSecret(cfg.UPDATE_TOKEN_ENC, DIR);
  if (enc) return enc;
  if (typeof cfg.UPDATE_TOKEN === 'string' && cfg.UPDATE_TOKEN) return cfg.UPDATE_TOKEN;
  return '';
}
const REPO = process.env.FTS_UPDATE_REPO || cfg.UPDATE_REPO || '0041995/FTS-Queue-Bot';
const TOKEN = getUpdateToken();
// 测试/镜像可覆盖 GitHub API 基址(默认官方)；下载仍使用 API 返回的 asset.url / browser_download_url
const API_BASE = String(process.env.FTS_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const ASSET = argOf('asset') || (process.platform === 'win32' ? 'autofts.ps1' : 'autofts.sh');
const CURRENT = (argOf('current') || '0.0.0').replace(/^v/i, '');
const TARGET = path.join(DIR, ASSET);
const CACHE = path.join(DIR, '.update-cache.json');
const CACHE_MS = 10 * 60 * 1000;          // 10 分钟内不重复请求
const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;

const say = s => { if (!QUIET) console.log(s); };
const out = s => console.log(s);

// 解析 "1.8.0-beta.2" -> {num:[1,8,0], pre:'beta.2'}；无后缀 pre=''。
// 约定: 同为正式版相等；预发布版低于同数字正式版；预发布之间按段比较。
function parseVer(v) {
  const s = String(v || '').replace(/^v/i, '').split('+')[0];
  const i = s.indexOf('-');
  const main = i < 0 ? s : s.slice(0, i);
  const pre = i < 0 ? '' : s.slice(i + 1);
  const parts = main.split('.').map(n => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return { num: parts.slice(0, 3), pre };
}
function cmpVer(a, b) {
  const pa = parseVer(a), pb = parseVer(b);
  for (let i = 0; i < 3; i++) {
    if (pa.num[i] !== pb.num[i]) return pa.num[i] > pb.num[i] ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;       // 正式版 > 预发布版
  if (!pb.pre) return -1;
  const sa = pa.pre.split('.'), sb = pb.pre.split('.');
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i] || '', y = sb[i] || '';
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx) return -1;         // 数字段 < 字母段(符合 semver)
    if (ny) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

// v1.7.1: 公开仓库未认证请求撞限流也是 403，必须和"私有仓库需要 token"区分开。
// 抽成纯函数便于回归测试。
function classifyHttpError(status, remain, msg) {
  if (status === 401) return 'AUTH';
  if (status === 429) return 'RATE_LIMIT';   // Too Many Requests 本身就是限流
  if (status !== 403) return 'HTTP';
  const rate = String(remain) === '0' || /rate limit|abuse|secondary/i.test(String(msg || ''));
  return rate ? 'RATE_LIMIT' : 'AUTH';
}

function writeCache(patch) {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CACHE, 'utf8')) || {}; } catch (e) { }
  c = Object.assign(c, patch, { ts: Date.now() });
  try { fs.writeFileSync(CACHE, JSON.stringify(c), 'utf8'); } catch (e) { }
}

async function api(url, accept) {
  const headers = { 'User-Agent': 'fts-updater', Accept: accept || 'application/vnd.github+json' };
  // v1.10.0: 用 Bearer（GitHub API 与 release asset 端点均接受；undici 跟随即签名 CDN 跳转时也更稳）
  if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
  const ac = new AbortController();
  const t = setTimeout(() => { try { ac.abort(); } catch (e) { } }, 20000);
  try {
    return await fetch(url, { headers, redirect: 'follow', signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

// sha256sum 格式: "<64位hex>  <文件名>"；只接受文件名完全相等的行。
function expectHash(sumsTxt, name) {
  for (const l of sumsTxt.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/.exec(l.trim());
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return '';
}

(async () => {
  // 缓存: 10 分钟内且缓存版本不比当前新，就不再打 API；限流退避独立判断
  if (MODE !== 'apply') {
    try {
      const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
      if (c && c.rateLimitedUntil && Date.now() < c.rateLimitedUntil) {
        out('SKIP_RATE_LIMIT cached');
        return;
      }
      if (c && c.ts && Date.now() - c.ts < CACHE_MS && c.tag && cmpVer(c.tag, CURRENT) <= 0) {
        out('UP_TO_DATE ' + CURRENT);
        return;
      }
    } catch (e) { }
  }

  let rel;
  try {
    const r = await api(`${API_BASE}/repos/${REPO}/releases/latest`);
    if (r.status === 404) { out('SKIP_PRIVATE_OR_NOT_FOUND'); return; }
    if (r.status === 401 || r.status === 403 || r.status === 429) {
      // 公开仓库未认证请求撞上限流也是 403，不能一律提示"需要 token"
      const remain = r.headers.get('x-ratelimit-remaining');
      let msg = '';
      try { msg = String((await r.clone().json()).message || ''); } catch (e) { }
      const kind = classifyHttpError(r.status, remain, msg);
      if (kind === 'RATE_LIMIT') {
        writeCache({ rateLimitedUntil: Date.now() + RATE_LIMIT_BACKOFF_MS });
        out('SKIP_RATE_LIMIT ' + r.status);
      } else {
        out('SKIP_AUTH ' + r.status);
      }
      return;
    }
    if (!r.ok) { out('SKIP_HTTP ' + r.status); return; }
    rel = await r.json();
  } catch (e) {
    out('SKIP_NETWORK');
    return;
  }

  const tag = String(rel.tag_name || '').replace(/^v/i, '');
  if (!tag) { out('SKIP_NO_TAG'); return; }
  writeCache({ tag, rateLimitedUntil: 0 });

  if (cmpVer(tag, CURRENT) <= 0) { out('UP_TO_DATE ' + CURRENT); return; }
  out('NEWER ' + tag);
  say('发现新版本: v' + tag + ' (当前 v' + CURRENT + ')');
  if (rel.body) say(rel.body.split('\n').slice(0, 12).join('\n'));

  if (MODE !== 'apply' && MODE !== 'auto') return;
  await doApply(tag);

  async function doApply(ver) {
    const asset = (rel.assets || []).find(a => a.name === ASSET);
    const sums = (rel.assets || []).find(a => a.name === 'SHA256SUMS.txt');
    if (!asset) { out('ERROR_NO_ASSET ' + ASSET); return; }
    if (!sums) { out('ERROR_NO_SUMS'); return; }

    // v1.7.1: 优先走 browser_download_url（公开仓库的 CDN 直链，不需要 API 鉴权）。
    // v1.10.0: 实测本仓库为私有仓库时，github.com/.../releases/download/... 即使带 PAT 也返回 404；
    // 此时回退到 API asset 端点（asset.url + Accept: application/octet-stream，302 到签名 CDN URL）。
    // 公开仓库走第一跳；私有仓库第一跳 404 后第二跳成功（2026-12-20 对 v1.10.0 Release 实测）。
    const dl = url => api(url, 'application/octet-stream');
    const fetchAsset = async (a) => {
      if (!a) return null;
      try {
        const r1 = await dl(a.browser_download_url || a.url);
        if (r1.ok) return r1;
      } catch (e) { /* fall through to API asset endpoint */ }
      if (a.url && a.url !== a.browser_download_url) {
        try { return await dl(a.url); } catch (e) { /* both attempts failed */ }
      }
      return null;
    };
    say('下载 ' + ASSET + ' ...');
    let buf, sumsBuf;
    try {
      const r1 = await fetchAsset(asset);
      if (!r1) { out('ERROR_DOWNLOAD'); return; }
      if (!r1.ok) { out('ERROR_DOWNLOAD ' + r1.status); return; }
      buf = Buffer.from(await r1.arrayBuffer());
      const r2 = await fetchAsset(sums);
      if (!r2) { out('ERROR_DOWNLOAD_SUMS'); return; }
      if (!r2.ok) { out('ERROR_DOWNLOAD_SUMS ' + r2.status); return; }
      sumsBuf = Buffer.from(await r2.arrayBuffer());
    } catch (e) { out('ERROR_NETWORK'); return; }

    const sumsTxt = sumsBuf.toString('utf8');
    const expect = expectHash(sumsTxt, ASSET);
    const got = sha256(buf);
    if (!expect || expect !== got) { out('ERROR_CHECKSUM'); return; }

    // v1.7.1: 用 GitHub API 独立计算的 digest 再交叉校验一遍。
    // 这仍不是离线签名信任根，但能挡住"只替换校验和文本"这一类的不一致。
    const digestOf = a => String((a && a.digest) || '').replace(/^sha256:/i, '').toLowerCase();
    const assetDigest = digestOf(asset), sumsDigest = digestOf(sums);
    if (assetDigest && assetDigest !== got) { out('ERROR_CHECKSUM'); return; }
    if (sumsDigest && sumsDigest !== sha256(sumsBuf)) { out('ERROR_CHECKSUM'); return; }

    const tmp = TARGET + '.new';
    try {
      fs.writeFileSync(tmp, buf);
      try { fs.chmodSync(tmp, 0o755); } catch (e) { }
      if (process.platform === 'win32') {
        // v1.7.1: 备份带时间戳，保留最近 3 份，不再每次覆盖同一份 .bak
        try {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.copyFileSync(TARGET, TARGET + '.bak.' + stamp);
          const baks = fs.readdirSync(DIR)
            .filter(n => n.startsWith(path.basename(TARGET) + '.bak.'))
            .sort();
          while (baks.length > 3) {
            try { fs.unlinkSync(path.join(DIR, baks.shift())); } catch (e) { }
          }
        } catch (e) { }
        fs.copyFileSync(tmp, TARGET);       // Windows 覆盖已有文件
        fs.unlinkSync(tmp);
      } else {
        fs.renameSync(tmp, TARGET);         // POSIX 原子替换
      }
    } catch (e) {
      out('ERROR_WRITE ' + (e.code || e.message));
      return;
    }
    out('UPDATED ' + ver + ' ' + ASSET);
    say('已更新到 v' + ver + '，下次启动生效');
  }
})().catch(e => { out('ERROR ' + (e && e.message)); });
