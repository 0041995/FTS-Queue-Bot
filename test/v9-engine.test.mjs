// v1.9.0 新增：V9/FStar 许可链、验证码兜底、浏览器自动化与依赖管理的本地测试。
// 只访问 127.0.0.1 的临时 mock 服务；不接触真实 fatris.fans，不发任何真实链上交易。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Wallet, verifyMessage } from 'ethers';
import { zipSync, strToU8 } from 'fflate';
import { EntryPermitClient, createNodeTransport } from '../src/v9/permit/client.mjs';
import { CaptchaManager } from '../src/v9/captcha/manager.mjs';
import { LocalWalletAdapter } from '../src/v9/wallet/adapters.mjs';
import { buildMinimalHeaders } from '../src/v9/http/headers.mjs';
import { findChromeExecutable } from '../src/v9/platform.mjs';
import { ensureCaptchaSolver, normalizeSolverAnswer, createAutoStrategy, _test as autoSolverTest } from '../src/v9/captcha/auto-solver.mjs';

const require = createRequire(import.meta.url);
const V9 = require('../src/v9.js');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fts-v19-'));
}

function makeLogger() {
  const messages = [];
  return {
    messages,
    logger: {
      debug() {},
      info(event, message) { messages.push(String(message)); },
      warn(event, message) { messages.push(String(message)); },
      error(event, message) { messages.push(String(message)); },
    },
  };
}

