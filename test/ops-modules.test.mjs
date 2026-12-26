// v1.12.0 新增：多代理池 / 钱包-代理-RPC 亲和 / 封禁归因 / 容量提醒 / 静默失败 / 日终归集 / Gas 策略 / 代理传输
// 全部为本地单元测试（mock 代理与 mock 节点在 127.0.0.1 临时端口），不联网、不发真实交易、不花真钱。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { parseUnits, parseEther } from 'ethers';
import {
  ProxyPool, normalizeProxyEntry, proxyIdFor, maskProxyRaw,
  AffinityScheduler,
  BanAttributor, classifyPermitOutcome, classifyPermitError, verdictKey, describeVerdict, OUTCOME,
  evaluateCapacity, formatCapacityAlert, normalizeCapacityPolicy,
  classifyRpcOutcome, SilentFailureTracker, crossCheckRead, verifyReceipt, verifyTransaction, reconcilePendingTx, PendingTxRegistry, normalizeReceipt, SILENT_KINDS,
  sweepSafety, planNativeStep, planWalletSweep, runWalletSweep,
  computeLegacyGasPrice, computeEip1559Fees, computeGasLimit, evaluateGasAlert, GasLedger, dayKeyCn, clampGasPrice,
  requestViaProxy, socks5Connect, createProxyFetch, toWei, fromWei,
  socks4Connect, openTunnelThroughProxy, parseProxyEndpoint, startLocalRelay, probeProxyTunnel,
  // v1.14.0: 钱包生命周期 / 每日限制 / 储备 / 安全删除 / 换 IP / 矿机
  CST_OFFSET_MS, DAY_MS, cstDayKey, cstDayNumber, cstNextMidnightMs, cstHHMM,
  isDailyLimitCode, isDailyLimitMessage, isDailyLimitError, normalizeDailyScope,
  dailyLimitPatch, parseDailyScopes, isDailyLimitExpired, clearDailyLimitPatch, clearDailyLimitFields,
  isGameRecord, isReserveRecord, isRosterRecord, rosterCount, reserveCount, planReserveTopUp, makeReserveRecord,
  canDeleteWallet, parseTimeMs, isPendingSweepRecord, findMissedSweeps, pendingSweepPatch, sweepSuccessPatch, fundSuccessPatch, blocksFunding,
  IP_ROTATE_MODES, normalizeRotateMode, planIpRotation, parseExitIpResponse, isExitIpChanged, IpRotationTracker,
  MINER_RELEASE_DAYS, releaseEndMs, normalizeV9Position, normalizeFstarPosition, normalizeLegacyLock, normalizeLegacyMachine,
  positionStatus, summarizeMinerScan, hasActiveMiner, minerProtectionUntil, buildFstarWithdrawMins, buildV9WithdrawMins, planMinerWithdraw,
} from '../src/v9/ops/index.mjs';

const require = createRequire(import.meta.url);
const V9 = require('../src/v9.js');
const GWEI = 10n ** 9n;

function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

// ============================================================================
// 1. 多代理池
// ============================================================================
test('ProxyPool: 解析条目/脱敏 label（不含凭证）/ 无效 URL 不抛', () => {
  const e = normalizeProxyEntry('http://user:secret@1.2.3.4:8080');
  assert.equal(e.protocol, 'http');
  assert.equal(e.hasCredentials, true);
  assert.equal(e.label, 'http://1.2.3.4:8080');
  assert.ok(!e.label.includes('secret') && !e.label.includes('user'));
  assert.equal(e.type, 'unknown');
  assert.equal(e.region, null);
  const e2 = normalizeProxyEntry({ url: 'socks5://5.6.7.8:1080', type: 'residential', region: 'SG', rpcNodes: ['https://rpc.sg.example'] });
  assert.equal(e2.protocol, 'socks5');
  assert.equal(e2.type, 'residential');
  assert.equal(e2.region, 'sg');
  assert.deepEqual(e2.rpcNodes, ['https://rpc.sg.example']);
  assert.equal(e2.label, 'socks5://5.6.7.8:1080');
  assert.equal(normalizeProxyEntry(''), null);
  assert.equal(normalizeProxyEntry(null), null);
  const bad = normalizeProxyEntry('ftp://x:1');
  assert.ok(bad && bad.error === 'PROXY_URL_INVALID');
  assert.ok(maskProxyRaw('http://u:p@h:1').includes('***@'));
  assert.equal(proxyIdFor('http://1.2.3.4:8080'), proxyIdFor('http://other:pass@1.2.3.4:8080'), 'id 与凭证无关');
  assert.notEqual(proxyIdFor('http://1.2.3.4:8080'), proxyIdFor('http://1.2.3.4:8081'));
});

test('ProxyPool: 每代理时间窗令牌计数 C —— 达到 C 后拒绝, 滑动窗口过后恢复', () => {
  const clk = fakeClock();
  const pool = new ProxyPool({ capacity: 2, windowMs: 1000, now: clk.now });
  const a = pool.add('http://10.0.0.1:8080');
  pool.add({ url: 'http://10.0.0.2:8080', type: 'datacenter' });
  assert.equal(pool.size, 2);
  assert.equal(pool.remaining(a.id), 2);
  assert.equal(pool.tryAcquirePermit(a.id), true);
  assert.equal(pool.tryAcquirePermit(a.id), true);
  assert.equal(pool.tryAcquirePermit(a.id), false, '达到 C 后必须拒绝(触发 CAPTCHA 阈值前冷却/轮换)');
  assert.equal(pool.isUsable(a.id), false);
  assert.equal(pool.permitsInWindow(a.id), 2);
  assert.equal(pool.remaining(a.id), 0);
  assert.ok(pool.usableIds().length === 1, '另一个代理仍可用');
  assert.equal(pool.snapshot().usable, 1);
  clk.advance(999);
  assert.equal(pool.tryAcquirePermit(a.id), false);
  clk.advance(2);
  assert.equal(pool.isUsable(a.id), true, '滑动窗口过后恢复');
  assert.equal(pool.tryAcquirePermit(a.id), true);
});

test('ProxyPool: CAPTCHA → 代理冷却(非封禁); 失败阈值冷却; 封禁/解封; 快照脱敏', () => {
  const clk = fakeClock();
  const pool = new ProxyPool({ capacity: 6, windowMs: 60000, cooldownMs: 5000, banCooldownMs: 60000, maxFailures: 3, now: clk.now });
  const p = pool.add({ url: 'http://user:pw@10.1.1.1:3128', type: 'residential', region: 'sg' });
  assert.ok(!pool.snapshot().proxies[0].label.includes('pw'));
  pool.onCaptcha(p.id);
  assert.equal(pool.isUsable(p.id), false);
  assert.equal(pool.get(p.id).banned, false, 'CAPTCHA 不是封禁');
  assert.equal(pool.get(p.id).captchaCount, 1);
  clk.advance(5001);
  assert.equal(pool.isUsable(p.id), true);
  pool.onFailure(p.id); pool.onFailure(p.id);
  assert.equal(pool.isUsable(p.id), true, '连续失败未达阈值不冷却');
  pool.onFailure(p.id);
  assert.equal(pool.isUsable(p.id), false, '连续失败达到阈值 → 冷却');
  clk.advance(5001);
  pool.onSuccess(p.id, { latencyMs: 120 });
  assert.equal(pool.get(p.id).failures, 0);
  assert.equal(pool.get(p.id).latencyMs, 120);
  pool.markBanned(p.id, 'nginx403');
  assert.equal(pool.get(p.id).banned, true);
  assert.equal(pool.get(p.id).banReason, 'nginx403');
  assert.equal(pool.isUsable(p.id), false);
  assert.equal(pool.usableIds().length, 0);
  const snap = pool.snapshot();
  assert.equal(snap.banned, 1);
  assert.equal(snap.proxies[0].usable, false);
  assert.ok(!JSON.stringify(snap).includes('pw'), '快照不含凭证');
  pool.unban(p.id);
  assert.equal(pool.isUsable(p.id), true);
});

// ============================================================================
// 2. 钱包-代理-RPC 亲和
// ============================================================================
test('Affinity: 粘性绑定 / 均匀摊开 / 容量不足返回 null(排队)', () => {
  const clk = fakeClock();
  const pool = new ProxyPool({ capacity: 1, windowMs: 60000, now: clk.now });
  const p1 = pool.add({ url: 'http://10.0.0.1:1', type: 'datacenter' });
  const p2 = pool.add({ url: 'http://10.0.0.2:1', type: 'datacenter' });
  const aff = new AffinityScheduler({ pool, now: clk.now });
  const w1 = '0x' + '11'.repeat(20), w2 = '0x' + '22'.repeat(20), w3 = '0x' + '33'.repeat(20);
  const b1 = aff.bindWallet(w1);
  assert.ok(b1 === p1.id || b1 === p2.id);
  assert.equal(aff.bindWallet(w1), b1, '同一钱包会话内粘性绑定同一代理');
  const b2 = aff.bindWallet(w2);
  assert.notEqual(b2, b1, '等容量代理之间应摊开不同钱包');
  assert.equal(aff.bindWallet(w2), b2);
  // 两个代理各 C=1: 各消费 1 个令牌后容量耗尽
  assert.equal(pool.tryAcquirePermit(b1), true);
  assert.equal(pool.tryAcquirePermit(b2), true);
  const b3 = aff.bindWallet(w3);
  assert.equal(b3, null, '容量耗尽 → 新钱包排队(不得在同一 IP 超额发证)');
  assert.equal(aff.walletsOnProxy(b1).length, 1);

  // 释放/重绑
  aff.releaseWallet(w1);
  assert.equal(aff.bindWallet(w1), null);
  clk.advance(60001); // 窗口滑过 → 容量恢复
  const nb = aff.rebindWallet(w3, { exclude: [b1] });
  assert.ok(nb === b2 || nb === b1);
  assert.notEqual(nb, b1, 'rebind exclude 生效');
  assert.equal(nb, b2);
});

test('Affinity: RPC 地域/延迟匹配 —— 不交叉错配到无关地域, 已封代理无 RPC', () => {
  const pool = new ProxyPool({ capacity: 6 });
  const psg = pool.add({ url: 'http://10.0.0.1:1', region: 'sg', type: 'residential' });
  const pde = pool.add({ url: 'http://10.0.0.2:1', region: 'de' });
  const pnone = pool.add({ url: 'http://10.0.0.3:1' });
  const aff = new AffinityScheduler({
    pool,
    rpcNodes: [
      { url: 'https://rpc-de.example', region: 'de', latencyMs: 10 },
      { url: 'https://rpc-sg.example', region: 'sg', latencyMs: 180 },
      { url: 'https://rpc-neutral.example', latencyMs: 60 },
    ],
  });
  assert.equal(aff.rpcFor(psg.id).url, 'https://rpc-sg.example', 'sg 代理只能配 sg 节点(不选延迟更低的 de 节点)');
  assert.equal(aff.rpcFor(pde.id).url, 'https://rpc-de.example');
  assert.equal(aff.rpcFor(pnone.id).url, 'https://rpc-de.example', '无地域代理取最低延迟');
  // 没有同地域节点时: 只能用地域中立节点, 绝不配到明确属于其它地域的节点
  pool.add({ url: 'http://10.0.0.4:1', region: 'jp' });
  const pjp = pool.list().find((p) => p.region === 'jp');
  assert.equal(aff.rpcFor(pjp.id).url, 'https://rpc-neutral.example');
  // rpcNodes 显式限制
  const plim = pool.add({ url: 'http://10.0.0.5:1', region: 'de', rpcNodes: ['https://rpc-sg.example'] });
  assert.equal(aff.rpcFor(plim.id), null, '显式 rpcNodes 与地域冲突 → 不错配');
  pool.markBanned(psg.id, 'nginx403');
  assert.equal(aff.rpcFor(psg.id), null, '已封代理不分配 RPC');
  const ctx = aff.walletContext('0xAbCdEf0000000000000000000000000000000001');
  assert.ok(ctx.proxyId && ctx.proxyLabel && ctx.rpc);
  // 延迟更新后选更快的同地域节点
  const aff2 = new AffinityScheduler({ pool, rpcNodes: [{ url: 'https://a.example', region: 'sg', latencyMs: 500 }, { url: 'https://b.example', region: 'sg', latencyMs: 300 }, { url: 'https://c.example', region: 'de', latencyMs: 1 }] });
  const pool2 = aff2.pool; const sg = pool2.add({ url: 'http://10.9.9.9:1', region: 'sg' });
  assert.equal(aff2.rpcFor(sg.id).url, 'https://b.example');
  aff2.updateNodeLatency('https://a.example', 100);
  assert.equal(aff2.rpcFor(sg.id).url, 'https://a.example');
});

