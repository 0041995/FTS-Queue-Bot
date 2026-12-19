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
      const message = `fts-${profile}-login:${wallet}:${Date.now()}:${Math.random()}`;
      state.challenges.set(`${profile}|${wallet}`, message);
      return json(200, { message });
    }
    if (action === 'session') {
      const wallet = String(body?.wallet || '').toLowerCase();
      const message = state.challenges.get(`${profile}|${wallet}`);
      let signer = null;
      try { signer = verifyMessage(message || '', String(body?.signature || '')); } catch { signer = null; }
      if (!message || !signer || signer.toLowerCase() !== wallet) return json(401, { error: 'INVALID_SIGNATURE', message: 'bad signature' });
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
    version: '1.9.0',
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
    captchaMode: 'disabled',
    captchaMaxAttempts: 2,
    captchaBackoffMs: 100,
    captchaPauseMs: 1000,
    captchaManualTimeoutMs: 10000,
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

test('验证码: CAPTCHA_REQUIRED 通过人工文件通道作答，答案不落日志且临时文件被清理', async () => {
  const server = await makeServer({ requireCaptchaV9: true });
  const root = tempRoot();
  const cap = makeLogger();
  process.env.FTS_CAPTCHA_FORCE_FILE = '1';
  try {
    V9.configure(testConfig(server, root, cap, { captchaMode: 'manual', captchaMaxAttempts: 2 }));
    const wallet = Wallet.createRandom();
    const answerPath = path.join(root, 'logs', `captcha-answer-v9-${wallet.address.slice(2, 8).toLowerCase()}.txt`);
    const solving = V9.acquirePermit({ profile: 'v9', address: wallet.address, privateKey: wallet.privateKey, room: 0, expectedRound: '840' });
    await waitFor(() => {
      const dir = path.join(root, 'logs', 'captcha');
      return fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.startsWith('manual-'));
    }, 8000, 'manual captcha image');
    fs.mkdirSync(path.dirname(answerPath), { recursive: true });
    fs.writeFileSync(answerPath, 'ABCDE', 'utf8');
    const res = await solving;
    assert.equal(res.permit.round, '840');
    assert.equal(fs.existsSync(answerPath), false);
    const capDir = path.join(root, 'logs', 'captcha');
    assert.equal(fs.existsSync(capDir) ? fs.readdirSync(capDir).length : 0, 0);
    assert.ok(cap.messages.some((m) => m.includes('需要人工验证码')));
    assert.equal(cap.messages.join('\n').includes('ABCDE'), false, '答案绝不能出现在日志消息中');
    // 答案文件被读取后立即删除；服务器只看到一次带验证码的 POST。
    const permitReqs = server.state.requests.filter((r) => r.path === '/api/entry-permit/permit');
    assert.equal(permitReqs.filter((r) => r.body?.captchaAnswer).length, 1);
  } finally {
    delete process.env.FTS_CAPTCHA_FORCE_FILE;
    await V9.close();
    await server.close();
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
