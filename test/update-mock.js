#!/usr/bin/env node
'use strict';
/**
 * v1.11.0: 更新器(update.js) + 一键更新脚本(scripts/update.sh / scripts/update.ps1) 端到端测试
 * 使用本地 mock GitHub API（FTS_GITHUB_API_BASE），不访问外网，不碰真实仓库。
 *
 *   U1 update.js: config.json 的 UPDATE_TOKEN_ENC(ftssec1 自动加密, 由 core.js wadmin 生成) → secret.key 解密 → Bearer 发送
 *   U2 update.js: 私有仓库 browser_download_url 404 → 回退 API asset 端点(asset.url + Accept: octet-stream + Bearer)
 *                 → SHA256SUMS + digest 校验 → 原地替换 autofts.sh
 *   U3 update.js: 无 Token 访问私有仓库 → SKIP_PRIVATE_OR_NOT_FOUND；旧版明文 UPDATE_TOKEN 兼容；FTS_UPDATE_TOKEN 环境变量优先
 *   U4 update.js: 公开仓库 browser_download_url 直链 200(无需鉴权/不走 API asset 端点)
 *   U5 scripts/update.sh: 自动解密 UPDATE_TOKEN_ENC 下载 update.js 并应用 autofts.sh 更新(版本 v1.0.0 → v9.9.9)
 *   U6 scripts/update.ps1: 同上(Windows PowerShell/pwsh)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');
const crypto = require('crypto');

const REPO = path.resolve(__dirname, '..');
const SRC_UPDATE = path.join(REPO, 'src', 'update.js');
const SRC_CORE = path.join(REPO, 'src', 'core.js');
const UPDATE_SH = path.join(REPO, 'scripts', 'update.sh');
const UPDATE_PS1 = path.join(REPO, 'scripts', 'update.ps1');

let PASS = 0, FAIL = 0;
const failures = [];
function ok(n) { PASS++; console.log('    ✅ ' + n); }
function bad(n, d) { FAIL++; failures.push(n + (d ? ': ' + d : '')); console.log('    ❌ ' + n + (d ? ' -> ' + d : '')); }
function check(n, c, d) { if (c) ok(n); else bad(n, d); }
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

const UPDATE_JS_BUF = fs.readFileSync(SRC_UPDATE);
const NEW_SH = '#!/bin/bash\n# FTS 多账号自动打金脚本 v9.9.9 - 模拟新版本(测试夹具)\necho new-sh\n';
const NEW_PS1 = '# FTS 多账号自动打金脚本 v9.9.9 - 模拟新版本(测试夹具)\nWrite-Host new-ps1\n';
const OLD_SH = '#!/bin/bash\n# FTS 多账号自动打金脚本 v1.0.0 - 旧版本(测试夹具)\necho old-sh\n';
const OLD_PS1 = '# FTS 多账号自动打金脚本 v1.0.0 - 旧版本(测试夹具)\nWrite-Host old-ps1\n';

function sumsFor(map) {
  return Object.entries(map).map(([name, buf]) => `${sha256(buf)}  ${name}`).join('\n') + '\n';
}

// mock GitHub API:
//   GET /repos/:repo/releases/latest   (私有模式要求 Bearer token，否则 404 模拟私有仓库不可见)
//   GET /dl/:name                      (browser_download_url: 公开模式 200；私有模式 404)
//   GET /api/assets/:name              (asset.url: 要求 Bearer token + Accept: application/octet-stream，302 可省，直接 200)
function startMockGitHub({ token = null, tag = 'v9.9.9', files = {}, publicMode = false } = {}) {
  const state = { requests: [], releaseHits: 0, assetHits: 0, dlHits: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const rec = { method: req.method, path: u.pathname, auth: String(req.headers.authorization || ''), accept: String(req.headers.accept || ''), ua: String(req.headers['user-agent'] || '') };
    state.requests.push(rec);
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const send = (code, buf) => { res.writeHead(code, { 'Content-Type': 'application/octet-stream' }); res.end(buf); };
    const authed = () => publicMode || (token && rec.auth === 'Bearer ' + token);

    if (u.pathname === '/repos/test/repo/releases/latest') {
      state.releaseHits++;
      if (!authed()) return json(404, { message: 'Not Found' });
      const assets = [];
      for (const [name, buf] of Object.entries(files)) {
        if (name === 'SHA256SUMS.txt') continue;
        assets.push({ name, size: buf.length, digest: 'sha256:' + sha256(buf), browser_download_url: `${state.base}/dl/${name}`, url: `${state.base}/api/assets/${name}` });
      }
      if (files['SHA256SUMS.txt']) {
        const b = files['SHA256SUMS.txt'];
        assets.push({ name: 'SHA256SUMS.txt', size: b.length, digest: 'sha256:' + sha256(b), browser_download_url: `${state.base}/dl/SHA256SUMS.txt`, url: `${state.base}/api/assets/SHA256SUMS.txt` });
      }
      return json(200, { tag_name: tag, name: tag, body: '模拟版本', assets });
    }
    const m = /^\/dl\/(.+)$/.exec(u.pathname);
    if (m) {
      state.dlHits++;
      if (!publicMode) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not Found'); }
      const buf = files[decodeURIComponent(m[1])];
      if (!buf) { res.writeHead(404); return res.end('Not Found'); }
      return send(200, buf);
    }
    const a = /^\/api\/assets\/(.+)$/.exec(u.pathname);
    if (a) {
      state.assetHits++;
      if (!authed()) return json(401, { message: 'Requires authentication' });
      if (!/application\/octet-stream/i.test(rec.accept)) return json(415, { message: 'Accept must be application/octet-stream' });
      const buf = files[decodeURIComponent(a[1])];
      if (!buf) return json(404, { message: 'Not Found' });
      return send(200, buf);
    }
    return json(404, { message: 'Not Found' });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      state.base = 'http://127.0.0.1:' + server.address().port;
      state.close = () => new Promise(r => { try { server.closeAllConnections && server.closeAllConnections(); } catch (e) { } server.close(r); });
      resolve(state);
    });
  });
}

function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'fts-upd-')); }
function linkNodeModules(dir) {
  const target = path.join(REPO, 'node_modules');
  try { fs.symlinkSync(target, path.join(dir, 'node_modules'), 'junction'); }
  catch (e) { try { fs.symlinkSync(target, path.join(dir, 'node_modules'), 'dir'); } catch (e2) { } }
}
// 用真实 core.js wadmin set-update-token 生成加密 Token(ftssec1 + secret.key)，保证 core 加密 ↔ update.js 解密互通
function seedEncryptedToken(dir, token) {
  fs.copyFileSync(SRC_CORE, path.join(dir, 'core.js'));
  linkNodeModules(dir);
  if (!fs.existsSync(path.join(dir, 'config.json'))) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ UPDATE_REPO: 'test/repo' }, null, 2));
  const r = cp.spawnSync(process.execPath, [path.join(dir, 'core.js'), 'wadmin', 'set-update-token'], { cwd: dir, input: token, encoding: 'utf8', timeout: 30000 });
  try { fs.rmSync(path.join(dir, 'core.js'), { force: true }); } catch (e) { }
  try { fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true }); } catch (e) { }   // 只删 junction 本身
  return r;
}
// 注意: mock GitHub API 跑在本进程事件循环里，子进程必须用异步 spawn(spawnSync 会阻塞事件循环导致 mock 无法响应)
function runCmd(cmd, args, { cwd, env, input, timeout = 90000 } = {}) {
  return new Promise(resolve => {
    const child = cp.spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    try { child.stdin.end(input !== undefined ? input : ''); } catch (e) { }
    let done = false;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { } }, timeout);
    const fin = (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out }); };
    child.on('close', (code) => fin(code));
    child.on('error', (e) => { out += String(e && e.message || e); fin(-1); });
  });
}
async function runNodeUpdate(dir, args, env = {}) {
  fs.copyFileSync(SRC_UPDATE, path.join(dir, 'update.js'));
  linkNodeModules(dir);
  const r = await runCmd(process.execPath, [path.join(dir, 'update.js'), ...args], {
    cwd: dir, timeout: 60000,
    env: Object.assign({}, process.env, { FTS_UPDATE_REPO: 'test/repo' }, env)
  });
  return { code: r.code, out: r.out };
}
function cleanup(dir) {
  try { fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true }); } catch (e) { }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
}

(async () => {
  console.log('===== 更新器 / 更新脚本 mock GitHub 端到端测试 =====\n');
  const FILES = { 'update.js': UPDATE_JS_BUF, 'autofts.sh': Buffer.from(NEW_SH), 'autofts.ps1': Buffer.from(NEW_PS1) };
  FILES['SHA256SUMS.txt'] = Buffer.from(sumsFor(FILES));

  // ---------- U1 + U2: 加密 Token 解密 + 私有仓库回退 asset.url + 校验替换 ----------
  console.log('▶ U1+U2 update.js: UPDATE_TOKEN_ENC 自动解密 + browser_download_url 404 回退 API asset 端点 + 校验替换');
  {
    const TOKEN = 'github_pat_SIM_updater_token_1234567890';
    const srv = await startMockGitHub({ token: TOKEN, files: FILES });
    const dir = makeDir();
    try {
      fs.writeFileSync(path.join(dir, 'autofts.sh'), OLD_SH);
      const seed = seedEncryptedToken(dir, TOKEN);
      check('测试夹具: core.js wadmin set-update-token 成功', seed.status === 0, String(seed.stderr || '').slice(0, 160));
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      check('config.json 中 Token 为加密 UPDATE_TOKEN_ENC(无明文)', typeof cfg.UPDATE_TOKEN_ENC === 'string' && cfg.UPDATE_TOKEN_ENC.startsWith('ftssec1:') && !JSON.stringify(cfg).includes(TOKEN));
      const r = await runNodeUpdate(dir, ['--apply', '--current=1.0.0', '--asset=autofts.sh'], { FTS_GITHUB_API_BASE: srv.base });
      check('update.js --apply 输出 UPDATED 9.9.9 autofts.sh', /UPDATED 9\.9\.9 autofts\.sh/.test(r.out), r.out.slice(-300));
      check('autofts.sh 已原地替换为新版本内容', fs.readFileSync(path.join(dir, 'autofts.sh'), 'utf8') === NEW_SH);
      const releaseReq = srv.requests.find(q => q.path === '/repos/test/repo/releases/latest');
      check('release API 用 secret.key 解密出的 Token 作为 Authorization: Bearer 发送', !!releaseReq && releaseReq.auth === 'Bearer ' + TOKEN, releaseReq && releaseReq.auth.slice(0, 12));
      check('先尝试 browser_download_url(/dl/autofts.sh, 404 后回退)', srv.requests.some(q => q.path === '/dl/autofts.sh'));
      check('回退 API asset 端点(/api/assets/autofts.sh) 且携带 Accept: application/octet-stream + Bearer',
        srv.requests.some(q => q.path === '/api/assets/autofts.sh' && q.auth === 'Bearer ' + TOKEN && /application\/octet-stream/i.test(q.accept)));
      check('SHA256SUMS.txt 也走 asset 端点回退', srv.requests.some(q => q.path === '/api/assets/SHA256SUMS.txt'));
    } finally { await srv.close(); cleanup(dir); }
  }

  // ---------- U3: Token 来源优先级 / 私有仓库无 Token ----------
  console.log('\n▶ U3 update.js: 无 Token → SKIP_PRIVATE_OR_NOT_FOUND; 旧版明文 UPDATE_TOKEN 兼容; FTS_UPDATE_TOKEN 优先');
  {
    const TOKEN = 'ghp_legacy_plain_token_abcdefghijklmnop';
    const srv = await startMockGitHub({ token: TOKEN, files: FILES });
    const dir = makeDir();
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ UPDATE_REPO: 'test/repo' }, null, 2));
      fs.writeFileSync(path.join(dir, 'autofts.sh'), OLD_SH);
      let r = await runNodeUpdate(dir, ['--apply', '--current=1.0.0', '--asset=autofts.sh'], { FTS_GITHUB_API_BASE: srv.base });
      check('无 Token: 私有仓库 404 → SKIP_PRIVATE_OR_NOT_FOUND(不覆盖脚本)', /SKIP_PRIVATE_OR_NOT_FOUND/.test(r.out) && fs.readFileSync(path.join(dir, 'autofts.sh'), 'utf8') === OLD_SH, r.out.slice(-160));
      // 旧版明文 UPDATE_TOKEN
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ UPDATE_REPO: 'test/repo', UPDATE_TOKEN: TOKEN }, null, 2));
      try { fs.rmSync(path.join(dir, '.update-cache.json'), { force: true }); } catch (e) { }
      r = await runNodeUpdate(dir, ['--apply', '--current=1.0.0', '--asset=autofts.sh'], { FTS_GITHUB_API_BASE: srv.base });
      check('旧版明文 UPDATE_TOKEN 兼容(仍可用)', /UPDATED 9\.9\.9 autofts\.sh/.test(r.out) && fs.readFileSync(path.join(dir, 'autofts.sh'), 'utf8') === NEW_SH, r.out.slice(-200));
      // 环境变量优先于 config 加密值
      const TOKEN2 = 'github_pat_SIM_env_override_token_987654321';
      const srv2 = await startMockGitHub({ token: TOKEN2, files: FILES });
      const dir2 = makeDir();
      try {
        fs.writeFileSync(path.join(dir2, 'autofts.sh'), OLD_SH);
        seedEncryptedToken(dir2, 'github_pat_SIM_config_token_wrong_000000000');
        const r2 = await runNodeUpdate(dir2, ['--apply', '--current=1.0.0', '--asset=autofts.sh'], { FTS_GITHUB_API_BASE: srv2.base, FTS_UPDATE_TOKEN: TOKEN2 });
        check('FTS_UPDATE_TOKEN 环境变量优先于 config 加密 Token', /UPDATED 9\.9\.9 autofts\.sh/.test(r2.out), r2.out.slice(-200));
        const rel = srv2.requests.find(q => q.path === '/repos/test/repo/releases/latest');
        check('请求头使用环境变量里的 Token', !!rel && rel.auth === 'Bearer ' + TOKEN2);
      } finally { await srv2.close(); cleanup(dir2); }
    } finally { await srv.close(); cleanup(dir); }
  }

  // ---------- U4: 公开仓库直链 ----------
  console.log('\n▶ U4 update.js: 公开仓库 browser_download_url 直链 200(不走 API asset 端点)');
  {
    const srv = await startMockGitHub({ files: FILES, publicMode: true });
    const dir = makeDir();
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ UPDATE_REPO: 'test/repo' }, null, 2));
      fs.writeFileSync(path.join(dir, 'autofts.sh'), OLD_SH);
      const r = await runNodeUpdate(dir, ['--apply', '--current=1.0.0', '--asset=autofts.sh'], { FTS_GITHUB_API_BASE: srv.base });
      check('公开仓库直链更新成功', /UPDATED 9\.9\.9 autofts\.sh/.test(r.out) && fs.readFileSync(path.join(dir, 'autofts.sh'), 'utf8') === NEW_SH, r.out.slice(-200));
      check('下载只走 /dl/ 直链(未调用 /api/assets/ 端点)', srv.dlHits >= 2 && srv.assetHits === 0, JSON.stringify({ dl: srv.dlHits, asset: srv.assetHits }));
      check('未携带 Authorization(无 Token)', srv.requests.every(q => !q.auth));
    } finally { await srv.close(); cleanup(dir); }
  }

  // ---------- U5: scripts/update.sh 端到端(mock) ----------
  console.log('\n▶ U5 scripts/update.sh: 解密 UPDATE_TOKEN_ENC → 下载 update.js(回退 asset.url) → 应用 autofts.sh 更新');
  {
    const TOKEN = 'github_pat_SIM_updatesh_token_abcdefghijklmnop';
    const srv = await startMockGitHub({ token: TOKEN, files: FILES });
    const dir = makeDir();
    try {
      fs.copyFileSync(UPDATE_SH, path.join(dir, 'update.sh'));
      fs.writeFileSync(path.join(dir, 'autofts.sh'), OLD_SH);
      const seed = seedEncryptedToken(dir, TOKEN);
      check('测试夹具: 加密 Token 写入 config.json', seed.status === 0);
      const r = await runCmd('bash', [path.join(dir, 'update.sh')], {
        cwd: dir, timeout: 90000,
        env: Object.assign({}, process.env, { FTS_GITHUB_API_BASE: srv.base, FTS_UPDATE_REPO: 'test/repo', FTS_UPDATE_TOKEN: '' })
      });
      const out = r.out;
      check('update.sh exit 0 并输出 UPDATED 9.9.9 autofts.sh', r.code === 0 && /UPDATED 9\.9\.9 autofts\.sh/.test(out), 'exit=' + r.code + ' out=' + out.slice(-260));
      check('update.sh 已把 autofts.sh 原地更新到 v9.9.9', fs.readFileSync(path.join(dir, 'autofts.sh'), 'utf8') === NEW_SH);
      const relReqs = srv.requests.filter(q => q.path === '/repos/test/repo/releases/latest');
      check('update.sh 的引导脚本用解密出的 Token 访问 release API(Bearer)', relReqs.length >= 1 && relReqs.every(q => q.auth === 'Bearer ' + TOKEN), JSON.stringify(relReqs.map(q => q.auth.slice(0, 20))));
      const uj = srv.requests.find(q => q.path === '/api/assets/update.js');
      check('update.js 下载走 asset.url 回退(Accept: octet-stream + Bearer)', !!uj && /application\/octet-stream/i.test(uj.accept) && uj.auth === 'Bearer ' + TOKEN, uj && (uj.accept + ' ' + uj.auth.slice(0, 16)));
      check('update.sh 在目录里保留了 update.js', fs.existsSync(path.join(dir, 'update.js')) && fs.readFileSync(path.join(dir, 'update.js'), 'utf8') === UPDATE_JS_BUF.toString('utf8'));
    } finally { await srv.close(); cleanup(dir); }
  }

  // ---------- U6: scripts/update.ps1 端到端(mock, pwsh) ----------
  const hasPwsh = cp.spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
  if (!hasPwsh) {
    console.log('\n▶ U6 scripts/update.ps1: 跳过(未找到 pwsh)');
  } else {
    console.log('\n▶ U6 scripts/update.ps1: 解密 UPDATE_TOKEN_ENC → 下载 update.js(回退 asset.url) → 应用 autofts.ps1 更新');
    const TOKEN = 'github_pat_SIM_updateps1_token_abcdefghijklmnop';
    const srv = await startMockGitHub({ token: TOKEN, files: FILES });
    const dir = makeDir();
    try {
      fs.copyFileSync(UPDATE_PS1, path.join(dir, 'update.ps1'));
      fs.writeFileSync(path.join(dir, 'autofts.ps1'), OLD_PS1);
      const seed = seedEncryptedToken(dir, TOKEN);
      check('测试夹具: 加密 Token 写入 config.json', seed.status === 0);
      const r = await runCmd('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'update.ps1')], {
        cwd: dir, timeout: 120000,
        env: Object.assign({}, process.env, { FTS_GITHUB_API_BASE: srv.base, FTS_UPDATE_REPO: 'test/repo', FTS_UPDATE_TOKEN: '' })
      });
      const out = r.out;
      check('update.ps1 exit 0 并输出 UPDATED 9.9.9 autofts.ps1', r.code === 0 && /UPDATED 9\.9\.9 autofts\.ps1/.test(out), 'exit=' + r.code + ' out=' + out.slice(-300));
      check('update.ps1 已把 autofts.ps1 原地更新到 v9.9.9', fs.readFileSync(path.join(dir, 'autofts.ps1'), 'utf8').replace(/\r\n/g, '\n') === NEW_PS1);
      const relReqs = srv.requests.filter(q => q.path === '/repos/test/repo/releases/latest');
      check('update.ps1 引导脚本用解密出的 Token 访问 release API(Bearer)', relReqs.length >= 1 && relReqs.every(q => q.auth === 'Bearer ' + TOKEN), JSON.stringify(relReqs.map(q => q.auth.slice(0, 20))));
      check('update.js 下载走 asset.url 回退(Accept: octet-stream + Bearer)', srv.requests.some(q => q.path === '/api/assets/update.js' && /application\/octet-stream/i.test(q.accept) && q.auth === 'Bearer ' + TOKEN));
      check('临时 .update-boot.js 已清理', !fs.existsSync(path.join(dir, '.update-boot.js')));
    } finally { await srv.close(); cleanup(dir); }
  }

  console.log('\n========================================');
  console.log(`✅ ${PASS} 项通过 | ❌ ${FAIL} 项失败`);
  if (failures.length) { console.log('失败清单:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(FAIL === 0 ? 0 : 1);
})().catch(e => { console.error('❌ 测试异常: ' + (e && e.stack || e)); process.exit(1); });