// ============================================================================
// 3. 封禁归因
// ============================================================================
test('归因分类: nginx 裸 403 vs 应用层 JSON / CAPTCHA / 网络', () => {
  assert.equal(classifyPermitOutcome({ status: 403, body: '<html>403 Forbidden nginx</html>' }).kind, OUTCOME.NGINX_403);
  assert.equal(classifyPermitOutcome({ status: 403, body: '' }).kind, OUTCOME.NGINX_403);
  assert.equal(classifyPermitOutcome({ status: 403, body: { error: 'CAPTCHA_REQUIRED', details: {} } }).kind, OUTCOME.CAPTCHA_REQUIRED);
  assert.equal(classifyPermitOutcome({ status: 403, body: { error: 'CAPTCHA_FAILED' } }).kind, OUTCOME.CAPTCHA_FAILED);
  assert.equal(classifyPermitOutcome({ status: 403, body: { error: 'ACCESS_DENIED', message: 'x' } }).kind, OUTCOME.APP_ERROR);
  assert.equal(classifyPermitOutcome({ status: 200, body: { permit: {} } }).kind, OUTCOME.SUCCESS);
  assert.equal(classifyPermitOutcome({ status: 404, body: { error: 'not_found' } }).kind, OUTCOME.APP_ERROR);
  assert.equal(classifyPermitOutcome({ networkError: true }).kind, OUTCOME.NETWORK);
  // thrown errors
  const nginx = Object.assign(new Error('invalid error response body'), { code: 'HTTP_403', status: 403 });
  assert.equal(classifyPermitError(nginx).kind, OUTCOME.NGINX_403);
  assert.equal(classifyPermitError({ code: 'CAPTCHA_REQUIRED', status: 403 }).kind, OUTCOME.CAPTCHA_REQUIRED);
  assert.equal(classifyPermitError({ code: 'CAPTCHA_PAUSED', status: 403 }).kind, OUTCOME.CAPTCHA_REQUIRED);
  assert.equal(classifyPermitError({ code: 'SESSION_EXPIRED', status: 401 }).kind, OUTCOME.BUSINESS);
  assert.equal(classifyPermitError({ code: 'PERMIT_NETWORK_ERROR' }).kind, OUTCOME.NETWORK);
  assert.equal(classifyPermitError({ code: 'HTTP_502', status: 502 }).kind, OUTCOME.TRANSIENT);
  assert.equal(classifyPermitError(null).kind, OUTCOME.NETWORK);
  // v1.13.0: 429/限流 → RATE_LIMITED(IP 级信号)；正常业务/竞态结果 → BUSINESS(永远不是封禁证据)
  assert.equal(classifyPermitError({ code: 'RATE_LIMITED', status: 429 }).kind, OUTCOME.RATE_LIMITED);
  assert.equal(classifyPermitOutcome({ status: 429, body: { error: 'TOO_MANY_REQUESTS' } }).kind, OUTCOME.RATE_LIMITED);
  assert.equal(classifyPermitError({ code: 'BAD_ROOM', status: 400 }).kind, OUTCOME.BUSINESS);
  assert.equal(classifyPermitError({ code: 'PERMIT_ROUND_MISMATCH', status: 409 }).kind, OUTCOME.BUSINESS);
  assert.equal(classifyPermitError({ code: 'ALREADY_JOINED', status: 409 }).kind, OUTCOME.BUSINESS);
  assert.equal(classifyPermitOutcome({ status: 400, body: { error: 'BAD_ROOM', message: '房间无效' } }).kind, OUTCOME.BUSINESS);
  // 2026-12-26 真实观测: FStar 许可 API 在 Node 最小请求头通道返回 403 CLIENT_FORBIDDEN("请通过官方 DApp 浏览器页面参与")，
  // 受管浏览器页面上下文通道正常签发 → 客户端通道要求，不是钱包/IP 封禁证据
  assert.equal(classifyPermitError({ code: 'CLIENT_FORBIDDEN', status: 403 }).kind, OUTCOME.BUSINESS);
  assert.equal(classifyPermitOutcome({ status: 403, body: { error: 'CLIENT_FORBIDDEN', message: '请通过官方 DApp 浏览器页面参与' } }).kind, OUTCOME.BUSINESS);
  assert.equal(classifyPermitError({ code: 'WALLET_REJECTED', status: 403 }).kind, OUTCOME.WALLET_REJECTED);
  // 业务/本地校验错误不累计任何钱包封禁证据
  {
    const t0 = 1_700_000_000_000;
    const a = new BanAttributor({ now: () => t0 + 1000, minProxiesForWalletBan: 2 });
    for (const p of ['p1', 'p2']) {
      a.record({ ts: t0 + 1, wallet: '0xw0', proxyId: p, kind: OUTCOME.SUCCESS });
      a.record({ ts: t0 + 2, wallet: '0xw1', proxyId: p, kind: OUTCOME.SUCCESS });
      a.record({ ts: t0 + 3, wallet: '0xw0', proxyId: p, kind: OUTCOME.BUSINESS, status: 409, code: 'PERMIT_ROUND_MISMATCH' });
      a.record({ ts: t0 + 4, wallet: '0xw0', proxyId: p, kind: OUTCOME.RATE_LIMITED, status: 429 });
    }
    const r = a.evaluate();
    assert.equal(r.walletBans.length, 0, 'BUSINESS/RATE_LIMITED 不能定罪钱包');
    assert.equal(r.ipBans.length, 0, 'BUSINESS/RATE_LIMITED 不构成 IP 封禁');
    assert.equal(r.rateLimitCooldowns.length, 2);
    assert.ok(r.rateLimitCooldowns.every((c) => c.action === 'cooldown_proxy' && c.scope === 'rate_limit'));
  }
});

test('归因: nginx 裸 403 → IP 封禁(高置信度, 即使单钱包单条证据)', () => {
  const a = new BanAttributor();
  a.record({ wallet: '0xW1', proxyId: 'p1', kind: OUTCOME.NGINX_403, status: 403 });
  const r = a.evaluate();
  assert.equal(r.ipBans.length, 1);
  assert.equal(r.ipBans[0].proxyId, 'p1');
  assert.equal(r.ipBans[0].reason, 'nginx403');
  assert.equal(r.ipBans[0].confidence, 'high');
  assert.equal(r.walletBans.length, 0);
  assert.ok(describeVerdict(r.ipBans[0]).includes('IP 封禁'));
  assert.ok(verdictKey(r.ipBans[0]).startsWith('ip|p1|'));
});

test('归因: 同代理多钱包失败 + 换干净代理恢复 → IP 封禁; 证据不足不结论', () => {
  const t0 = 1_700_000_000_000;
  const a = new BanAttributor({ now: () => t0 + 1000, minWalletsForIpBan: 2 });
  // 仅一个钱包在 p1 失败 → 证据不足
  a.record({ ts: t0, wallet: '0xw1', proxyId: 'p1', kind: OUTCOME.APP_ERROR, status: 403 });
  assert.equal(a.evaluate().ipBans.length, 0, '单个钱包失败不足以判 IP 封禁');
  // 第二个钱包也在 p1 失败 → 两个钱包同代理失败, 但没有“换干净代理恢复”的证据 → 仍不结论
  a.record({ ts: t0 + 100, wallet: '0xw2', proxyId: 'p1', kind: OUTCOME.APP_ERROR, status: 403 });
  assert.equal(a.evaluate().ipBans.length, 0, '无恢复证据 → 不猜测');
  // w1 换到 p2 成功(恢复证据) → IP 封禁 p1
  a.record({ ts: t0 + 200, wallet: '0xw1', proxyId: 'p2', kind: OUTCOME.SUCCESS });
  const r = a.evaluate();
  assert.equal(r.ipBans.length, 1);
  assert.equal(r.ipBans[0].proxyId, 'p1');
  assert.equal(r.ipBans[0].reason, 'multi-wallet-failure+recovery-on-clean-proxy');
  assert.deepEqual(r.ipBans[0].wallets.sort(), ['0xw1', '0xw2']);
});

test('归因: 同一钱包在多个干净代理仍被拒、其它钱包在同代理正常 → 钱包受限', () => {
  const t0 = 1_700_000_000_000;
  const a = new BanAttributor({ now: () => t0 + 5000, minProxiesForWalletBan: 2 });
  // p1, p2 都是“干净代理”: 各有其它钱包成功
  a.record({ ts: t0, wallet: '0xw1', proxyId: 'p1', kind: OUTCOME.SUCCESS });
  a.record({ ts: t0, wallet: '0xw2', proxyId: 'p2', kind: OUTCOME.SUCCESS });
  // 受害钱包 w0 在 p1 和 p2 都被应用层拒绝
  a.record({ ts: t0 + 10, wallet: '0xw0', proxyId: 'p1', kind: OUTCOME.APP_ERROR, status: 403, code: 'ACCESS_DENIED' });
  a.record({ ts: t0 + 20, wallet: '0xw0', proxyId: 'p2', kind: OUTCOME.APP_ERROR, status: 403, code: 'ACCESS_DENIED' });
  const r = a.evaluate();
  assert.equal(r.walletBans.length, 1);
  assert.equal(r.walletBans[0].wallet, '0xw0');
  assert.deepEqual(r.walletBans[0].proxies.sort(), ['p1', 'p2']);
  assert.equal(r.ipBans.length, 0, '其它钱包在 p1/p2 正常 → 不是 IP 封禁');
  assert.ok(describeVerdict(r.walletBans[0]).includes('钱包受限'));
  // 只在一个干净代理被拒 → 证据不足
  const b = new BanAttributor({ now: () => t0 + 5000 });
  b.record({ ts: t0, wallet: '0xw1', proxyId: 'p1', kind: OUTCOME.SUCCESS });
  b.record({ ts: t0 + 10, wallet: '0xw0', proxyId: 'p1', kind: OUTCOME.APP_ERROR, status: 403 });
  assert.equal(b.evaluate().walletBans.length, 0);
  // 被拒后在其它代理恢复 → 不是钱包受限
  const c = new BanAttributor({ now: () => t0 + 5000 });
  c.record({ ts: t0, wallet: '0xw1', proxyId: 'p1', kind: OUTCOME.SUCCESS });
  c.record({ ts: t0, wallet: '0xw2', proxyId: 'p2', kind: OUTCOME.SUCCESS });
  c.record({ ts: t0 + 10, wallet: '0xw0', proxyId: 'p1', kind: OUTCOME.APP_ERROR, status: 403 });
  c.record({ ts: t0 + 20, wallet: '0xw0', proxyId: 'p2', kind: OUTCOME.APP_ERROR, status: 403 });
  c.record({ ts: t0 + 30, wallet: '0xw0', proxyId: 'p3', kind: OUTCOME.SUCCESS });
  assert.equal(c.evaluate().walletBans.length, 0, '恢复后不再判钱包受限');
});

test('归因: CAPTCHA_REQUIRED 只触发 IP 冷却, 绝不判为钱包封禁', () => {
  const t0 = 1_700_000_000_000;
  const a = new BanAttributor({ now: () => t0 + 5000 });
  a.record({ ts: t0, wallet: '0xw1', proxyId: 'p1', kind: OUTCOME.SUCCESS });
  a.record({ ts: t0, wallet: '0xw2', proxyId: 'p2', kind: OUTCOME.SUCCESS });
  // 同一钱包在两个干净代理上都收到 CAPTCHA_REQUIRED
  a.record({ ts: t0 + 10, wallet: '0xw0', proxyId: 'p1', kind: OUTCOME.CAPTCHA_REQUIRED, status: 403, code: 'CAPTCHA_REQUIRED' });
  a.record({ ts: t0 + 20, wallet: '0xw0', proxyId: 'p2', kind: OUTCOME.CAPTCHA_FAILED, status: 403 });
  const r = a.evaluate();
  assert.equal(r.walletBans.length, 0, 'CAPTCHA 不是钱包封禁证据');
  assert.equal(r.ipBans.length, 0, 'CAPTCHA 也不是封禁, 只是 IP 冷却信号');
  assert.equal(r.captchaCooldowns.length, 2);
  assert.ok(r.captchaCooldowns.every((c) => c.action === 'cooldown_proxy'));
  assert.deepEqual(r.captchaCooldowns.map((c) => c.proxyId).sort(), ['p1', 'p2']);
});

// ============================================================================
// 4. 资源不足提醒 P / C / W
// ============================================================================
test('容量提醒: P×C < W 触发(含 P/W/C/缺口/建议), 策略 warn/throttle/block 动作不同', () => {
  const ev = evaluateCapacity({ wallets: 13, proxies: [{ usable: true }, { usable: true }], capacity: 6, policy: 'warn' });
  assert.equal(ev.insufficient, true);
  assert.equal(ev.P, 2); assert.equal(ev.W, 13); assert.equal(ev.C, 6);
  assert.equal(ev.totalCapacity, 12);
  assert.equal(ev.neededProxies, 3);
  assert.equal(ev.gapProxies, 1);
  assert.equal(ev.gapSlots, 1);
  assert.equal(ev.suggestAddProxies, 1);
  assert.equal(ev.suggestReduceWallets, 1);
  assert.equal(ev.action, 'warn');
  for (const s of ['P=2', 'W=13', 'C=6', '缺口', '再补 1 个代理', '减少 1 个钱包', 'CAPTCHA']) assert.ok(ev.message.includes(s), '消息应含: ' + s);
  assert.ok(formatCapacityAlert(ev).startsWith('[ALERT][CAPACITY]'));
  const th = evaluateCapacity({ wallets: 13, proxies: 2, capacity: 6, policy: 'throttle' });
  assert.equal(th.action, 'throttle'); assert.equal(th.activeLimit, 12); assert.equal(th.queued, 1);
  assert.ok(th.message.includes('排队节流'));
  const bl = evaluateCapacity({ wallets: 13, proxies: 2, capacity: 6, policy: 'block' });
  assert.equal(bl.action, 'block');
  assert.ok(bl.message.includes('阻止启动'));
  assert.equal(normalizeCapacityPolicy('bogus'), 'warn');
});