function makeServer(opts = {}) {
  const state = {
    requests: [],
    challenges: new Map(),
    sessions: new Map(),
    nonce: 0,
    token: 0,
    captchaRefresh: 0,
    v9Expected: opts.v9Expected || 840,
    fstarExpected: opts.fstarExpected || 120,
    requireCaptchaV9: Boolean(opts.requireCaptchaV9),
    fstarCaptchaFlow: Boolean(opts.fstarCaptchaFlow),
    // v1.11.0: 生产实测语义 —— 同一钱包新的 /challenge 会覆盖旧挑战；/session 用旧签名 -> BAD_LOGIN_SIGNATURE，
    // 已用过的挑战 -> CHALLENGE_EXPIRED。另提供 raceSessions(模拟其它浏览器并发登录抢先覆盖) 与 expireSessionOnce。
    raceSessions: Number(opts.raceSessions || 0),
    raceLeft: Number(opts.raceSessions || 0),
    expireSessionOnce: Boolean(opts.expireSessionOnce),
    expiredOnce: false,
    verifyOldChallenge: Boolean(opts.verifyOldChallenge),
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const raw = await new Promise((resolve, reject) => { let chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject); });
    let body = null;
    if (raw) { try { body = JSON.parse(raw); } catch { body = raw; } }
    state.requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, body });
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(data)); };
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>FTS local mock</title></head><body><h1>local mock</h1><script>window.__mockReady=true;</script></body></html>');
      return;
    }
    const m = url.pathname.match(/^\/api\/(entry-permit|fstar-permit)\/(challenge|session|permit|captcha\/refresh)$/);
    if (!m) return json(404, { error: 'not_found' });
    const profile = m[1] === 'fstar-permit' ? 'fstar' : 'v9';
    const action = m[2];
    if (action === 'challenge') {
      const wallet = String(body?.wallet || '').toLowerCase();
      const message = `fts-${profile}-login:${wallet}:${Date.now()}:${++state.nonce}:${Math.random()}`;
      state.challenges.set(`${profile}|${wallet}`, { message, used: false });
      return json(200, { message });
    }
    if (action === 'session') {
      const wallet = String(body?.wallet || '').toLowerCase();
      const ch = state.challenges.get(`${profile}|${wallet}`);
      const message = ch && ch.message;
      if (state.raceLeft > 0) {
        // 模拟: 请求发出后、/session 之前，另一个浏览器/网页登录同一钱包并把挑战覆盖成新的
        state.raceLeft--;
        const newer = `fts-${profile}-login:${wallet}:${Date.now()}:${++state.nonce}:other-browser`;
        state.challenges.set(`${profile}|${wallet}`, { message: newer, used: false });
        return json(401, { error: 'BAD_LOGIN_SIGNATURE', message: '钱包登录签名无效' });
      }
      let signer = null;
      try { signer = verifyMessage(message || '', String(body?.signature || '')); } catch { signer = null; }
      if (!message || !signer || signer.toLowerCase() !== wallet) return json(401, { error: 'BAD_LOGIN_SIGNATURE', message: '钱包登录签名无效' });
      if (state.verifyOldChallenge && ch.used) return json(401, { error: 'CHALLENGE_EXPIRED', message: '登录挑战已过期' });
      if (state.verifyOldChallenge && message && String(body?.message || '') && body.message !== message) return json(401, { error: 'BAD_LOGIN_SIGNATURE', message: '钱包登录签名无效' });
      if (ch) ch.used = true;
      const token = `${profile}-token-${++state.token}`;
      state.sessions.set(token, { profile, wallet });
      const expiresAt = profile === 'fstar' ? Math.floor(Date.now() / 1000) + 3600 : Date.now() + 3600 * 1000;
      return json(200, { token, expiresAt });
    }
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const session = state.sessions.get(token);
    if (!session || session.profile !== profile) return json(401, { error: 'SESSION_EXPIRED', message: 'expired' });
    if (action === 'captcha/refresh') {
      if (profile === 'fstar') ensureRefreshBody(roomFrom(body), body);
      state.captchaRefresh++;
      const details = { captchaId: `cap-${profile}-${state.captchaRefresh}`, imageDataUrl: PNG, prompt: '请输入图中 5 位字符' };
      return json(200, profile === 'fstar' ? { ok: true, details } : details);
    }
    if (action === 'permit') {
      if (state.expireSessionOnce && !state.expiredOnce) {
        state.expiredOnce = true;
        state.sessions.delete(token);
        return json(401, { error: 'SESSION_EXPIRED', message: '会话已过期' });
      }
      const room = Number(body?.room);
      if (!Number.isInteger(room) || room < 0 || room > 255) return json(400, { error: 'BAD_ROOM' });
      if (profile === 'v9') {
        if (state.requireCaptchaV9 && !body?.captchaAnswer) {
          return json(403, { error: 'CAPTCHA_REQUIRED', message: '需要验证码', details: { captchaId: 'cap-v9-1', imageDataUrl: PNG, prompt: '请输入图中字符' } });
        }
        if (state.requireCaptchaV9 && body.captchaAnswer !== 'ABCDE') {
          return json(403, { error: 'CAPTCHA_FAILED', message: '验证码错误' });
        }
      }
      if (profile === 'fstar' && state.fstarCaptchaFlow) {
        if (!body?.captchaAnswer) return json(403, { error: 'CAPTCHA_REQUIRED', message: '需要 FStar 验证码' });
        if (body.captchaAnswer !== 'RIGHT') return json(403, { error: 'CAPTCHA_FAILED', message: 'FStar 验证码错误' });
      }
      const round = profile === 'fstar' ? state.fstarExpected : state.v9Expected;
      const now = Math.floor(Date.now() / 1000);
      return json(200, {
        permit: { player: session.wallet, room, round: String(round), expiry: String(now + 300), nonce: String(++state.nonce) },
        signature: '0x' + 'ab'.repeat(65),
      });
    }
    json(404, { error: 'not_found' });
  });
  function roomFrom(body) { return body && body.room; }
  function ensureRefreshBody(room, body) {
    if (!Number.isInteger(room)) { state.badRefreshBody = true; }
  }
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}`;
      resolve({
        url, state, server,
        close: async () => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function testConfig(server, root, logger, extra = {}) {
  return {
    root,
    version: '1.11.0',
    gameUrl: `${server.url}/game`,
    fstarGameUrl: `${server.url}/fstar/`,
    permitApiBase: `${server.url}/api/entry-permit`,
    fstarApiBase: `${server.url}/api/fstar-permit`,
    browserAuto: false,
    browserAutoInstall: false,
    browserHeadless: true,
    browserEnvVary: true,
    browserStaggerMs: 0,
    extensionMode: 'off',
    // v1.11.0: 验证码只有一个开关 captchaAutoSolve；测试默认关闭，验证码用例单独打开
    captchaAutoSolve: false,
    captchaMaxAttempts: 2,
    captchaBackoffMs: 100,
    captchaPauseMs: 1000,
    captchaSolverTimeoutMs: 5000,
    logger: logger.logger,
    ...extra,
  };
}

test('V9: 许可链把挑战签名到一次性 permit，FStar 24h(秒) 会话能复用且身份绑定正确', async () => {
  const server = await makeServer();
  const root = tempRoot();
  const cap = makeLogger();
  try {
    V9.configure(testConfig(server, root, cap));
    const wallet = Wallet.createRandom();
    const args = { address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' };
    const a = await V9.acquirePermit({ profile: 'v9', ...args });
    assert.equal(a.permit.round, '840');
    assert.equal(a.permit.player.toLowerCase(), wallet.address.toLowerCase());
    assert.match(a.signature, /^0x[0-9a-f]+$/i);
    assert.equal(V9.getStatus().accounts[0].transport, 'node');
    assert.equal(V9.getStatus().accounts[0].profile, 'v9');

    const f1 = await V9.acquirePermit({ profile: 'fstar', ...args, expectedRound: '120' });
    assert.equal(f1.permit.round, '120');
    assert.equal(f1.profile, 'fstar');
    const fChallenge = server.state.requests.filter((r) => r.path.endsWith('/challenge') && r.path.includes('fstar-permit')).length;
    assert.equal(fChallenge, 1);
    const f2 = await V9.acquirePermit({ profile: 'fstar', ...args, expectedRound: '120' });
    assert.equal(f2.permit.round, '120');
    const fChallenge2 = server.state.requests.filter((r) => r.path.endsWith('/challenge') && r.path.includes('fstar-permit')).length;
    assert.equal(fChallenge2, 1, 'FStar 秒级 expiresAt 必须被归一化为毫秒并复用，不应在有效期内重复重新认证');
    const status = V9.getStatus();
    assert.equal(status.accounts.length, 2);
    assert.ok(status.accounts.some((a) => a.profile === 'fstar' && a.transport === 'node'));
    // Node 最小请求头：不伪造 Origin/Referer/浏览器 UA；Bearer 只用于许可请求。
    const permitReqs = server.state.requests.filter((r) => r.path.endsWith('/permit'));
    assert.ok(permitReqs.length >= 3);
    for (const r of permitReqs) {
      assert.equal(r.headers['content-type'], 'application/json');
      assert.ok(String(r.headers.authorization || '').startsWith('Bearer '));
      assert.equal(r.headers.origin, undefined);
      assert.equal(r.headers.referer, undefined);
    }
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V9: 许可 round 与本地 expectedRound 不一致时拒绝（不提交过期/错轮许可）', async () => {
  const server = await makeServer({ v9Expected: 841 });
  const root = tempRoot();
  try {
    V9.configure(testConfig(server, root, makeLogger()));
    const wallet = Wallet.createRandom();
    await assert.rejects(
      () => V9.acquirePermit({ profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' }),
      (err) => err.code === 'PERMIT_ROUND_MISMATCH',
    );
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('验证码(自动识别): CAPTCHA_REQUIRED 由脚本自动调用求解器作答，答案不落日志且临时图被清理', async () => {
  const server = await makeServer({ requireCaptchaV9: true });
  const root = tempRoot();
  const cap = makeLogger();
  try {
    // 测试夹具: <root>/captcha-solver/solver.cjs (与真实自动安装/自定义求解器同一入口)
    const solverDir = path.join(root, 'captcha-solver');
    fs.mkdirSync(solverDir, { recursive: true });
    fs.writeFileSync(path.join(solverDir, 'solver.cjs'), "process.stdout.write('ABCDE\\n');\n", 'utf8');
    V9.configure(testConfig(server, root, cap, { captchaAutoSolve: true, captchaMaxAttempts: 2 }));
    const wallet = Wallet.createRandom();
    const res = await V9.acquirePermit({ profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' });
    assert.equal(res.permit.round, '840');
    assert.ok(cap.messages.some((m) => m.includes('验证码自动识别完成')), '应记录自动识别完成事件');
    assert.equal(cap.messages.join('\n').includes('ABCDE'), false, '答案绝不能出现在日志消息中');
    const tmpDir = path.join(solverDir, 'tmp');
    assert.equal(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).length : 0, 0, '验证码临时图片应清理');
    const permitReqs = server.state.requests.filter((r) => r.path === '/api/entry-permit/permit');
    const withAnswer = permitReqs.filter((r) => r.body?.captchaAnswer);
    assert.equal(withAnswer.length, 1);
    assert.equal(withAnswer[0].body.captchaAnswer, 'ABCDE');
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('验证码(自动识别): 连续错误达上限后暂停账号(CAPTCHA_PAUSED)，暂停期内不再请求许可接口', async () => {
  const server = await makeServer({ requireCaptchaV9: true });
  const root = tempRoot();
  const cap = makeLogger();
  try {
    const solverDir = path.join(root, 'captcha-solver');
    fs.mkdirSync(solverDir, { recursive: true });
    fs.writeFileSync(path.join(solverDir, 'solver.cjs'), "process.stdout.write('ZZZZZ\\n');\n", 'utf8');
    V9.configure(testConfig(server, root, cap, { captchaAutoSolve: true, captchaMaxAttempts: 2, captchaBackoffMs: 20, captchaPauseMs: 5000 }));
    const wallet = Wallet.createRandom();
    const args = { profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' };
    await assert.rejects(() => V9.acquirePermit(args), (err) => err.code === 'CAPTCHA_PAUSED' || /验证码/.test(String(err.message)));
    const withAnswer = server.state.requests.filter((r) => r.path === '/api/entry-permit/permit' && r.body?.captchaAnswer);
    assert.equal(withAnswer.length, 2, '最多提交 maxAttempts 次答案，不会无限重试');
    assert.ok(cap.messages.some((m) => m.includes('验证码暂停')), '应记录账号暂停');
    const before = server.state.requests.length;
    await assert.rejects(() => V9.acquirePermit(args), (err) => err.code === 'CAPTCHA_PAUSED' || /暂停/.test(String(err.message)));
    assert.equal(server.state.requests.length, before, '暂停窗口内不应再发任何许可请求');
    assert.equal(cap.messages.join('\n').includes('ZZZZZ'), false);
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('验证码(自动识别): 关闭开关时遇到验证码不识别、直接暂停该账号', async () => {
  const server = await makeServer({ requireCaptchaV9: true });
  const root = tempRoot();
  const cap = makeLogger();
  try {
    V9.configure(testConfig(server, root, cap, { captchaAutoSolve: false }));
    const wallet = Wallet.createRandom();
    const args = { profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' };
    await assert.rejects(() => V9.acquirePermit(args));
    const withAnswer = server.state.requests.filter((r) => r.path === '/api/entry-permit/permit' && (r.body?.captchaAnswer || r.body?.captchaId));
    assert.equal(withAnswer.length, 0, '关闭自动识别后不提交任何验证码答案');
    assert.ok(cap.messages.some((m) => m.includes('验证码暂停') || m.includes('暂停')));
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('登录竞态(多浏览器同时登录同一钱包): /session 被并发挑战覆盖(401 BAD_LOGIN_SIGNATURE)自动换新挑战重试成功', async () => {
  const server = await makeServer({ raceSessions: 2 });
  const root = tempRoot();
  const logger = makeLogger();
  try {
    const wallet = Wallet.createRandom();
    const baseUrl = `${server.url}/api/entry-permit`;
    const client = new EntryPermitClient({
      baseUrl,
      walletAddress: wallet.address,
      wallet: new LocalWalletAdapter({ privateKey: wallet.privateKey }),
      transport: createNodeTransport({ baseUrl, headersBuilder: ({ token }) => buildMinimalHeaders({ token }) }),
      logger: logger.logger,
      maxLoginRetries: 4,
      loginBackoffBaseMs: 1,
      loginBackoffMaxMs: 5,
    });
    const data = await client.getPermit(0);
    assert.equal(data.permit.round, '840');
    const sessionCalls = server.state.requests.filter((r) => r.path === '/api/entry-permit/session');
    assert.equal(sessionCalls.length, 3, '2 次被并发登录覆盖 + 1 次成功');
    assert.equal(client.metrics.loginRetries, 2);
    assert.ok(logger.messages.some((m) => m.includes('并发登录覆盖')), '应记录登录重试原因');
    assert.equal(logger.messages.join('\n').includes(wallet.privateKey), false);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('登录竞态: 超过 maxLoginRetries 次仍被覆盖则明确失败(不会无限重试)', async () => {
  const server = await makeServer({ raceSessions: 5 });
  const root = tempRoot();
  const logger = makeLogger();
  try {
    const wallet = Wallet.createRandom();
    const baseUrl = `${server.url}/api/entry-permit`;
    const client = new EntryPermitClient({
      baseUrl, walletAddress: wallet.address,
      wallet: new LocalWalletAdapter({ privateKey: wallet.privateKey }),
      transport: createNodeTransport({ baseUrl, headersBuilder: ({ token }) => buildMinimalHeaders({ token }) }),
      logger: logger.logger, maxLoginRetries: 2, loginBackoffBaseMs: 1, loginBackoffMaxMs: 2,
    });
    await assert.rejects(() => client.getPermit(0), (err) => err.code === 'BAD_LOGIN_SIGNATURE');
    const sessionCalls = server.state.requests.filter((r) => r.path === '/api/entry-permit/session');
    assert.equal(sessionCalls.length, 2);
    assert.equal(client.metrics.loginRetries, 1);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('会话过期(SESSION_EXPIRED): 自动清会话、重新挑战登录并重试一次成功', async () => {
  const server = await makeServer({ expireSessionOnce: true });
  const root = tempRoot();
  const logger = makeLogger();
  try {
    const wallet = Wallet.createRandom();
    const baseUrl = `${server.url}/api/entry-permit`;
    const client = new EntryPermitClient({
      baseUrl, walletAddress: wallet.address,
      wallet: new LocalWalletAdapter({ privateKey: wallet.privateKey }),
      transport: createNodeTransport({ baseUrl, headersBuilder: ({ token }) => buildMinimalHeaders({ token }) }),
      logger: logger.logger, maxLoginRetries: 3, loginBackoffBaseMs: 1, loginBackoffMaxMs: 2,
    });
    const data = await client.getPermit(0);
    assert.equal(data.permit.round, '840');
    assert.equal(server.state.requests.filter((r) => r.path === '/api/entry-permit/challenge').length, 2);
    assert.equal(server.state.requests.filter((r) => r.path === '/api/entry-permit/session').length, 2);
    assert.equal(client.metrics.sessionRefreshes, 1);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同账号并发申请许可: 引擎按账号串行化，登录只做一次(不会互相覆盖挑战)', async () => {
  const server = await makeServer();
  const root = tempRoot();
  try {
    V9.configure(testConfig(server, root, makeLogger()));
    const wallet = Wallet.createRandom();
    const args = { profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' };
    const [a, b] = await Promise.all([V9.acquirePermit(args), V9.acquirePermit(args)]);
    assert.equal(a.permit.round, '840');
    assert.equal(b.permit.round, '840');
    assert.notEqual(a.permit.nonce, b.permit.nonce);
    const challenges = server.state.requests.filter((r) => r.path === '/api/entry-permit/challenge').length;
    assert.equal(challenges, 1, '串行化后第二次申请复用会话，只登录一次');
    assert.equal(server.state.requests.filter((r) => r.path === '/api/entry-permit/permit').length, 2);
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('验证码求解器: 自动准备/复用/兜底安装逻辑(注入桩，不联网) + 答案规范化', async () => {
  const root = tempRoot();
  try {
    // 1) 已有自定义 solver.cjs 直接复用
    const dir1 = path.join(root, 's1');
    fs.mkdirSync(dir1, { recursive: true });
    fs.writeFileSync(path.join(dir1, 'solver.cjs'), "process.stdout.write('AB12\\n');\n");
    const d1 = ensureCaptchaSolver({ solverDir: dir1, run: () => ({ status: 1, stdout: '', stderr: '' }), platform: 'linux', env: {} });
    assert.equal(d1.kind, 'custom');
    assert.equal(d1.command, process.execPath);
    // 2) Python 可用 -> 安装 ddddocr 到 solverDir/pydeps 并 selftest 通过
    const dir2 = path.join(root, 's2');
    const calls2 = [];
    const run2 = (cmd, args) => {
      calls2.push([cmd, ...args].join(' '));
      if (args.includes('-c')) return { status: 0, stdout: '3\n', stderr: '' };
      if (args.includes('install') && args.includes('ddddocr')) return { status: 0, stdout: '', stderr: '' };
      if (args.includes('--selftest')) return { status: 0, stdout: 'OK\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    };
    const d2 = ensureCaptchaSolver({ solverDir: dir2, run: run2, platform: 'linux', env: {}, npmMirrors: ['https://registry.npmmirror.com'], pypiMirrors: ['https://pypi.tuna.tsinghua.edu.cn/simple'], pypiMirrors2: [] });
    assert.equal(d2.kind, 'ddddocr');
    assert.ok(calls2.some((c) => c.includes('pip') && c.includes('install') && c.includes('ddddocr') && c.includes('pypi.tuna.tsinghua.edu.cn') && c.includes('--target')), '应使用国内 pip 镜像安装到脚本目录');
    assert.ok(fs.existsSync(path.join(dir2, 'installed.json')));
    // 3) 无 Python -> 走 npm 镜像安装 tesseract.js 兜底
    const dir3 = path.join(root, 's3');
    const calls3 = [];
    const run3 = (cmd, args) => {
      calls3.push([cmd, ...args].join(' '));
      if (cmd === 'python3' || cmd === 'python' || cmd === 'py') return { status: 127, stdout: '', stderr: 'not found' };
      if (cmd === 'npm' && args[0] === 'install') {
        fs.mkdirSync(path.join(dir3, 'node_modules', 'tesseract.js'), { recursive: true });
        fs.writeFileSync(path.join(dir3, 'node_modules', 'tesseract.js', 'package.json'), '{}');
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args.includes('--selftest')) return { status: 0, stdout: 'OK\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    };
    const d3 = ensureCaptchaSolver({ solverDir: dir3, run: run3, platform: 'linux', env: {}, npmMirrors: ['https://registry.npmmirror.com'], pypiMirrors: ['https://pypi.tuna.tsinghua.edu.cn/simple'] });
    assert.equal(d3.kind, 'tesseract');
    assert.ok(calls3.some((c) => c.includes('npm install') && c.includes('registry.npmmirror.com') && c.includes('tesseract.js')), '应使用国内 npm 镜像安装 tesseract.js');
    // 4) 答案规范化: 取最后一行/去空白/空/过长拒绝
    assert.equal(normalizeSolverAnswer('noise\n AB 12 \n'), 'AB12');
    assert.throws(() => normalizeSolverAnswer('  \n'), (e) => e.code === 'CAPTCHA_SOLVER_EMPTY');
    assert.throws(() => normalizeSolverAnswer('x'.repeat(101)), (e) => e.code === 'CAPTCHA_ANSWER_INVALID');
    // 5) createAutoStrategy 走注入求解器，只输出答案且临时图清理
    const dir4 = path.join(root, 's4');
    fs.mkdirSync(dir4, { recursive: true });
    const logs = [];
    const strat = createAutoStrategy({
      solverDir: dir4, logger: { info: (e, m, f) => logs.push([e, m, f]), warn: () => { } }, timeoutMs: 2000,
      ensureFn: () => ({ kind: 'custom', command: 'x', args: [], solverDir: dir4 }),
      solveImpl: async (solver, file) => { assert.ok(fs.existsSync(file), '临时图应存在'); return 'Q7W9\n'; },
    });
    const out = await strat.solve({ challenge: { captchaId: 'c1', mimeType: 'image/png', imageBytes: Buffer.from([1, 2, 3]) } });
    assert.deepEqual(out, { captchaId: 'c1', captchaAnswer: 'Q7W9' });
    assert.equal(JSON.stringify(logs).includes('Q7W9'), false, '日志/字段只含答案长度，不含答案');
    assert.equal(fs.readdirSync(path.join(dir4, 'tmp')).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('FStar 验证码: CAPTCHA_FAILED 后的 refresh 带 {room}，只重试有界次数并拿到许可', async () => {
  const server = await makeServer({ fstarCaptchaFlow: true });
  const root = tempRoot();
  const logger = makeLogger();
  try {
    const wallet = Wallet.createRandom();
    const baseUrl = `${server.url}/api/fstar-permit`;
    let solves = 0;
    const captchaConfig = {
      captcha: {
        mode: 'local-command', maxAttempts: 3, backoffBaseMs: 100, maxBackoffMs: 300, pauseMs: 1000,
        manualTimeoutMs: 5000, refreshBeforeRetry: true, localCommand: 'unused', localArgs: [], localTimeoutMs: 1000,
        externalEndpoint: null, externalApiKeyEnv: 'X', allowExternalSolving: false, externalTimeoutMs: 1000,
      },
    };
    const strategy = { name: 'test-solver', async solve({ challenge }) { solves++; return { captchaId: challenge.captchaId, captchaAnswer: solves === 1 ? 'WRONG' : 'RIGHT' }; } };
    const manager = new CaptchaManager({ config: captchaConfig, strategy, logger: logger.logger });
    const client = new EntryPermitClient({
      baseUrl,
      walletAddress: wallet.address,
      wallet: new LocalWalletAdapter({ privateKey: wallet.privateKey }),
      transport: createNodeTransport({ baseUrl, headersBuilder: ({ token }) => buildMinimalHeaders({ token }) }),
      logger: logger.logger,
      maxAuthRetries: 1,
      captchaManager: manager,
      captchaRefreshBody: (room) => ({ room }),
    });
    const data = await client.getPermit(2);
    assert.equal(data.permit.round, '120');
    assert.equal(data.permit.room, 2);
    assert.equal(solves, 2);
    const refreshReqs = server.state.requests.filter((r) => r.path === '/api/fstar-permit/captcha/refresh');
    assert.ok(refreshReqs.length >= 2);
    for (const r of refreshReqs) assert.deepEqual(r.body, { room: 2 });
    assert.equal(server.state.requests.filter((r) => r.path === '/api/fstar-permit/challenge').length, 1);
    assert.equal(logger.messages.join('\n').includes('RIGHT'), false);
    assert.equal(logger.messages.join('\n').includes('WRONG'), false);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('受管浏览器: 同一进程/同一浏览器分别完成 V9 与 FStar 页面上下文许可（环境画像/自然请求头）', async (t) => {
  if (!findChromeExecutable({ env: process.env, preferExtension: false })) {
    t.skip('本机未找到系统 Chromium/Chrome/Edge；自动安装另由依赖测试覆盖');
    return;
  }
  const server = await makeServer();
  const root = tempRoot();
  const cap = makeLogger();
  try {
    V9.configure(testConfig(server, root, cap, {
      browserAuto: true,
      browserAutoInstall: false,
      extensionMode: 'off',
      browserEnvVary: true,
      browserHeadless: true,
      browserPageTimeoutMs: 15000,
      browserLaunchTimeoutMs: 45000,
    }));
    const wallet = Wallet.createRandom();
    const v9 = await V9.acquirePermit({ profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' });
    assert.equal(v9.permit.round, '840');
    const fstarPermit = await V9.acquirePermit({ profile: 'fstar', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '120' });
    assert.equal(fstarPermit.permit.round, '120');
    const st = V9.getStatus();
    assert.equal(st.browserReady, true);
    assert.equal(st.accounts.length, 2);
    assert.ok(st.accounts.every((a) => a.transport === 'page' && a.page === true));
    assert.ok(st.accounts.every((a) => a.envId));
    const permitReqs = server.state.requests.filter((r) => r.path.endsWith('/permit'));
    assert.ok(permitReqs.length >= 2);
    for (const r of permitReqs) {
      const ua = String(r.headers['user-agent'] || '');
      assert.match(ua, /Chrome\/\d+/);
      assert.equal(/HeadlessChrome/i.test(ua), false, '环境画像应把真实浏览器 UA 覆盖为自洽的非 Headless UA');
    }
    assert.ok(cap.messages.some((m) => /受控浏览器已启动|受管浏览器/.test(m)));
  } finally {
    await V9.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('受管浏览器依赖: ZIP 解压防目录穿越，Chrome for Testing 元数据/显式浏览器路径解析', async () => {
  const root = tempRoot();
  try {
    const zip = Buffer.from(zipSync({
      'chrome-linux64/chrome': strToU8('fake-chrome'),
      'chrome-linux64/readme.txt': strToU8('hello'),
    }));
    const got = V9._test.extractZipBuffer(zip, root);
    assert.equal(got.files, 2);
    assert.equal(fs.readFileSync(path.join(root, 'chrome-linux64', 'readme.txt'), 'utf8'), 'hello');
    const evil = Buffer.from(zipSync({ '../escape.txt': strToU8('nope') }));
    assert.throws(() => V9._test.extractZipBuffer(evil, path.join(root, 'evil')), /不安全路径/);
    const fakeExe = path.join(root, 'fake-browser.exe');
    fs.writeFileSync(fakeExe, 'fake');
    const resolved = await V9._test.ensureManagedBrowser({
      root, explicitPath: fakeExe, autoInstall: false, platform: { name: 'windows', isWindows: true, isLinux: false, isTermux: false, arch: 'x64' }, env: {}, preferExtension: false,
    });
    assert.equal(resolved.path, fakeExe);
    assert.equal(resolved.source, 'configured');
    const meta = await V9._test.getChromeForTestingInfo({
      platformName: 'linux', arch: 'x64',
      fetchImpl: async () => ({ ok: true, json: async () => ({ channels: { Stable: { version: '123.0.6300.1', downloads: { chrome: [{ platform: 'linux64', url: 'https://example.invalid/chrome-linux64.zip' }] } } } }) }),
    });
    assert.equal(meta.platformKey, 'linux64');
    assert.equal(meta.version, '123.0.6300.1');
    await assert.rejects(() => V9._test.getChromeForTestingInfo({ platformName: 'android', arch: 'arm64', fetchImpl: async () => ({ ok: false }) }), /不支持自动下载/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