test('容量提醒: 动态变化 —— 充足/不足/补代理恢复/代理被封再不足/需求超过承载', () => {
  const base = { capacity: 6, policy: 'throttle' };
  assert.equal(evaluateCapacity({ ...base, wallets: 12, proxies: 2 }).insufficient, false);
  const g1 = evaluateCapacity({ ...base, wallets: 13, proxies: 2 });
  assert.equal(g1.insufficient, true);
  assert.equal(g1.severity, 'medium');
  // 新增一个代理 → 恢复充足
  const ok2 = evaluateCapacity({ ...base, wallets: 13, proxies: [{ usable: true }, { usable: true }, { usable: true }] });
  assert.equal(ok2.insufficient, false);
  // 一个代理被封(usable=false) → 又不足
  const g2 = evaluateCapacity({ ...base, wallets: 13, proxies: [{ usable: true }, { usable: true }, { usable: false }] });
  assert.equal(g2.insufficient, true);
  assert.equal(g2.P, 2);
  // 钱包归集回收 2 个 → 恢复
  assert.equal(evaluateCapacity({ ...base, wallets: 11, proxies: 2 }).insufficient, false);
  // 没有可用代理 → critical
  const g0 = evaluateCapacity({ ...base, wallets: 1, proxies: [] });
  assert.equal(g0.insufficient, true); assert.equal(g0.severity, 'critical'); assert.equal(g0.P, 0);
  // 未来时间窗发证需求超过承载
  const gd = evaluateCapacity({ ...base, wallets: 2, proxies: 2, windowDemand: 15 });
  assert.equal(gd.insufficient, true); assert.equal(gd.demandGap, 3); assert.equal(gd.suggestAddProxies, 1);
  // W=0 不告警
  assert.equal(evaluateCapacity({ ...base, wallets: 0, proxies: 0 }).insufficient, false);
});

// ============================================================================
// 5. 节点静默失败检测
// ============================================================================
test('静默失败分类: 空返回/结构异常/回执缺失/限流伪装成功', () => {
  assert.equal(classifyRpcOutcome({ method: 'eth_call', result: '0x' }).silent, true);
  assert.equal(classifyRpcOutcome({ method: 'eth_call', result: null }).kind, SILENT_KINDS.EMPTY_RESULT);
  assert.equal(classifyRpcOutcome({ method: 'eth_blockNumber', result: null }).silent, true);
  assert.equal(classifyRpcOutcome({ method: 'eth_blockNumber', result: '0x' }).silent, true);
  assert.equal(classifyRpcOutcome({ method: 'eth_blockNumber', result: undefined }).kind, SILENT_KINDS.EMPTY_RESULT);
  assert.equal(classifyRpcOutcome({ method: 'eth_getBalance', result: '0x0' }).silent, false, '0x0 是合法余额 0');
  const nh = classifyRpcOutcome({ method: 'eth_getTransactionReceipt', result: null });
  assert.equal(nh.silent, false); assert.equal(nh.kind, 'not-found');
  const bh = classifyRpcOutcome({ method: 'eth_sendRawTransaction', result: '0xnothex' });
  assert.equal(bh.silent, true); assert.equal(bh.kind, SILENT_KINDS.MALFORMED_RESULT);
  assert.equal(classifyRpcOutcome({ method: 'eth_sendRawTransaction', result: '0x' + 'ab'.repeat(32) }).ok, true);
  const rl = classifyRpcOutcome({ method: 'eth_blockNumber', result: 'rate limit exceeded' });
  assert.equal(rl.silent, true); assert.equal(rl.kind, SILENT_KINDS.RATE_LIMIT_AS_SUCCESS);
  const rl2 = classifyRpcOutcome({ method: 'eth_gasPrice', result: { error: { message: 'Too Many Requests' } } });
  assert.equal(rl2.silent, true); assert.equal(rl2.kind, SILENT_KINDS.RATE_LIMIT_AS_SUCCESS);
  assert.equal(classifyRpcOutcome({ method: 'eth_call', error: { message: 'x' } }).kind, 'rpc-error');
  assert.equal(classifyRpcOutcome({ method: 'eth_call', result: '0x1', httpStatus: 429 }).silent, false);
  assert.equal(classifyRpcOutcome({ method: 'eth_call', result: '0x' + '00'.repeat(32) }).ok, true);
});

test('静默失败追踪: 连续报告达阈值 → 冷却; 成功清零连续计数', () => {
  const clk = fakeClock();
  const tr = new SilentFailureTracker({ threshold: 2, cooldownMs: 5000, now: clk.now });
  tr.report('n1', SILENT_KINDS.EMPTY_RESULT, 'x');
  assert.equal(tr.isCooling('n1'), false);
  tr.report('n1', SILENT_KINDS.RECEIPT_MISSING, 'y');
  assert.equal(tr.isCooling('n1'), true);
  assert.ok(tr.cooldownLeft('n1') > 0);
  assert.equal(tr.stats()[0].total, 2);
  assert.equal(tr.stats()[0].byKind[SILENT_KINDS.RECEIPT_MISSING], 1);
  clk.advance(5001);
  assert.equal(tr.isCooling('n1'), false);
  tr.report('n1', SILENT_KINDS.STATE_STALE); tr.success('n1'); tr.report('n1', SILENT_KINDS.STATE_STALE);
  assert.equal(tr.isCooling('n1'), false, '成功清零连续计数');
  assert.equal(tr.stats()[0].successes, 1);
  assert.equal(tr.isCooling('unknown'), false);
  assert.equal(tr.cooldownLeft('unknown'), 0);
});

test('交叉核验 crossCheckRead: 一致/不一致/第二来源失败不破坏主读取', async () => {
  const ok = await crossCheckRead({ primary: async () => 940n, secondary: async () => 940n, label: 'expectedRound' });
  assert.equal(ok.ok, true); assert.equal(ok.crossChecked, true); assert.equal(ok.value, 940n);
  const bad = await crossCheckRead({ primary: async () => 940n, secondary: async () => 939n, label: 'expectedRound' });
  assert.equal(bad.ok, false); assert.equal(bad.kind, SILENT_KINDS.STATE_MISMATCH); assert.equal(bad.primary, 940n); assert.equal(bad.secondary, 939n);
  const sec = await crossCheckRead({ primary: async () => ({ a: 1n, b: [2n] }), secondary: async () => { throw new Error('down'); } });
  assert.equal(sec.ok, true); assert.equal(sec.crossChecked, false); assert.ok(sec.secondaryError.includes('down'));
  const deep = await crossCheckRead({ primary: async () => [1n, 'x'], secondary: async () => [1n, 'x'] });
  assert.equal(deep.crossChecked, true);
  const perr = await crossCheckRead({ primary: async () => { throw new Error('primary down'); } });
  assert.equal(perr.ok, false); assert.equal(perr.kind, 'primary-error');
});

test('回执核验 verifyReceipt / verifyTransaction / reconcilePendingTx / PendingTxRegistry', async () => {
  assert.equal(verifyReceipt(null).kind, SILENT_KINDS.RECEIPT_MISSING);
  assert.equal(verifyReceipt({ status: 0, blockNumber: 5 }).kind, SILENT_KINDS.RECEIPT_STATUS_ZERO);
  assert.equal(verifyReceipt({ status: '0x0', blockNumber: '0x5' }).kind, SILENT_KINDS.RECEIPT_STATUS_ZERO);
  assert.equal(verifyReceipt({ status: '0x1', blockNumber: '0x5', transactionHash: '0x' + 'aa'.repeat(32) }, { expectTxHash: '0x' + 'bb'.repeat(32) }).kind, SILENT_KINDS.TX_HASH_MISMATCH);
  assert.equal(verifyReceipt({ status: '0x1', blockNumber: '0x0' }).ok, false);
  const good = verifyReceipt({ status: '0x1', blockNumber: '0x10', transactionHash: '0x' + 'aa'.repeat(32), gasUsed: '0x5208' }, { expectTxHash: '0x' + 'aa'.repeat(32) });
  assert.equal(good.ok, true); assert.equal(good.receipt.blockNumber, 16); assert.equal(good.receipt.gasUsed, 21000n);
  assert.equal(normalizeReceipt({ status: '0x1', blockNumber: '0x2' }).status, 1);

  const hash = '0x' + '12'.repeat(32);
  let polls = 0;
  const vt = await verifyTransaction({ txHash: hash, timeoutMs: 1000, pollMs: 1, sleepFn: async () => { }, getReceipt: async () => (++polls >= 3 ? { status: '0x1', blockNumber: '0x5', transactionHash: hash } : null) });
  assert.equal(vt.ok, true);
  const vt0 = await verifyTransaction({ txHash: hash, timeoutMs: 10, getReceipt: async () => ({ status: '0x0', blockNumber: '0x5', transactionHash: hash }) });
  assert.equal(vt0.kind, SILENT_KINDS.RECEIPT_STATUS_ZERO);
  const vtN = await verifyTransaction({ txHash: hash, getReceipt: async () => ({ status: 1, blockNumber: 5, transactionHash: hash }), expectedNonce: 7, getLatestNonce: async () => 7 });
  assert.equal(vtN.kind, SILENT_KINDS.NONCE_NOT_ADVANCED);
  const vtN2 = await verifyTransaction({ txHash: hash, getReceipt: async () => ({ status: 1, blockNumber: 5, transactionHash: hash }), expectedNonce: 7, getLatestNonce: async () => 8 });
  assert.equal(vtN2.ok, true);
  const vtS = await verifyTransaction({ txHash: hash, getReceipt: async () => ({ status: 1, blockNumber: 5, transactionHash: hash }), checkState: async () => false });
  assert.equal(vtS.kind, SILENT_KINDS.STATE_MISMATCH);
  const vtM = await verifyTransaction({ txHash: hash, timeoutMs: 10, getReceipt: async () => null, expectedNonce: 3, getLatestNonce: async () => 4 });
  assert.equal(vtM.ok, false); assert.equal(vtM.kind, SILENT_KINDS.RECEIPT_MISSING); assert.equal(vtM.nonceAdvanced, true);

  const base = { txHash: hash, nonce: 5 };
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => ({ status: 1, blockNumber: 9, transactionHash: hash }) })).status, 'confirmed');
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => ({ status: 0, blockNumber: 9, transactionHash: hash }) })).status, 'reverted');
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => null, getLatestNonce: async () => 6, getPendingNonce: async () => 6 })).status, 'confirmed');
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => null, getLatestNonce: async () => 5, getPendingNonce: async () => 6 })).status, 'pending');
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => null, getLatestNonce: async () => 5, getPendingNonce: async () => 5 })).status, 'dropped');
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => null, getLatestNonce: async () => 5, getPendingNonce: async () => 5, getTransaction: async () => ({ hash }) })).status, 'pending');
  assert.equal((await reconcilePendingTx({ ...base, getReceipt: async () => null })).status, 'unknown');

  const clk = fakeClock();
  const reg = new PendingTxRegistry({ ttlMs: 1000, now: clk.now });
  const first = reg.begin('walletA|room0|r1', { hash, nonce: 3 });
  assert.equal(first.existed, false);
  assert.equal(reg.has('walletA|room0|r1'), true);
  assert.equal(reg.begin('walletA|room0|r1').existed, true, '防重复广播');
  reg.resolve('walletA|room0|r1');
  assert.equal(reg.has('walletA|room0|r1'), false);
  reg.begin('k', {}); clk.advance(1001); assert.equal(reg.size(), 0, 'TTL 过期清理');
});

// ============================================================================
// 6. 日终归集
// ============================================================================
const SWEEP_TARGET = '0x' + 'aa'.repeat(20);
const SWEEP_WALLET = '0x' + 'bb'.repeat(20);
const OTHER = '0x' + 'cc'.repeat(20);

test('归集安全: 目标白名单 / 禁止归集主账户/列表账户 / 不能归集给自己', () => {
  assert.equal(sweepSafety({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, whitelist: [SWEEP_TARGET] }).ok, true);
  assert.equal(sweepSafety({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, whitelist: [OTHER] }).code, 'TARGET_NOT_WHITELISTED');
  assert.equal(sweepSafety({ wallet: SWEEP_TARGET, target: SWEEP_TARGET, whitelist: [SWEEP_TARGET] }).code, 'SELF_TARGET');
  assert.equal(sweepSafety({ wallet: SWEEP_TARGET, target: OTHER, whitelist: [OTHER], protectedAddresses: [SWEEP_TARGET] }).code, 'PROTECTED_SOURCE', '主账户/列表账户资产绝不能被归集');
  assert.equal(sweepSafety({ wallet: SWEEP_WALLET, target: OTHER, protectedAddresses: [SWEEP_TARGET, OTHER] }).ok, true, 'protected 里是目标/列表账户本身是正常的');
  assert.equal(sweepSafety({ wallet: 'bad', target: SWEEP_TARGET }).code, 'WALLET_INVALID');
  assert.equal(sweepSafety({ wallet: SWEEP_WALLET, target: '' }).code, 'TARGET_INVALID');
  // 白名单为空 = 不限制目标(但仍校验地址格式与受保护账户)
  assert.equal(sweepSafety({ wallet: SWEEP_WALLET, target: SWEEP_TARGET }).ok, true);
});

test('归集规划: 先代币后 BNB; BNB 精确扣除 gas 预留; 灰尘/低于 gas 成本跳过', () => {
  const gp = 1n * GWEI; // 1 gwei
  const plan = planWalletSweep({
    address: SWEEP_WALLET,
    nativeBalanceWei: parseEther('0.01'),
    tokenBalances: { USDT: parseUnits('100', 18), FTS: 0n, FSTAR: parseUnits('50', 18) },
    tokens: ['USDT', 'FTS', 'FSTAR'],
    gasPriceWei: gp,
    tokenGasLimit: { USDT: 60000n, FSTAR: 70000n },
    bufferBps: 130,
  });
  assert.deepEqual(plan.steps.map((s) => s.asset), ['USDT', 'FSTAR', 'BNB'], '顺序: 代币在前, BNB 最后');
  assert.equal(plan.steps[0].amount, parseUnits('100', 18), '代币归集全额');
  assert.equal(plan.steps[1].amount, parseUnits('50', 18));
  // bufferPct=130 表示 130%(1.3 倍 gas 预留)
  const usdtGas = (60000n * gp * 130n) / 100n;
  const fstarGas = (70000n * gp * 130n) / 100n;
  const nativeReserve = (21000n * gp * 130n) / 100n;
  assert.equal(plan.tokenGasCostWei, usdtGas + fstarGas);
  assert.equal(plan.nativeGasReserveWei, nativeReserve);
  const nativeStep = plan.steps[2];
  assert.equal(nativeStep.amount, parseEther('0.01') - usdtGas - fstarGas - nativeReserve, 'BNB 金额 = 余额 − 代币 gas 预留 − 本次 BNB 转账 gas 预留');
  assert.ok(nativeStep.amount > 0n);
  assert.equal(plan.reserveWei, usdtGas + fstarGas + nativeReserve);
  assert.ok(plan.skipped.find((s) => s.asset === 'FTS' && s.reason === 'zero'));
  assert.equal(plan.skipped.find((s) => s.asset === 'BNB'), undefined);

  // 灰尘跳过 + 低于 gas 成本跳过
  const plan2 = planWalletSweep({
    nativeBalanceWei: parseEther('0.01'),
    tokenBalances: { USDT: parseUnits('0.0001', 18), FTS: parseUnits('100', 18), FSTAR: parseUnits('1', 18) },
    tokens: ['USDT', 'FTS', 'FSTAR'], gasPriceWei: gp,
    dustWei: { USDT: parseUnits('0.01', 18), FSTAR: parseUnits('2', 18) },
    quoteToNative: (token, amount) => (token === 'FTS' ? amount / 10n ** 20n : amount),  // FTS 100 个折合 1 wei 原生币 → 远低于 gas 成本
  });
  assert.deepEqual(plan2.steps.map((s) => s.asset), ['BNB'], '三种代币都应被跳过');
  assert.equal(plan2.skipped.find((s) => s.asset === 'USDT').reason, 'dust');
  assert.equal(plan2.skipped.find((s) => s.asset === 'FTS').reason, 'below-gas-cost');
  assert.equal(plan2.skipped.find((s) => s.asset === 'FSTAR').reason, 'dust');

  // BNB 不足以覆盖 gas 预留 → 跳过 BNB(不发起必败转账)
  const pSkip = planNativeStep({ nativeBalanceWei: 1000n, gasPriceWei: gp, gasLimit: 21000n, bufferBps: 130 });
  assert.equal(pSkip.skip, true); assert.equal(pSkip.reason, 'insufficient-for-gas-reserve');
  // BNB 扣完预留只剩灰尘 → skip dust
  const pDust = planNativeStep({ nativeBalanceWei: (21000n * gp * 130n) / 100n + 100n, gasPriceWei: gp, dustWei: parseEther('0.0001') });
  assert.equal(pDust.skip, true); assert.equal(pDust.reason, 'dust');
});

// 内存假链：真实扣减余额/记回执/可注入失败
class FakeSweepChain {
  constructor({ bnb, tokens = {}, gasPrice = 1n * GWEI, gasUsedToken = 50000n } = {}) {
    this.bal = new Map([[SWEEP_WALLET, { bnb: BigInt(bnb), tokens: new Map(Object.entries(tokens).map(([k, v]) => [k, BigInt(v)])) }], [SWEEP_TARGET, { bnb: 0n, tokens: new Map() }]]);
    this.gasPrice = gasPrice; this.gasUsedToken = gasUsedToken;
    this.receipts = new Map(); this.txs = new Map(); this.calls = []; this.failovers = []; this.receiptReads = new Map();
    this.failNextToken = 0; this.dropNextToken = 0; this.hideReceiptOnce = false; this.seq = 0;
    this.throwOnSendToken = 0;
  }
  _acct(a) { const k = String(a).toLowerCase(); if (!this.bal.has(k)) this.bal.set(k, { bnb: 0n, tokens: new Map() }); return this.bal.get(k); }
  async getNativeBalance(a) { return this._acct(a).bnb; }
  async getTokenBalance(t, a) { return this._acct(a).tokens.get(t) || 0n; }
  async getGasPrice() { return this.gasPrice; }
  _hash() { return '0x' + (++this.seq).toString(16).padStart(64, '0'); }
  async sendToken({ token, from, to, amount, gasLimit }) {
    this.calls.push({ kind: 'token', token, from, to, amount: BigInt(amount), gasLimit });
    if (this.throwOnSendToken > 0) { this.throwOnSendToken--; const e = new Error('node timeout'); e.code = 'TIMEOUT'; throw e; }
    const h = this._hash();
    if (this.dropNextToken > 0) { this.dropNextToken--; return h; }  // 返回 hash 但被丢弃: 无回执/无状态变化
    const f = this._acct(from), t = this._acct(to);
    const bal = f.tokens.get(token) || 0n;
    if (bal < BigInt(amount)) throw new Error('ERC20: transfer amount exceeds balance');
    const fee = this.gasUsedToken * this.gasPrice;
    if (f.bnb < fee) throw new Error('insufficient funds for gas');
    f.bnb -= fee; f.tokens.set(token, bal - BigInt(amount));
    t.tokens.set(token, (t.tokens.get(token) || 0n) + BigInt(amount));
    this.receipts.set(h, { status: 1, blockNumber: 100 + this.seq, transactionHash: h, gasUsed: this.gasUsedToken, effectiveGasPrice: this.gasPrice });
    return h;
  }
  async sendNative({ from, to, value, gasLimit }) {
    this.calls.push({ kind: 'native', from, to, value: BigInt(value), gasLimit });
    const f = this._acct(from), t = this._acct(to);
    const fee = BigInt(gasLimit) * this.gasPrice;
    if (f.bnb < BigInt(value) + fee) throw new Error('insufficient funds for gas * price + value');
    f.bnb -= BigInt(value) + fee; t.bnb += BigInt(value);
    const h = this._hash();
    this.receipts.set(h, { status: 1, blockNumber: 100 + this.seq, transactionHash: h, gasUsed: BigInt(gasLimit), effectiveGasPrice: this.gasPrice });
    return h;
  }
  async getReceipt(h) {
    const r = this.receipts.get(h) || null;
    if (!r) return null;
    if (this.hideReceiptOnce) { const n = this.receiptReads.get(h) || 0; this.receiptReads.set(h, n + 1); if (n === 0) return null; }
    return r;
  }
  async waitReceipt(h) { return this.getReceipt(h); }
  async getTransaction(h) { return this.txs.get(h) || null; }
  async failover(reason) { this.failovers.push(reason); }
}

test('归集执行: 多子钱包 BNB+USDT → 指定列表账户; 先代币后 BNB; gas 预留正确; 列表账户资产不动', async () => {
  const chain = new FakeSweepChain({ bnb: parseEther('0.01'), tokens: { USDT: parseUnits('100', 18) } });
  const calls = [];
  const res = await runWalletSweep({
    wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT', 'FTS', 'FSTAR'],
    whitelist: [SWEEP_TARGET], protectedAddresses: [SWEEP_TARGET],
    nativeDustWei: parseEther('0.0001'), bufferBps: 130,
    onEvent: (ev, d) => calls.push(ev + ':' + (d.asset || '')),
  });
  assert.equal(res.ok, true); assert.equal(res.status, 'swept');
  assert.deepEqual(res.swept.map((s) => s.asset), ['USDT', 'BNB']);
  assert.deepEqual(chain.calls.map((c) => c.kind), ['token', 'native'], '执行顺序: 先代币, 后原生 BNB');
  const target = chain._acct(SWEEP_TARGET);
  assert.equal(target.tokens.get('USDT'), parseUnits('100', 18), 'USDT 全额到达列表账户');
  const nativeCall = chain.calls[1];
  const expectReserve = (21000n * chain.gasPrice * 130n) / 100n;
  const usdtFee = 50000n * chain.gasPrice;
  assert.equal(nativeCall.value, parseEther('0.01') - usdtFee - expectReserve, 'BNB 归集额精确 = 代币后余额 − gas 预留');
  assert.equal(target.bnb, nativeCall.value, 'BNB 到达列表账户');
  const leftover = chain._acct(SWEEP_WALLET).bnb;
  assert.equal(leftover, expectReserve - 21000n * chain.gasPrice, '子钱包留有 gas 预留余额, 未因归集 BNB 导致 gas 不足');
  assert.ok(leftover >= 0n && leftover < parseEther('0.0001'), '剩余为灰尘量级');
  assert.ok(calls.includes('swept:USDT') && calls.includes('swept:BNB'));
  assert.equal(chain.failovers.length, 0);
});

test('归集执行: 失败换节点重试 / 丢包重发 / 已上链但回执隐藏不重发防双花 / 回执 status=0 不重发', async () => {
  // (a) sendToken 首次抛网络错误 → failover → 重试成功
  {
    const chain = new FakeSweepChain({ bnb: parseEther('0.01'), tokens: { USDT: parseUnits('5', 18) } });
    chain.throwOnSendToken = 1;
    const res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT'], nativeDustWei: parseEther('0.001') });
    assert.equal(res.ok, true);
    assert.equal(chain.calls.filter((c) => c.kind === 'token').length, 2, '第一次抛错后重试一次');
    assert.ok(chain.failovers.includes('send-failed'));
    assert.equal(chain._acct(SWEEP_TARGET).tokens.get('USDT'), parseUnits('5', 18));
  }
  // (b) 首次返回 hash 但被丢弃(无回执/无状态) → 查链确认无此交易后重发 → 成功; 只成功一次(无双花)
  {
    const chain = new FakeSweepChain({ bnb: parseEther('0.01'), tokens: { USDT: parseUnits('5', 18) } });
    chain.dropNextToken = 1;
    const res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT'], nativeDustWei: parseEther('0.001') });
    assert.equal(res.ok, true);
    assert.equal(chain.calls.filter((c) => c.kind === 'token').length, 2);
    assert.ok(chain.failovers.includes('receipt-missing') && chain.failovers.includes('previous-tx-dropped'));
    assert.equal(chain._acct(SWEEP_TARGET).tokens.get('USDT'), parseUnits('5', 18), '只到账一次(无重复转账)');
  }
  // (c) 交易已上链但首次回执读取为 null(节点隐藏回执) → 重试循环按 txHash 查到回执 → 不重发
  {
    const chain = new FakeSweepChain({ bnb: parseEther('0.01'), tokens: { USDT: parseUnits('5', 18) } });
    chain.hideReceiptOnce = true;
    const res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT'], nativeDustWei: parseEther('0.001') });
    assert.equal(res.ok, true);
    assert.equal(chain.calls.filter((c) => c.kind === 'token').length, 1, '已上链绝不重发');
    assert.equal(chain._acct(SWEEP_TARGET).tokens.get('USDT'), parseUnits('5', 18));
  }
  // (d) 回执 status=0(revert) → 判失败且不重发
  {
    const chain = new FakeSweepChain({ bnb: parseEther('0.01'), tokens: { USDT: parseUnits('5', 18) } });
    const orig = chain.sendToken.bind(chain);
    chain.sendToken = async (args) => { const h = await orig(args); chain.receipts.get(h).status = 0; chain.bal.delete(lcAddr(args.from)); return h; };
    const res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT'] });
    assert.equal(res.ok, false); assert.equal(res.error, 'reverted'); assert.equal(res.status, 'failed');
    assert.equal(chain.calls.length, 1, 'revert 不重发');
  }
  function lcAddr(a) { return String(a).toLowerCase(); }
});

test('归集执行: 白名单/受保护账户拒绝(零发送); 灰尘跳过; 少量 BNB 仅够 gas 时不归集 BNB', async () => {
  const chain = new FakeSweepChain({ bnb: parseEther('0.01'), tokens: { USDT: parseUnits('5', 18), FSTAR: parseUnits('0.000001', 18) } });
  // 目标不在白名单 → refused, 不发任何交易
  let res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT'], whitelist: [OTHER] });
  assert.equal(res.ok, false); assert.equal(res.status, 'refused'); assert.equal(res.reason, 'TARGET_NOT_WHITELISTED');
  assert.equal(chain.calls.length, 0, '白名单校验失败 → 零交易');
  // 受保护源(主账户/列表账户) → refused
  res = await runWalletSweep({ wallet: SWEEP_TARGET, target: SWEEP_TARGET, chain, tokens: ['USDT'], protectedAddresses: [SWEEP_TARGET] });
  assert.equal(res.status, 'refused'); assert.equal(chain.calls.length, 0);
  // 灰尘 FSTAR 跳过; USDT 归集; BNB 根据余额决定
  res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain, tokens: ['USDT', 'FSTAR'], dustWei: { FSTAR: parseUnits('0.001', 18) }, nativeDustWei: parseEther('0.0001'), bufferBps: 130 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.swept.map((s) => s.asset), ['USDT', 'BNB']);
  assert.equal(res.skipped.find((s) => s.asset === 'FSTAR').reason, 'dust');
  assert.equal(chain._acct(SWEEP_TARGET).tokens.get('FSTAR') || 0n, 0n, '灰尘 FSTAR 未被转账');

  // 子钱包 BNB 刚好不够覆盖预留 → 只归集代币, 跳过 BNB(不失败)
  const nativeReserve2 = (21000n * GWEI * 130n) / 100n;
  const chain2 = new FakeSweepChain({ bnb: (50000n * GWEI) + nativeReserve2 - 1n, tokens: { USDT: parseUnits('1', 18) }, gasPrice: GWEI });
  // 先给子钱包足够 BNB 付 USDT 转账费: 上面 bnb 已含 token fee 估算; 执行后剩余 < 预留 → BNB 跳过
  res = await runWalletSweep({ wallet: SWEEP_WALLET, target: SWEEP_TARGET, chain: chain2, tokens: ['USDT'], nativeDustWei: 0n, bufferBps: 130 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.swept.map((s) => s.asset), ['USDT']);
  assert.equal(res.skipped.find((s) => s.asset === 'BNB').reason, 'insufficient-for-gas-reserve');
  assert.equal(chain2.calls.filter((c) => c.kind === 'native').length, 0);
});

// ============================================================================
// 7. Gas 策略与统计
// ============================================================================
test('Gas 策略: 低 gas 常规档 + 上限夹紧 + 仅显式加速时重试加价', () => {
  const fixed = computeLegacyGasPrice({ fixedGwei: 0.05, minGwei: 0.01, maxGwei: 10 });
  assert.equal(fixed, parseUnits('0.05', 'gwei'), '默认固定低档 0.05 gwei');
  assert.equal(computeLegacyGasPrice({ fixedGwei: 0.05, attempt: 2, accelerate: false }), fixed, '默认重试不加价');
  assert.equal(computeLegacyGasPrice({ fixedGwei: 0.05, attempt: 2, accelerate: true }), parseUnits('0.065', 'gwei'), '仅 GAS_ACCELERATE=true 时重试 +30%');
  assert.equal(computeLegacyGasPrice({ fixedGwei: 100, maxGwei: 10 }), parseUnits('10', 'gwei'), '固定价也被上限夹紧');
  assert.equal(computeLegacyGasPrice({ fixedGwei: 0.0001, minGwei: 0.01 }), parseUnits('0.01', 'gwei'), '下限夹紧');
  assert.equal(computeLegacyGasPrice({ baseGasPriceWei: parseUnits('1', 'gwei'), mult: 1.25 }), parseUnits('1.25', 'gwei'));
  assert.equal(computeLegacyGasPrice({ baseGasPriceWei: parseUnits('50', 'gwei'), mult: 1.25, maxGwei: 10 }), parseUnits('10', 'gwei'), '尖峰溢价被上限封顶');
  assert.equal(computeLegacyGasPrice({ baseGasPriceWei: parseUnits('1', 'gwei'), mult: 1.25, attempt: 2, accelerate: true, maxGwei: 10 }), parseUnits('1.625', 'gwei'));
  // EIP-1559
  const f = computeEip1559Fees({ baseFeeWei: parseUnits('1', 'gwei'), priorityFeeWei: parseUnits('0.5', 'gwei'), priorityMaxGwei: 1.5, minGwei: 0.01, maxGwei: 10, mult: 1.25 });
  assert.ok(f.maxFeePerGas <= parseUnits('10', 'gwei') && f.maxPriorityFeePerGas <= parseUnits('1.5', 'gwei'));
  assert.equal(f.maxFeePerGas, (parseUnits('1', 'gwei') * 2n + parseUnits('0.5', 'gwei')) * 125n / 100n);
  const fh = computeEip1559Fees({ baseFeeWei: parseUnits('100', 'gwei'), priorityFeeWei: parseUnits('5', 'gwei'), priorityMaxGwei: 1.5, maxGwei: 10 });
  assert.equal(fh.maxFeePerGas, parseUnits('10', 'gwei'), 'baseFee 尖峰时 maxFee 被上限封顶');
  assert.equal(fh.maxPriorityFeePerGas, parseUnits('1.5', 'gwei'));
  const ff = computeEip1559Fees({ baseFeeWei: parseUnits('1', 'gwei'), fixedGwei: 0.05, maxGwei: 10 });
  assert.equal(ff.maxFeePerGas, parseUnits('0.05', 'gwei'));
  assert.equal(clampGasPrice(parseUnits('20', 'gwei'), { maxGwei: 10 }), parseUnits('10', 'gwei'));
  assert.equal(toWei('0.05'), parseUnits('0.05', 'gwei'));
  assert.equal(fromWei(parseEther('1')), '1.0');
});

test('Gas: gasLimit = estimate×105% 封顶; 异常消耗告警(日阈值/尖峰)', () => {
  assert.equal(computeGasLimit(100000n, { bufferPct: 105, cap: 800000 }), 105000n);
  assert.equal(computeGasLimit(1000000n, { bufferPct: 105, cap: 800000 }), 800000n);
  assert.equal(computeGasLimit(100n, { bufferPct: 105 }), 105n);
  const day = dayKeyCn(Date.UTC(2026, 11, 25, 15, 59, 0));  // UTC 15:59 = 北京 23:59 (12-25)
  const day2 = dayKeyCn(Date.UTC(2026, 11, 25, 16, 1, 0));  // UTC 16:01 = 北京 00:01 (12-26)
  assert.equal(day, '2026-12-25'); assert.equal(day2, '2026-12-26');
  assert.equal(evaluateGasAlert({ spentTodayWei: 100n, dailyLimitWei: 1000n }).alert, false);
  const a1 = evaluateGasAlert({ spentTodayWei: 1000n, dailyLimitWei: 1000n });
  assert.equal(a1.alert, true); assert.deepEqual(a1.reasons, ['daily-limit-exceeded']);
  const a2 = evaluateGasAlert({ txGasWei: 1000n, prevAvgTxWei: 100n, spikeFactor: 5 });
  assert.equal(a2.alert, true); assert.deepEqual(a2.reasons, ['spike']);
  assert.equal(evaluateGasAlert({ txGasWei: 499n, prevAvgTxWei: 100n, spikeFactor: 5 }).alert, false);
  assert.equal(evaluateGasAlert({ spentTodayWei: 0n, dailyLimitWei: 0n }).alert, false, '阈值 0 = 关闭');

  const clk = fakeClock(Date.UTC(2026, 11, 25, 10, 0, 0));
  const led = new GasLedger({ now: clk.now });
  const r1 = led.record({ address: SWEEP_WALLET, gasUsed: 21000n, effectiveGasPrice: GWEI });
  assert.equal(r1.txGasWei, 21000n * GWEI);
  assert.equal(r1.prevAvgTxWei, 0n);
  assert.equal(r1.walletDay.txCount, 1);
  const r2 = led.record({ address: SWEEP_WALLET, gasUsed: 63000n, effectiveGasPrice: GWEI });
  assert.equal(r2.prevAvgTxWei, 21000n * GWEI);
  assert.equal(r2.walletDay.txCount, 2);
  assert.equal(r2.walletDay.gasWei, 84000n * GWEI);
  assert.equal(led.dayTotals().totalWei, 84000n * GWEI);
  assert.equal(led.walletDay(SWEEP_TARGET).txCount, 0);
  const json = JSON.parse(JSON.stringify(led.toJSON()));
  const led2 = new GasLedger({ now: clk.now }).load(json);
  assert.equal(led2.dayTotals().totalWei, 84000n * GWEI);
  assert.equal(led2.walletDay(SWEEP_WALLET).gasUsed, 84000n);
  // 跨日(UTC+8)后计入新的一天
  clk.advance(86400_000);
  led.record({ address: SWEEP_WALLET, gasUsed: 21000n, effectiveGasPrice: GWEI });
  assert.equal(led.dayTotals().totalWei, 21000n * GWEI, '新的一天重新累计');
});

// ============================================================================
// 8. 代理传输层（本地 mock HTTP 代理 / SOCKS5）
// ============================================================================
function startEchoServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, body: Buffer.concat(chunks).toString('utf8'), auth: req.headers.authorization || null })); });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: 'http://127.0.0.1:' + srv.address().port }));
  });
}
function startForwardProxy(mode = 'forward') {
  return new Promise((resolve) => {
    const stats = { requests: 0, forwarded: 0 };
    const srv = http.createServer((req, res) => {
      stats.requests++;
      if (mode === 'nginx403') { res.writeHead(403, { 'Content-Type': 'text/html' }); res.end('<html><body><h1>403 Forbidden</h1><hr>nginx</body></html>'); return; }
      const t = new URL(req.url);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const up = http.request({ host: t.hostname, port: t.port, method: req.method, path: t.pathname + t.search, headers: req.headers }, (ur) => { stats.forwarded++; res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
        up.on('error', () => { res.writeHead(502); res.end('bad gateway'); });
        up.end(Buffer.concat(chunks));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: 'http://127.0.0.1:' + srv.address().port, stats, setMode: (m) => { mode = m; } }));
  });
}
function startSocks5Proxy({ username = null, password = null } = {}) {
  return new Promise((resolve) => {
    const stats = { connects: 0, auth: 0 };
    const srv = net.createServer((sock) => {
      let stage = 'greet';
      let buf = Buffer.alloc(0);
      let upstream = null;
      sock.on('error', () => { });
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 'greet') {
          if (buf.length < 2) return;
          const n = buf[1]; if (buf.length < 2 + n) return;
          const methods = [...buf.subarray(2, 2 + n)]; buf = buf.subarray(2 + n);
          if (username) { if (!methods.includes(2)) { sock.end(Buffer.from([5, 0xff])); return; } sock.write(Buffer.from([5, 2])); stage = 'auth'; }
          else { sock.write(Buffer.from([5, 0])); stage = 'req'; }
          if (buf.length) onData(Buffer.alloc(0));
        } else if (stage === 'auth') {
          if (buf.length < 2) return;
          const ul = buf[1]; if (buf.length < 2 + ul + 1) return;
          const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
          const u = buf.subarray(2, 2 + ul).toString(); const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
          buf = buf.subarray(3 + ul + pl);
          if (u === username && p === password) { stats.auth++; sock.write(Buffer.from([1, 0])); stage = 'req'; } else { sock.write(Buffer.from([1, 1])); sock.end(); return; }
          if (buf.length) onData(Buffer.alloc(0));
        } else if (stage === 'req') {
          if (buf.length < 5) return;
          const atyp = buf[3];
          let host, off;
          if (atyp === 3) { const l = buf[4]; if (buf.length < 5 + l + 2) return; host = buf.subarray(5, 5 + l).toString(); off = 5 + l; }
          else { host = buf.subarray(4, 8).join('.'); off = 8; }
          const port = buf.readUInt16BE(off); buf = buf.subarray(off + 2);
          stage = 'pipe'; sock.removeListener('data', onData);
          stats.connects++;
          upstream = net.connect({ host, port }, () => { sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); sock.pipe(upstream); upstream.pipe(sock); if (buf.length) upstream.write(buf); });
          upstream.on('error', () => sock.destroy());
        }
      };
      sock.on('data', onData);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, stats }));
  });
}

test('代理传输: HTTP 代理正向转发 → 目标收到请求(含 method/body/headers); nginx403 原样返回', async () => {
  const echo = await startEchoServer();
  const proxy = await startForwardProxy();
  try {
    const r = await requestViaProxy({ proxyUrl: proxy.url, url: echo.url + '/api/entry-permit/challenge', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok_abc' }, body: JSON.stringify({ wallet: '0xabc' }) });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.text);
    assert.equal(j.method, 'POST'); assert.equal(j.url, '/api/entry-permit/challenge'); assert.equal(j.body, '{"wallet":"0xabc"}');
    assert.equal(j.auth, 'Bearer tok_abc');
    assert.equal(proxy.stats.forwarded, 1);
    // fetch 兼容包装
    const pf = createProxyFetch({ proxyUrl: proxy.url });
    const resp = await pf(echo.url + '/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(resp.status, 200);
    assert.equal(JSON.parse(await resp.text()).url, '/x');
    // nginx 403
    proxy.setMode('nginx403');
    const r2 = await requestViaProxy({ proxyUrl: proxy.url, url: echo.url + '/api/entry-permit/permit', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r2.status, 403); assert.ok(/nginx/i.test(r2.text));
  } finally {
    await new Promise((r) => proxy.srv.close(r)); await new Promise((r) => echo.srv.close(r));
  }
});

test('代理传输: SOCKS5(无认证 + 用户名密码认证) 握手/隧道正确; 代理不可达报网络错误', async () => {
  const echo = await startEchoServer();
  const s5 = await startSocks5Proxy();
  const s5auth = await startSocks5Proxy({ username: 'u1', password: 'p1' });
  try {
    const r = await requestViaProxy({ proxyUrl: `socks5://127.0.0.1:${s5.port}`, url: echo.url + '/socks', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    assert.equal(r.status, 200); assert.equal(JSON.parse(r.text).body, '{"a":1}');
    assert.equal(s5.stats.connects, 1);
    const r2 = await requestViaProxy({ proxyUrl: `socks5h://u1:p1@127.0.0.1:${s5auth.port}`, url: echo.url + '/socks-auth', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"b":2}' });
    assert.equal(r2.status, 200); assert.equal(JSON.parse(r2.text).url, '/socks-auth');
    assert.equal(s5auth.stats.auth, 1);
    await assert.rejects(() => requestViaProxy({ proxyUrl: `socks5://127.0.0.1:${s5auth.port}`, url: echo.url + '/x', method: 'POST', headers: {}, body: '' }), (e) => /SOCKS5|认证|auth/i.test(e.message));
    // 不可达端口 → 连接错误(带 code), 供上层“默认降级直连并告警 / 严格模式停止”判定
    const dead = await new Promise((resolve) => { const t = net.createServer(); t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => resolve(p)); }); });
    await assert.rejects(() => requestViaProxy({ proxyUrl: `http://127.0.0.1:${dead}`, url: echo.url + '/x', method: 'POST', headers: {}, body: '' }), (e) => !!e.code);
    await assert.rejects(() => socks5Connect({ proxyHost: '127.0.0.1', proxyPort: dead, host: '127.0.0.1', port: 80, timeoutMs: 1000 }), (e) => !!e.code);
    await assert.rejects(() => requestViaProxy({ proxyUrl: 'ftp://x:1', url: echo.url }), (e) => e.code === 'PROXY_URL_INVALID');
  } finally {
    await new Promise((r) => s5.srv.close(r)); await new Promise((r) => s5auth.srv.close(r)); await new Promise((r) => echo.srv.close(r));
  }
});


// ============================================================================
// 9. v1.13.0: 多协议代理参数 / 自动解封 / 绑定持久化 / 本地中继 / 代理体检
// ============================================================================
test('ProxyPool v1.13.0: markBanned 到达封禁冷却后自动解封(不再永久拉黑); 多协议 + timeoutMs/tlsInsecure/sni 参数', () => {
  const clk = fakeClock();
  const pool = new ProxyPool({ capacity: 6, cooldownMs: 1000, banCooldownMs: 5000, now: clk.now });
  const p = pool.add('http://10.2.2.2:8080');
  pool.markBanned(p.id, 'nginx403');
  assert.equal(pool.isUsable(p.id), false);
  clk.advance(4999);
  assert.equal(pool.isUsable(p.id), false, '冷却期内仍停用');
  clk.advance(2);
  assert.equal(pool.isUsable(p.id), true, '到达 banCooldownMs 后自动解封(住宅/轮换代理出口 IP 可能已变)');
  assert.equal(pool.get(p.id).banned, false);
  assert.equal(pool.get(p.id).banReason, null);
  // 多协议 + 默认端口 + 参数(URL 查询串)
  const e = normalizeProxyEntry('socks4a://u:p@1.2.3.4?timeoutMs=5000&tlsInsecure=1&sni=proxy.example.com');
  assert.equal(e.protocol, 'socks4a');
  assert.equal(e.port, 1080);
  assert.equal(e.timeoutMs, 5000);
  assert.equal(e.tlsInsecure, true);
  assert.equal(e.sni, 'proxy.example.com');
  assert.equal(e.hasCredentials, true);
  const e2 = normalizeProxyEntry({ url: 'socks5://u:p@5.6.7.8:1080', timeout: '3000', insecure: true, sni: 'x.example' });
  assert.equal(e2.protocol, 'socks5');
  assert.equal(e2.timeoutMs, 3000);
  assert.equal(e2.tlsInsecure, true);
  assert.equal(e2.sni, 'x.example');
  assert.equal(normalizeProxyEntry('http://9.9.9.9').port, 80);
  assert.equal(normalizeProxyEntry('https://9.9.9.9').port, 443);
  const pe = parseProxyEndpoint('socks5://u:p@5.6.7.8:1080');
  assert.equal(pe.protocol, 'socks5'); assert.equal(pe.username, 'u'); assert.equal(pe.password, 'p');
});

test('Affinity v1.13.0: exportBindings / restoreBindings(重启后保持同一出口, 忽略未知代理) / forceBind', () => {
  const pool = new ProxyPool({ capacity: 6 });
  const p1 = pool.add({ url: 'http://10.3.0.1:1', region: 'sg' });
  const p2 = pool.add({ url: 'http://10.3.0.2:1', region: 'jp' });
  const w1 = '0x' + 'aa'.repeat(20), w2 = '0x' + 'bb'.repeat(20);
  const a1 = new AffinityScheduler({ pool });
  const b1 = a1.bindWallet(w1);
  const b2 = a1.bindWallet(w2);
  assert.notEqual(b1, b2);
  const exported = a1.exportBindings();
  assert.equal(exported[w1], b1);
  assert.ok(!JSON.stringify(exported).includes('10.3.0'), 'exportBindings 只含钱包→代理 id(不含 URL/凭证)');
  const a2 = new AffinityScheduler({ pool });
  const n = a2.restoreBindings(Object.assign({ ['0x' + 'cc'.repeat(20)]: 'px_unknown_proxy' }, exported));
  assert.equal(n, 2, '只恢复池里仍存在的代理');
  assert.equal(a2.proxyOf(w1), b1, '重启后同一钱包仍走同一出口');
  assert.equal(a2.proxyOf(w2), b2);
  assert.equal(a2.proxyOf('0x' + 'cc'.repeat(20)), null);
  assert.equal(a1.forceBind(w1, p2.id), true);
  assert.equal(a1.proxyOf(w1), p2.id);
  assert.equal(a1.forceBind(w1, 'px_nope'), false);
});

// 本地 HTTPS 目标用不了真证书: 用一个“CONNECT 隧道回显/转发”的假 CONNECT 代理 + 直接 TCP 回显端口验证隧道建立
function startConnectProxy({ mode = 'forward' } = {}) {
  return new Promise((resolve) => {
    const stats = { connects: 0, forwarded: 0, auth: [] };
    const sockets = new Set();
    const srv = http.createServer((req, res) => { res.writeHead(405); res.end(); });
    srv.on('connect', (req, clientSocket, head) => {
      stats.connects++;
      sockets.add(clientSocket);
      clientSocket.on('close', () => sockets.delete(clientSocket));
      clientSocket.on('error', () => { });
      if (req.headers['proxy-authorization']) stats.auth.push(req.headers['proxy-authorization']);
      if (mode === 'deny') { clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return; }
      const m = /^([^:]+):(\d+)$/.exec(String(req.url || ''));
      if (!m) { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
      const up = net.connect(Number(m[2]), m[1], () => {
        stats.forwarded++;
        sockets.add(up); up.on('close', () => sockets.delete(up));
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) up.write(head);
        up.pipe(clientSocket); clientSocket.pipe(up);
      });
      up.on('error', () => { try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e) { } });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: 'http://127.0.0.1:' + srv.address().port, stats, close: () => new Promise((r) => { for (const s of sockets) { try { s.destroy(); } catch (e) { } } srv.close(() => r()); }) }));
  });
}
function startSocks4Proxy() {
  return new Promise((resolve) => {
    const stats = { connects: 0, userIds: [] };
    const srv = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('error', () => { });
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (buf.length < 8) return;
        if (buf[0] !== 4 || buf[1] !== 1) { sock.end(Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0])); return; }
        const nul = buf.indexOf(0, 8);
        if (nul < 0) return;
        const port = buf.readUInt16BE(2);
        const host = buf.subarray(4, 8).join('.');
        const userId = buf.subarray(8, nul).toString('utf8');
        stats.userIds.push(userId);
        sock.removeListener('data', onData);
        const up = net.connect(port, host, () => {
          stats.connects++;
          sock.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
          sock.pipe(up); up.pipe(sock);
        });
        up.on('error', () => sock.destroy());
      };
      sock.on('data', onData);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, stats }));
  });
}

test('代理传输 v1.13.0: SOCKS4(userid)/SOCKS4a + 本地中继 startLocalRelay(明文转发 + CONNECT 隧道) + probeProxyTunnel 体检', async () => {
  const echo = await startEchoServer();
  const echoPort = Number(new URL(echo.url).port);
  const s4 = await startSocks4Proxy();
  const fwd = await startForwardProxy();
  const cp = await startConnectProxy();
  const cpDeny = await startConnectProxy({ mode: 'deny' });
  const relay = await startLocalRelay({ proxyUrl: cp.url });
  const relayFwd = await startLocalRelay({ proxyUrl: fwd.url });
  const relayAuth = await startLocalRelay({ proxyUrl: cp.url.replace('http://', 'http://user:pw@') });
  try {
    // SOCKS4 + userid
    const r4 = await requestViaProxy({ proxyUrl: `socks4://alice@127.0.0.1:${s4.port}`, url: echo.url + '/socks4', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"v":4}' });
    assert.equal(r4.status, 200);
    assert.equal(JSON.parse(r4.text).body, '{"v":4}');
    assert.deepEqual(s4.stats.userIds, ['alice']);
    // 本地中继: 明文 HTTP 请求(absolute-form) → 上游转发代理 → echo
    const rr = await requestViaProxy({ proxyUrl: relayFwd.url, url: echo.url + '/via-relay', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"relay":1}' });
    assert.equal(rr.status, 200);
    assert.equal(JSON.parse(rr.text).url, '/via-relay');
    assert.equal(relayFwd.stats.plainRequests, 1);
    // 本地中继: CONNECT 隧道 → 上游 CONNECT 代理 → echo 端口
    const sock = await openTunnelThroughProxy({ proxyUrl: relay.url, host: '127.0.0.1', port: echoPort, timeoutMs: 3000 });
    try { sock.destroy(); } catch (e) { }
    assert.ok(relay.stats.tunnels >= 1);
    assert.ok(cp.stats.forwarded >= 1);
    // 上游需要认证: 本地中继把账号密码放 Proxy-Authorization(不进 Chrome 命令行)
    const probeAuth = await probeProxyTunnel({ proxyUrl: relayAuth.url, host: '127.0.0.1', port: echoPort, timeoutMs: 3000 });
    assert.equal(probeAuth.ok, true);
    assert.ok(cp.stats.auth.some((a) => a.startsWith('Basic ') && Buffer.from(a.split(' ')[1], 'base64').toString() === 'user:pw'));
    // 代理体检: 健康 / 上游拒绝 / 目标不可达
    const okProbe = await probeProxyTunnel({ proxyUrl: cp.url, host: '127.0.0.1', port: echoPort, timeoutMs: 3000 });
    assert.equal(okProbe.ok, true); assert.ok(okProbe.latencyMs >= 0);
    const denyProbe = await probeProxyTunnel({ proxyUrl: cpDeny.url, host: '127.0.0.1', port: echoPort, timeoutMs: 3000 });
    assert.equal(denyProbe.ok, false);
    const dead = await new Promise((resolve) => { const t = net.createServer(); t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => resolve(p)); }); });
    const badProbe = await probeProxyTunnel({ proxyUrl: cp.url, host: '127.0.0.1', port: dead, timeoutMs: 3000 });
    assert.equal(badProbe.ok, false);
  } finally {
    await relay.close(); await relayFwd.close(); await relayAuth.close();
    await cp.close(); await cpDeny.close();
    await new Promise((r) => fwd.srv.close(r));
    await new Promise((r) => s4.srv.close(r));
    await new Promise((r) => echo.srv.close(r));
  }
});

// ============================================================================
// v1.14.0: 每日限制标记 / 储备 / 安全删除 / 隔日转出 / 换 IP / 矿机
// ============================================================================
test('wallet-lifecycle: 官方每日限制标记只标记当天(UTC+8 日界)，次日自动取消', () => {
  const now = Date.UTC(2026, 11, 26, 4, 0, 0);   // 2026-12-26 12:00 UTC+8
  const p = dailyLimitPatch({ scope: 'v9', reason: 'V9 官方每日场次已用完(100/100)', nowMs: now, prevStatus: 'active' });
  assert.equal(p.STATUS, 'daily_limited');
  assert.equal(p.DAILY_LIMITED, true);
  assert.equal(p.DAILY_LIMITED_SCOPE, 'v9');
  assert.equal(p.DAILY_LIMITED_DAY, '2026-12-26');
  assert.equal(p.DAILY_LIMITED_UNTIL, '2026-12-26T16:00:00.000Z');   // 次日 00:00 UTC+8 = 16:00Z
  assert.equal(Date.parse(p.DAILY_LIMITED_UNTIL), cstNextMidnightMs(now));
  const rec = Object.assign({ STATUS: 'active', ADDRESS: '0x' + '1'.repeat(40) }, p);
  assert.equal(isDailyLimitExpired(rec, now), false);
  assert.equal(isDailyLimitExpired(rec, Date.parse(p.DAILY_LIMITED_UNTIL) - 1), false);
  assert.equal(isDailyLimitExpired(rec, Date.parse(p.DAILY_LIMITED_UNTIL)), true);
  assert.equal(clearDailyLimitPatch(rec, now), null, '当天不取消');
  const cleared = clearDailyLimitPatch(rec, Date.parse(p.DAILY_LIMITED_UNTIL));
  assert.equal(cleared.STATUS, 'active');
  assert.equal(cleared.DAILY_LIMITED, false);
  // 追加 scope: v9 + fstar；all 覆盖全部
  const p2 = dailyLimitPatch({ scope: 'fstar', nowMs: now, prevScopes: ['v9'] });
  assert.equal(p2.DAILY_LIMITED_SCOPE, 'v9,fstar');
  assert.deepEqual([...parseDailyScopes(p2)].sort(), ['fstar', 'v9']);
  assert.equal(dailyLimitPatch({ scope: 'all', nowMs: now, prevScopes: ['v9'] }).DAILY_LIMITED_SCOPE, 'all');
  assert.equal(normalizeDailyScope('xyz'), 'all');
  // TTL 覆盖(测试/自定义)
  const ttl = dailyLimitPatch({ scope: 'all', nowMs: now, ttlMs: 5000 });
  assert.equal(ttl.DAILY_LIMITED_UNTIL, new Date(now + 5000).toISOString());
  assert.equal(isDailyLimitExpired(ttl, now + 5001), true);
  // 次日取消时若已归集(swept)保持 swept
  const sweptRec = Object.assign({}, ttl, { STATUS: 'swept', DAILY_LIMITED_PREV_STATUS: 'swept' });
  const cl2 = clearDailyLimitPatch(sweptRec, now + 6000);
  assert.equal(cl2.STATUS, 'swept');
  // 清理字段
  assert.equal(clearDailyLimitFields(Object.assign({}, p)).DAILY_LIMITED_UNTIL, undefined);
  // 错误识别
  assert.equal(isDailyLimitCode('DAILY_ROUND_LIMIT'), true);
  assert.equal(isDailyLimitMessage('execution reverted: daily round limit reached'), true);
  assert.equal(isDailyLimitError({ reason: 'daily round limit' }), true);
  assert.equal(isDailyLimitError({ code: 'DAILY_LIMIT_REACHED' }), true);
  assert.equal(isDailyLimitError({ message: 'insufficient funds' }), false);
  // CST 日界与 HH:MM
  assert.equal(cstDayKey(now), '2026-12-26');
  assert.equal(cstDayNumber(now), Math.floor((Math.floor(now / 1000) + 8 * 3600) / 86400));
  assert.equal(cstHHMM(now), '12:00');
  assert.equal(CST_OFFSET_MS + DAY_MS, 8 * 3600 * 1000 + 86400 * 1000);
});

test('wallet-lifecycle: 安全删除判定(无矿机+无币+不可参加游戏) / 储备 / 隔日转出', () => {
  const now = Date.UTC(2026, 11, 26, 4, 0, 0);
  const addr = '0x' + 'a'.repeat(40);
  const gameRec = { ADDRESS: addr, ROLE: 'game', ORIGIN: 'auto-created', MANAGED: true, STATUS: 'quarantined', QUARANTINED: true };
  const goodBal = { ok: true, balancesOk: true, nativeWei: 500n, tokens: { USDT: 0n, FTS: 0n } };
  const dust = { BNB: 1000n, USDT: 0n, FTS: 0n };
  const noMiner = { ok: true, hasMiner: false, positions: [] };
  assert.equal(canDeleteWallet({ record: gameRec, balances: goodBal, dustWei: dust, miners: noMiner, nowMs: now }).ok, true);
  // 非生成钱包 / 仍可参加游戏
  assert.equal(canDeleteWallet({ record: { ADDRESS: addr, ROLE: 'list' }, balances: goodBal, dustWei: dust, miners: noMiner, nowMs: now }).ok, false);
  assert.equal(canDeleteWallet({ record: Object.assign({}, gameRec, { STATUS: 'active', QUARANTINED: false }), balances: goodBal, dustWei: dust, miners: noMiner, nowMs: now }).ok, false);
  // 有矿机 / 扫描异常 fail-safe
  assert.equal(canDeleteWallet({ record: gameRec, balances: goodBal, dustWei: dust, miners: { ok: true, hasMiner: true, positions: [{}] }, nowMs: now }).ok, false);
  assert.equal(canDeleteWallet({ record: gameRec, balances: goodBal, dustWei: dust, miners: { ok: false, error: 'rpc' }, nowMs: now }).ok, false);
  // 有余额 / 余额读取失败
  assert.equal(canDeleteWallet({ record: gameRec, balances: { ok: true, balancesOk: true, nativeWei: 1001n, tokens: {} }, dustWei: dust, miners: noMiner, nowMs: now }).ok, false);
  assert.equal(canDeleteWallet({ record: gameRec, balances: { ok: true, balancesOk: true, nativeWei: 0n, tokens: { USDT: 1n } }, dustWei: dust, miners: noMiner, nowMs: now }).ok, false);
  assert.equal(canDeleteWallet({ record: gameRec, balances: { ok: false }, dustWei: dust, miners: noMiner, nowMs: now }).ok, false);
  // 矿机保护期
  const future = new Date(now + 86400000).toISOString();
  assert.equal(canDeleteWallet({ record: Object.assign({}, gameRec, { MINER_UNTIL: future }), balances: goodBal, dustWei: dust, miners: noMiner, nowMs: now }).ok, false);
  assert.equal(canDeleteWallet({ record: Object.assign({}, gameRec, { MINER_UNTIL: future }), balances: goodBal, dustWei: dust, miners: noMiner, nowMs: now + 2 * 86400000 }).ok, true);
  // 储备账号
  const r1 = makeReserveRecord({ address: '0x' + 'b'.repeat(40), privateKey: '0x' + '1'.repeat(64), nowMs: now });
  const r2 = makeReserveRecord({ address: '0x' + 'c'.repeat(40), privateKey: '0x' + '2'.repeat(64), nowMs: now });
  assert.equal(r1.ENABLED, false); assert.equal(r1.STATUS, 'reserve'); assert.equal(r1.RESERVE, true);
  assert.equal(isReserveRecord(r1), true); assert.equal(isRosterRecord(r1), false);
  const roster = { ADDRESS: addr, ROLE: 'game', ORIGIN: 'auto-created', MANAGED: true, ENABLED: true, STATUS: 'active' };
  assert.equal(isRosterRecord(roster), true); assert.equal(isRosterRecord(Object.assign({}, roster, { STATUS: 'swept' })), true);
  assert.equal(isRosterRecord(Object.assign({}, roster, { STATUS: 'quarantined' })), false);
  assert.equal(isRosterRecord(Object.assign({}, roster, { STATUS: 'daily_limited', DAILY_LIMITED: true })), true);
  assert.equal(rosterCount([roster, r1, r2]), 1);
  assert.equal(reserveCount([roster, r1, r2]), 2);
  assert.equal(planReserveTopUp([roster, r1], 3), 2);
  assert.equal(planReserveTopUp([r1, r2], 2), 0);
  // 隔日未转出检测
  const yesterday = new Date(now - 86400000).toISOString();
  const todayIso = new Date(now).toISOString();
  const wMissed = { ADDRESS: '0x' + 'd'.repeat(40), ROLE: 'game', ORIGIN: 'auto-created', MANAGED: true, ENABLED: true, STATUS: 'active', LAST_FUNDED_AT: yesterday };
  const wDone = Object.assign({}, wMissed, { ADDRESS: '0x' + 'e'.repeat(40), SWEPT_AT: todayIso, LAST_SWEEP_AT: todayIso });
  const wToday = Object.assign({}, wMissed, { ADDRESS: '0x' + 'f'.repeat(40), LAST_FUNDED_AT: todayIso });
  const wReserve = Object.assign({}, wMissed, r1, { LAST_FUNDED_AT: yesterday });
  const wPending = Object.assign({}, wMissed, { ADDRESS: '0x' + '9'.repeat(40), PENDING_SWEEP: true });
  const wQuar = Object.assign({}, wMissed, { ADDRESS: '0x' + '8'.repeat(40), STATUS: 'quarantined' });
  const missed = findMissedSweeps([wMissed, wDone, wToday, wReserve, wPending, wQuar, { ADDRESS: addr, ROLE: 'list' }], now);
  assert.deepEqual(missed, [wMissed.ADDRESS]);
  assert.equal(isPendingSweepRecord(pendingSweepPatch(now, 'err')), true);
  assert.equal(blocksFunding({ PENDING_SWEEP: true }), 'pending-sweep');
  assert.equal(blocksFunding({}, { transferBusy: true }), 'transfer-busy');
  assert.equal(blocksFunding({}), null);
  const sp = sweepSuccessPatch({ nowMs: now, trigger: 'idle', target: addr, status: 'swept' });
  assert.equal(sp.STATUS, 'swept'); assert.equal(sp.SWEEP_DAY, '2026-12-26'); assert.equal(sp.PENDING_SWEEP, false);
  const fp = fundSuccessPatch({ nowMs: now, funder: addr });
  assert.equal(fp.STATUS, 'active'); assert.equal(fp.FUND_DAY, '2026-12-26'); assert.equal(fp.PENDING_SWEEP, false);
  assert.ok(parseTimeMs(yesterday) > 0 && parseTimeMs('bad') === 0);
});

test('ip-rotation: 换 IP 策略(同代理→切换→VPN→放弃) / 出口 IP 解析 / 追踪器', () => {
  assert.deepEqual(IP_ROTATE_MODES, ['auto', 'same', 'switch', 'vpn']);
  assert.equal(normalizeRotateMode('SUCH'), 'auto');
  const proxyRot = { id: 'p1', rotateUrl: 'https://api.example/rotate' };
  const proxyPlain = { id: 'p2' };
  assert.equal(planIpRotation({ proxy: proxyRot, mode: 'auto' }).action, 'same-proxy');
  assert.equal(planIpRotation({ proxy: proxyPlain, mode: 'auto', hasOtherProxy: true }).action, 'switch-proxy');
  assert.equal(planIpRotation({ proxy: proxyPlain, mode: 'auto', hasVpnCommand: true }).action, 'vpn');
  assert.equal(planIpRotation({ proxy: proxyPlain, mode: 'auto' }).action, 'give-up');
  // 同代理换 IP 最小间隔内 → 回退切换代理
  assert.equal(planIpRotation({ proxy: proxyRot, mode: 'same', now: 10000, lastSameRotateAt: 9000, minIntervalMs: 5000, hasOtherProxy: true }).action, 'switch-proxy');
  assert.equal(planIpRotation({ proxy: proxyRot, mode: 'same', now: 10000, lastSameRotateAt: 9000, minIntervalMs: 5000 }).action, 'give-up');
  // switch 模式但无其它代理 → 仍可同代理换/VPN
  assert.equal(planIpRotation({ proxy: proxyRot, mode: 'switch', hasOtherProxy: false }).action, 'same-proxy');
  assert.equal(planIpRotation({ proxy: proxyPlain, mode: 'switch', hasVpnCommand: true }).action, 'vpn');
  // 超过最大尝试次数
  assert.equal(planIpRotation({ proxy: proxyRot, mode: 'auto', attempt: 3, maxAttempts: 2 }).action, 'give-up');
  // 出口 IP 解析
  assert.equal(parseExitIpResponse('{"ip":"1.2.3.4"}'), '1.2.3.4');
  assert.equal(parseExitIpResponse('{"origin":"5.6.7.8, 9.9.9.9"}'), '5.6.7.8');
  assert.equal(parseExitIpResponse('8.8.8.8\n'), '8.8.8.8');
  assert.equal(parseExitIpResponse('not an ip'), null);
  assert.equal(isExitIpChanged('1.2.3.4', '1.2.3.5'), true);
  assert.equal(isExitIpChanged('1.2.3.4', '1.2.3.4'), false);
  assert.equal(isExitIpChanged('', '1.2.3.4'), true);
  assert.equal(isExitIpChanged('1.2.3.4', ''), false);
  // 追踪器
  const clk = fakeClock(100000);
  const tr = new IpRotationTracker({ minIntervalMs: 30000, maxAttempts: 2, now: clk.now });
  assert.equal(tr.canAttempt('k'), true);
  tr.begin('k', { action: 'same-proxy', reason: 'test', prevIp: '1.1.1.1' });
  assert.equal(tr.lastSameRotateAt('k'), 100000);
  assert.equal(tr.canAttempt('k'), false);
  tr.finish('k', { ok: false, detail: 'exit-ip-unchanged' });
  assert.equal(tr.stats.failures, 1);
  assert.equal(tr.snapshot('k').attempts, 1);
  clk.advance(30001);
  assert.equal(tr.canAttempt('k'), true);
  tr.begin('k', { action: 'same-proxy', reason: 'retry', prevIp: '1.1.1.1' });
  tr.finish('k', { ok: true, newIp: '1.1.1.2' });
  assert.equal(tr.stats.successes, 1);
  assert.equal(tr.snapshot('k').attempts, 0);
  assert.equal(tr.snapshot('k').lastNewIp, '1.1.1.2');
  assert.equal(tr.snapshot('k').history.length, 2);
  assert.equal(tr.stats.byAction['same-proxy'], 2);
  tr.reset('k');
  assert.equal(tr.lastSameRotateAt('k'), 0);
});

test('miners: V9/FStar 矿机仓位归一化、释放期保护、撤仓最小输出与计划', () => {
  assert.equal(MINER_RELEASE_DAYS, 100);
  const daySec = Math.floor(Date.now() / 1000);
  const today = Math.floor((daySec + 8 * 3600) / 86400);
  // 归一化(named + index)
  const v9 = normalizeV9Position('7', { account: '0xAbC', lpAmount: 10n, initialUsdtLeg: 1n, initialFtsLeg: 2n, quotaUsd: 100n, releasedUsd: 5n, startDay: today, claimedDays: 1, machineDone: false, lockActive: true, source: 1, offeredTo: '0x0', transferCount: 0 });
  assert.equal(v9.channel, 'v9-position'); assert.equal(v9.id, '7'); assert.equal(v9.account, '0xabc'); assert.equal(v9.lockActive, true); assert.equal(v9.machineDone, false);
  const v9arr = normalizeV9Position('8', ['0xDef', 3n, 0n, 0n, 50n, 0n, today, 0, false, true, 0, '0x0', 0]);
  assert.equal(v9arr.account, '0xdef'); assert.equal(v9arr.lpAmount, 3n); assert.equal(v9arr.lockActive, true);
  const fs = normalizeFstarPosition('9', { owner: '0xAa', room: 1, lpAmount: 5n, initialFtsLeg: 1n, initialFstarLeg: 2n, totalQuotaUsd: 100n, releasedUsd: 0n, totalClaimedFstar: 0n, startDay: today, claimedDays: 0, machineDone: false, lockActive: true });
  assert.equal(fs.channel, 'fstar-position'); assert.equal(fs.id, '9'); assert.equal(fs.room, 1); assert.equal(fs.lockActive, true);
  const gl = normalizeLegacyLock([2n, 3n, 4n, true]);
  assert.equal(gl.lpAmount, 2n); assert.equal(gl.active, true);
  const lm = normalizeLegacyMachine({ quotaUsd: 100n, releasedUsd: 1n, startDay: today, claimedDays: 0, active: true }, { channel: 'v9-legacy-machine' });
  assert.equal(lm.active, true); assert.equal(lm.channel, 'v9-legacy-machine');
  // 释放期保护
  assert.equal(releaseEndMs(today, 100), (today + 100) * 86400 * 1000 - 8 * 3600 * 1000);
  const st = positionStatus(v9, { releaseDays: 100 });
  assert.equal(st.hasMiner, true); assert.equal(st.withdrawable, true);
  assert.equal(st.releaseEndAt, releaseEndMs(today, 100));
  assert.equal(positionStatus({ channel: 'v9-position', startDay: today, machineDone: true, lockActive: false }).hasMiner, false);
  assert.equal(positionStatus({ channel: 'v9-position', startDay: today, machineDone: false, lockActive: false }).hasMiner, true);
  assert.equal(positionStatus({ channel: 'v9-gamelock', active: true }).hasMiner, true);
  assert.equal(positionStatus({ channel: 'v9-gamelock', active: false }).hasMiner, false);
  // 汇总扫描
  const empty = summarizeMinerScan({ address: '0x1', nowMs: Date.now() });
  assert.equal(empty.hasMiner, false); assert.equal(empty.ok, true); assert.equal(empty.protectedUntil, null);
  assert.equal(hasActiveMiner(empty), false); assert.equal(minerProtectionUntil(empty), 0);
  const withV9 = summarizeMinerScan({ address: '0x1', v9Positions: [v9], nowMs: Date.now() });
  assert.equal(withV9.hasMiner, true); assert.equal(withV9.channels.v9, true); assert.equal(withV9.channels.fstar, false);
  assert.equal(Math.round(minerProtectionUntil(withV9) / 1000), Math.round(releaseEndMs(today, 100) / 1000));
  const withFs = summarizeMinerScan({ address: '0x1', fstarPositions: [fs], nowMs: Date.now() });
  assert.equal(withFs.hasMiner, true); assert.equal(withFs.channels.fstar, true); assert.equal(withFs.channels.v9, false);
  const withLock = summarizeMinerScan({ address: '0x1', gameLocks: [Object.assign({ contractAddr: '0xL' }, gl)], nowMs: Date.now() });
  assert.equal(withLock.hasMiner, true);
  const withLegacy = summarizeMinerScan({ address: '0x1', machines: [lm], nowMs: Date.now() });
  assert.equal(withLegacy.hasMiner, true); assert.equal(withLegacy.channels.v9, true);
  const badScan = summarizeMinerScan({ address: '0x1', errors: ['rpc fail'], nowMs: Date.now() });
  assert.equal(badScan.ok, false); assert.equal(badScan.hasMiner, false); assert.match(badScan.error, /rpc fail/);
  // 撤仓最小输出
  const big = parseUnits('100', 18);
  const m = buildV9WithdrawMins({ lpAmount: big, totalSupply: parseUnits('1000', 18), reserveUsdt: parseUnits('1000', 18), reserveFts: parseUnits('2000', 18), slippageBps: 200 });
  assert.equal(m.minUsdt, parseUnits('98', 18));
  assert.equal(m.minFts, parseUnits('196', 18));
  assert.deepEqual(buildV9WithdrawMins({ lpAmount: 0n, totalSupply: 1n, reserveUsdt: 1n, reserveFts: 1n }), { minUsdt: 1n, minFts: 1n });
  assert.deepEqual(buildFstarWithdrawMins({ lpAmount: 0n, totalSupply: 1n, reserveFts: 1n, reserveFstar: 1n }), { minFtsOut: 1n, minFstarOut: 1n });
  const mf = buildFstarWithdrawMins({ lpAmount: big, totalSupply: parseUnits('1000', 18), reserveFts: parseUnits('500', 18), reserveFstar: parseUnits('50000', 18), slippageBps: 200 });
  assert.equal(mf.minFtsOut, parseUnits('49', 18));
  assert.equal(mf.minFstarOut, parseUnits('4900', 18));
  // 撤仓计划 (仅可撤仓位)
  const plan = planMinerWithdraw(withV9);
  assert.equal(plan.length, 1); assert.equal(plan[0].channel, 'v9-position'); assert.equal(plan[0].method, 'withdrawPosition'); assert.equal(plan[0].needMins, 'v9');
  const planFs = planMinerWithdraw(withFs);
  assert.equal(planFs.length, 1); assert.equal(planFs[0].needMins, 'fstar');
  const planLock = planMinerWithdraw(withLock);
  assert.equal(planLock.length, 1); assert.equal(planLock[0].method, 'withdrawGameLP'); assert.equal(planLock[0].contractAddr, '0xL');
  const donePos = positionStatus({ channel: 'v9-position', id: '2', startDay: today, machineDone: true, lockActive: false });
  assert.equal(planMinerWithdraw({ positions: [donePos] }).length, 0);
});

test('ProxyPool/Affinity v1.14.0: 体检延迟入库 / 速度优先排序 / 同代理换 IP 解除封禁 / 同区 RPC', () => {
  const clk = fakeClock();
  const pool = new ProxyPool({ capacity: 5, windowMs: 60000, now: clk.now });
  const e = normalizeProxyEntry({ url: 'http://1.1.1.1:8080', type: 'residential', region: 'SG', rotateUrl: 'https://api.provider/rotate?token=x', rotateDelayMs: 2500 });
  assert.equal(e.rotateUrl, 'https://api.provider/rotate?token=x');
  assert.equal(e.rotateDelayMs, 2500);
  const fast = pool.add({ url: 'http://1.1.1.1:8080', type: 'residential', region: 'sg', rotateUrl: 'https://api.provider/rotate?token=x', rotateDelayMs: 2500 });
  const mid = pool.add({ url: 'http://2.2.2.2:8080', region: 'jp' });
  const slow = pool.add({ url: 'http://3.3.3.3:8080', region: 'us' });
  pool.setLatency(fast.id, 50); pool.setLatency(mid.id, 100); pool.setLatency(slow.id, 500);
  assert.equal(pool.get(fast.id).latencyMs, 50);
  pool.setExitIp(fast.id, '10.0.0.1');
  pool.setExitIp(fast.id, '10.0.0.2');
  assert.equal(pool.get(fast.id).exitIp, '10.0.0.2'); assert.equal(pool.get(fast.id).lastExitIp, '10.0.0.1');
  // 速度优先: 两个钱包都优先绑低延迟代理(即使第二个钱包时 fast 剩余容量更少)
  const sched = new AffinityScheduler({ pool, rpcNodes: [{ url: 'https://rpc.sg', region: 'sg', latencyMs: 300 }, { url: 'https://rpc.jp', region: 'jp', latencyMs: 10 }, 'https://rpc.global' ] });
  assert.equal(sched.bindWallet('0xW1'), fast.id);
  assert.equal(sched.bindWallet('0xW2'), fast.id);
  // 旧排序(非 speedFirst): 剩余容量优先 → 第二个钱包分流到 mid
  const legacy = new AffinityScheduler({ pool, speedFirst: false });
  assert.equal(legacy.bindWallet('0xL1'), fast.id);
  assert.equal(legacy.bindWallet('0xL2'), mid.id);
  // 同区 RPC 优先(sg 匹配即使延迟更高, 也不会错配到 jp)
  assert.equal(sched.rpcFor(fast.id).url, 'https://rpc.sg');
  // markBanned → 不可用；markRotated 清 ban/冷却/窗口并记录新出口 IP
  pool.tryAcquirePermit(fast.id);
  pool.markBanned(fast.id, 'ip-ban');
  assert.equal(pool.isUsable(fast.id), false);
  assert.equal(pool.snapshot().proxies.find(x => x.id === fast.id).banned, true);
  const rot = pool.markRotated(fast.id, { exitIp: '10.0.0.9', now: clk.now() });
  assert.equal(rot.banned, false); assert.equal(rot.cooldownUntil, 0); assert.equal(rot.failures, 0);
  assert.equal(rot.exitIp, '10.0.0.9'); assert.equal(rot.lastExitIp, '10.0.0.2');
  assert.equal(rot.rotations, 1); assert.equal(rot.windowPermits.length, 0);
  assert.equal(pool.isUsable(fast.id), true);
  const snap = pool.snapshot().proxies.find(x => x.id === fast.id);
  assert.equal(snap.hasRotateUrl, Boolean(pool.get(fast.id).rotateUrl));
  assert.equal(planIpRotation({ proxy: pool.get(fast.id), mode: 'auto' }).action, 'same-proxy');
});

test('v9 引擎包导出 ops 模块（core.js 经 globalThis.__FTSV9.ops 使用）', () => {
  assert.equal(typeof V9.ops.ProxyPool, 'function');
  assert.equal(typeof V9.ops.evaluateCapacity, 'function');
  assert.equal(typeof V9.ops.BanAttributor, 'function');
  assert.equal(typeof V9.ops.runWalletSweep, 'function');
  assert.equal(typeof V9.ops.GasLedger, 'function');
  assert.equal(typeof V9.ops.classifyRpcOutcome, 'function');
  assert.equal(typeof V9._test.createProxiedTransport, 'function');
  assert.equal(typeof V9.ops.startLocalRelay, 'function');
  assert.equal(typeof V9.ops.probeProxyTunnel, 'function');
  assert.equal(typeof V9.ops.socks4Connect, 'function');
  // v1.14.0
  assert.equal(typeof V9.ops.canDeleteWallet, 'function');
  assert.equal(typeof V9.ops.dailyLimitPatch, 'function');
  assert.equal(typeof V9.ops.planIpRotation, 'function');
  assert.equal(typeof V9.ops.IpRotationTracker, 'function');
  assert.equal(typeof V9.ops.summarizeMinerScan, 'function');
  assert.equal(typeof V9.ops.planMinerWithdraw, 'function');
  assert.equal(typeof V9.ops.findMissedSweeps, 'function');
  assert.equal(typeof V9.ops.makeReserveRecord, 'function');
});
