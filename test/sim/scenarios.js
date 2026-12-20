'use strict';
/**
 * FTS-Queue-Bot 模拟链端到端场景测试
 *
 * 用 test/sim/mock-chain.js 起的本地仿真 BSC 节点跑真实引擎(src/core.js)，
 * 覆盖正常/边界/极限情况与全部运行模式:
 *
 *   S1  正常链路: 推荐人识别 -> 授权(无限 MaxUint256) -> V9 许可入场 -> 领返利
 *   S2  中奖领取 claimWin(带路由报价 minFtsOut) + 额度入账
 *   S3  超时轮次(state=3) 回落 claimRefundOnly
 *   S4  瞬态 revert("please wait")不标记已领, 条件恢复后补领
 *   S5  终态 revert("already claimed")永久标记, 不再重发
 *   S6  USDT 不足跳过; 开启灵活决策后自动凑单并入场
 *   S7  v1.11.0 授权策略: 默认无限授权; 代币拒绝无限 -> 回落官网页面金额; 旧版 rounds 模式收敛上限
 *   S8  v1.11.0 每日场次新语义: 开启 1 场拦截 / 开启 0 场=不允许入场(零交易) / 关闭=不限 / 账号级 0 场 / FStar 0 场
 *   S9  半残节点: 启动探测筛除 + 运行期 eth_call 故障冷却切换(v1.8.5 回归)
 *   S10 429 限流: 冷却限流节点并切换, 业务不中断
 *   S11 矿机产出领取: pending>0 立即 claim; 无矿机 revert 按 0 静默
 *   S12 组矿机(老系统固定100U): 授权 -> formLP -> 扣额度
 *   S13 FTS 买卖: 低价吃单/不吃自有单/每日累计落盘/卖单三道闸门
 *   S14 多账号多节点: 6 账号 3 节点分摊, 每节点并发不超闸门
 *   S15 dry-run: 全流程演练零上链
 *   S16 selftest: 健康世界 exit 0; 缺 BNB 世界 exit 1
 *   S17 极限: 满员不入场 / 无轮次房间零 roundInfo(0) 调用 / 50 块风暴不崩
 *   S18 nonce 断档自愈: 丢包后填坑交易恢复
 *   S19 WS 断线重连 + 轮询兜底
 *   S20 全节点黑洞: pickBest 失败 exit 22
 *   S21 钱包自动加密(v1.11.0 免密码 secret.key)后正常运行; 旧版 v1 密码加密 + 环境变量一次迁移
 *   S22 终态短路: 已领轮次不再重复 claimRefundOnly
 *   --- v1.10.0 V9 / FStar 许可链 ---
 *   S23 V9 许可链端到端: challenge→签名→session→permit→enterQueueWithPermit(4参数)
 *       + 最小请求头(无 Origin/Referer/UA 伪造) + 一次性许可 + 成功后不重复申请许可
 *   S24 V9 链上业务终态(已入场): 不再每个区块重复申请许可
 *   S25 V9 官方每日场次上限(UTC+8 日界): 当日满额零许可请求; 跨日(todayRoundsDay=昨天)不误判
 *   S26 V9 风控熔断 fail-closed: circuitTripped=true / 读取失败均不入场, 恢复后自动入场
 *   S27 FStar 子币端到端: FTS 无限授权(MaxUint256) + FStar 许可 API + 3 参数无 referrer 入场
 *   S28 双星互不阻塞: V9 成功+FStar 门票不足跳过; V9 许可 API 不可用时 FStar 仍入场
 *   S29 v1.11.0 验证码自动识别: 自动调用 solver.cjs 通过验证码并签发许可(答案不落日志/临时图清理)
 *   S30 v1.11.0 验证码自动识别连续错误达上限: 有界重试后暂停该账号, 暂停期内不再请求许可 API
 *   --- v1.11.0 新功能 ---
 *   S31 V9 claimWin minFtsOut = max(协议下限 winClaimFloorFts, 路由报价×(1-滑点))
 *   S32 FStar 子币自动领取: state2 未中奖返利+空投 / state2 中奖 claimWin(minOut) / state3 超时退款 / 未参与不领 / 不重复
 *   S33 灵活资金决策 FTS 凑单: 子币门票不足时从富余账号转 FTS, 再授权并入场
 *   S34 V9 + FStar 同时开场并行处理(两路许可请求同时在飞)
 *   S35 并发登录竞态(BAD_LOGIN_SIGNATURE 换新挑战重试) + 会话过期(SESSION_EXPIRED 重新认证)自愈
 *   S36 推荐人识别优先级: V9 referrerOfV2 → FStar referralAdapter → 官网绑定 API
 *   S37 账户管理 wadmin: 增/删/清空/列表/账号级每日场次(0 场)/自动加密存储/Token 加密/旧版 v1 兼容
 *
 * 用法: node test/sim/scenarios.js [--only S9] [--list] [--v9]
 * 说明: 全程本地回环(链节点 + 许可 API + 官网绑定 API 都是本进程起的 mock), 不访问外网, 不花真钱。
 *       --v9 只跑 V9/FStar 许可链场景(S23~S30), 适合 CI 的快速门禁。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const ethers = require('ethers');
const { World, MockNode, MockPermitApi, MockSite, ADDR, lc, injectCode, IF, dayKeyCn } = require('./mock-chain');

const REPO = path.resolve(__dirname, '..', '..');
const SRC_CORE = path.join(REPO, 'src', 'core.js');
const DIST_SH = path.join(REPO, 'dist', 'autofts.sh');

let PASS = 0, FAIL = 0;
const failures = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

function ok(name) { PASS++; console.log('    ✅ ' + name); }
function bad(name, detail) { FAIL++; failures.push(name + (detail ? ': ' + detail : '')); console.log('    ❌ ' + name + (detail ? ' -> ' + detail : '')); }
function check(name, cond, detail) { if (cond) ok(name); else bad(name, detail); }

// ---------------- 仿真环境 ----------------
const BASE_CONFIG = {
  ROOMS: [0], SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60, SNIPE_DELAY_MS: 0,
  GAS_GWEI: 0.05, CLAIM_INTERVAL_MS: 5000, MIN_BNB_GAS: 0.005,
  APPROVE_ROUNDS: 1, RPC_MAX_CONCURRENT: 12, RPC_MIN_SPACING_MS: 20, ACCOUNT_STAGGER_MS: 50,
  NODE_POOL_ENABLED: true, CLAIM_WIN: true, MINER_ENABLED: false, MINING_CLAIM: true,
  FLEX_DECISION: false, WEB_AUTO_SYNC: false, WEB_SYNC_ALLOW_FUNDS_KEYS: false,
  TRADE_BUY_ENABLED: false, TRADE_SELL_ENABLED: false, AUTO_UPDATE: false,
  GAME_URL: 'http://127.0.0.1:1/dapp/game', MARKET_URL: 'http://127.0.0.1:1/dapp/market',
  // v1.10.0: 仿真一律走 Node 最小请求头传输，不启动受管浏览器/扩展；FStar 默认关，FStar 场景单独打开
  // v1.11.0: 验证码默认关闭自动识别(仿真不联网安装 ddddocr/tesseract)；验证码场景用预放置的 solver.cjs 单独打开
  //          SITE_DISCOVERY 默认关(仿真 GAME_URL 是拒绝连接的本地端口)；站点探测场景单独打开
  BROWSER_AUTO: false, EXTENSION_MODE: 'off', CAPTCHA_AUTO_SOLVE: false, FSTAR_ENABLED: false,
  SITE_DISCOVERY: false,
  FSTAR_ROOMS: [0, 1, 2]
};
const BASE_ENV = {
  FTS_POLL_MS: '300', FTS_TX_WAIT_MS: '5000', FTS_DRAIN_MS: '1500',
  FTS_RPC_TIMEOUT_MS: '4000', FTS_PROBE_TIMEOUT_MS: '2000', FTS_GAP_CHECK_MS: '2000',
  FTS_GAP_STUCK_MS: '15000',
  FTS_APP_VERSION: '1.11.0-sim', FTS_LAUNCHER: 'bash', FTS_TRADE_CHECK_MS: '2000',
  FTS_WS_STALE_MS: '6000', FTS_CLAIM_MS: '5000',
  FTS_BROWSER_AUTO: 'false'
};
const MAX_UINT256 = (1n << 256n) - 1n;
// 未启动 MockPermitApi 的场景把许可 API 指到拒绝连接的本地端口，确保仿真绝不误打真实生产接口
const DEAD_PERMIT_BASE = { FTS_PERMIT_API_BASE: 'http://127.0.0.1:1/api/entry-permit', FTS_FSTAR_API_BASE: 'http://127.0.0.1:1/api/fstar-permit' };

class Sim {
  constructor(name) {
    this.name = name;
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-sim-'));
    this.world = new World();
    this.nodes = [];
    this.permitApi = null;
    this.wallets = [];
    this.child = null;
    this.lines = [];
    this.exited = null;
  }
  async addNode(opts = {}) {
    const n = await new MockNode(this.world, opts).listen();
    this.nodes.push(n);
    return n;
  }
  // 模拟官方许可 API（/api/entry-permit 与 /api/fstar-permit），opts 可带 captcha / raceSessions / expireSessionOnPermit / permitDelayMs
  async addPermitApi(opts = {}) {
    const api = new MockPermitApi(this.world, opts);
    await api.listen();
    this.permitApi = api;
    return api;
  }
  async addSite(opts = {}) {
    const site = new MockSite(opts);
    await site.listen();
    this.site = site;
    return site;
  }
  // 直接调用 core.js 的 wadmin 子命令(测试账户管理/加密存储)
  wadmin(args, input = '', env = {}) {
    const r = cp.spawnSync(process.execPath, [path.join(this.dir, 'core.js'), 'wadmin', ...args], {
      cwd: this.dir, encoding: 'utf8', input,
      env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, env), timeout: 30000
    });
    return { code: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), out: String(r.stdout || '') + String(r.stderr || '') };
  }
  addWallets(n, { bnb = 1, usdt = 1000, fts = 0 } = {}) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const w = ethers.Wallet.createRandom();
      this.world.fund(w.address, { bnb, usdt, fts });
      this.wallets.push({ ADDRESS: w.address, PRIVATE_KEY: w.privateKey, REFERRER: ADDR.ZERO, w });
      out.push(w);
    }
    return out;
  }
  writeFiles(config = {}, { rawWallets } = {}) {
    fs.writeFileSync(path.join(this.dir, 'core.js'), fs.readFileSync(SRC_CORE, 'utf8'));
    // core.js 同目录 require('./v9.js')（V9/FStar 许可/浏览器引擎，构建产物，入库）
    const v9Src = path.join(REPO, 'src', 'v9.js');
    if (fs.existsSync(v9Src)) fs.writeFileSync(path.join(this.dir, 'v9.js'), fs.readFileSync(v9Src, 'utf8'));
    // 引擎在仿真目录里 require('ethers') —— 链接仓库已装好的依赖，避免每个场景重新 npm install
    // (Windows 无管理员权限时目录 symlink 会 EPERM，junction 不需要特权)
    const nm = path.join(this.dir, 'node_modules');
    if (!fs.existsSync(nm)) {
      const target = path.join(REPO, 'node_modules');
      try { fs.symlinkSync(target, nm, 'junction'); }
      catch (e) { try { fs.symlinkSync(target, nm, 'dir'); } catch (e2) { } }
    }
    fs.writeFileSync(path.join(this.dir, 'config.json'), JSON.stringify(Object.assign({}, BASE_CONFIG, config), null, 2));
    fs.writeFileSync(path.join(this.dir, 'wallets.json'),
      JSON.stringify(rawWallets || { wallets: this.wallets.map(({ ADDRESS, PRIVATE_KEY, REFERRER }) => ({ ADDRESS, PRIVATE_KEY, REFERRER })) }, null, 2));
  }
  start(mode = 'run', env = {}) {
    const poolEnv = {
      FTS_HTTP_POOL: this.nodes.map(n => n.url).join(','),
      FTS_WSS_POOL: this.nodes.filter(n => n.wsUrl).map(n => n.wsUrl).join(',') || 'ws://127.0.0.1:1'
    };
    const permitEnv = this.permitApi
      ? { FTS_PERMIT_API_BASE: this.permitApi.base('v9'), FTS_FSTAR_API_BASE: this.permitApi.base('fstar') }
      : {};
    this.child = cp.spawn(process.execPath, [path.join(this.dir, 'core.js'), mode], {
      cwd: this.dir,
      env: Object.assign({}, process.env, BASE_ENV, poolEnv, DEAD_PERMIT_BASE, permitEnv, env),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const push = d => { const s = String(d); this.lines.push(...s.split('\n')); process.env.SIM_VERBOSE && process.stdout.write('  | ' + s.split('\n').join('\n  | ')); };
    this.child.stdout.on('data', push);
    this.child.stderr.on('data', push);
    this.child.on('exit', (code, sig) => { this.exited = { code, sig }; });
    return this;
  }
  text() { return this.lines.join('\n'); }
  async waitLog(re, timeout = 15000, what = String(re)) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (re.test(this.text())) return true;
      if (this.exited) return re.test(this.text());
      await sleep(150);
    }
    bad(`等待日志超时: ${what}`, `(场景 ${this.name})`);
    return false;
  }
  async waitSend(pred, timeout = 15000, what = 'tx') {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const hit = this.world.stats.sends.find(pred);
      if (hit) return hit;
      await sleep(120);
    }
    bad(`等待交易超时: ${what}`, `(场景 ${this.name}, 已收 ${this.world.stats.sends.length} 笔)`);
    return null;
  }
  async waitExit(timeout = 10000) {
    const t0 = Date.now();
    while (!this.exited && Date.now() - t0 < timeout) await sleep(100);
    return this.exited;
  }
  sends(fn) { return this.world.stats.sends.filter(s => s.fn === fn); }
  v9Sends() { return this.world.stats.sends.filter(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE)); }
  fstarSends() { return this.world.stats.sends.filter(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.FSTAR_QUEUE)); }
  waitV9Send(timeout = 15000, what = 'V9 enterQueueWithPermit') { return this.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), timeout, what); }
  waitFStarSend(timeout = 15000, what = 'FStar enterQueueWithPermit') { return this.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.FSTAR_QUEUE), timeout, what); }
  async killChild() {
    if (this.child && !this.exited) {
      this.child.kill('SIGTERM');
      await this.waitExit(4000);
      if (!this.exited && this.child) { try { this.child.kill('SIGKILL'); } catch (e) { } await this.waitExit(2000); }
    }
    this.child = null; this.exited = null; this.lines = [];
  }
  async stop() {
    if (this.child && !this.exited) {
      this.child.kill('SIGTERM');
      await this.waitExit(4000);
      if (!this.exited && this.child) this.child.kill('SIGKILL');
    }
    if (this.permitApi) { try { await this.permitApi.close(); } catch (e) { } }
    if (this.site) { try { await this.site.close(); } catch (e) { } }
    for (const n of this.nodes) await n.close();
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch (e) { }
  }
}

// 常用世界布置
function openRoom0(world, { count = 35, round = null } = {}) {
  const r = round !== null ? (world.currentRound[0] = round, round) : world.openRound(0, { count });
  if (round !== null) world.rounds.set('0:' + round, { count: BigInt(count), state: 0, startTime: BigInt(Math.floor(Date.now() / 1000) - 10), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
  return r;
}
function settledRound(world, room, r, { count = 5, state = 2, winners = [] } = {}) {
  world.currentRound[room] = Math.max(world.currentRound[room], r);
  world.rounds.set(room + ':' + r, {
    count: BigInt(count), state, startTime: BigInt(Math.floor(Date.now() / 1000) - 3600),
    deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: winners.map(lc)
  });
}
// 旧版 v1 钱包加密(用户密码 scrypt + AES-256-GCM) — 用于验证"旧文件自动迁移"兼容路径
function encryptLegacyV1(plainObj, password) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plainObj), 'utf8')), cipher.final()]);
  return { v: 1, encrypted: true, salt: salt.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: enc.toString('hex') };
}

// ---------------- 场景 ----------------
const scenarios = [];
function scenario(name, fn, timeout = 60000) { scenarios.push({ name, fn, timeout }); }

scenario('S1 正常链路: 推荐人->授权->V9许可->入场->领返利', async () => {
  const sim = new Sim('S1');
  try {
    await sim.addNode({ name: 'n1' });
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    const REF = ethers.Wallet.createRandom().address;
    sim.world.referrers.set(lc(w0.address), REF);
    // 已结算的历史轮次 1(未中奖, 可领返利); 当前轮次 2 进行中 35 人
    settledRound(sim.world, 0, 1);
    sim.world.joined.add(lc(w0.address) + ':0:1');
    openRoom0(sim.world, { count: 35, round: 2 });
    sim.writeFiles();
    sim.start('run');
    check('推荐人自动识别成功(referrerOfV2 ABI 修复生效)', await sim.waitLog(/推荐人自动识别成功/, 12000));
    const ap = await sim.waitSend(s => s.fn === 'approve', 12000, 'approve');
    check('v1.11.0 默认无限授权: approve 金额 = MaxUint256(一次授权尽可能多)', ap && ap.args[1] === MAX_UINT256.toString(), ap && ap.args[1]);
    check('授权日志说明无限授权', /无限授权 MaxUint256/.test(sim.text()), sim.lines.filter(l => /授权/.test(l)).slice(0, 3).join(' | '));
    const en = await sim.waitV9Send(12000);
    check('V9 enterQueueWithPermit 入场交易已上链', !!en);
    check('入场携带链上推荐人 + 绑定 round=2 的许可', !!en && en.referrer === lc(REF) && en.permit.round === '2' && en.permit.room === 0 && en.permit.player === lc(w0.address),
      en && JSON.stringify({ referrer: en.referrer, permit: en.permit }));
    check('许可链四层请求各 1 次(challenge/session/permit)', sim.permitApi.stats.challenges === 1 && sim.permitApi.stats.sessions === 1 && sim.permitApi.stats.permits === 1,
      JSON.stringify(sim.permitApi.stats).slice(0, 200));
    check('入场日志含人数与轮次', /入场\(当前 35 人, 轮次 2\)/.test(sim.text()) || await sim.waitLog(/入场\(当前/, 5000));
    const cl = await sim.waitSend(s => s.fn === 'claimRefundAndAirdrop', 20000, 'claimRefundAndAirdrop');
    check('历史轮次返利已领取', !!cl);
    await sleep(1500);
    const a = sim.world.acct(w0.address);
    check('USDT 账目正确(1000-10票价+10退款=1000)', a.usdt === ethers.parseUnits('1000', 18), ethers.formatUnits(a.usdt, 18));
    check('入场计数已落盘', fs.existsSync(path.join(sim.dir, 'entry-counter.json')));
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
});

scenario('S2 中奖 claimWin 领取额度', async () => {
  const sim = new Sim('S2');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1, { winners: [w0.address] });
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.writeFiles();
    sim.start('run');
    const cw = await sim.waitSend(s => s.fn === 'claimWin', 20000, 'claimWin');
    check('claimWin 已上链', !!cw);
    // v1.11.0: minFtsOut = max(winClaimFloorFts=0, router.getAmountsOut(10U,[USDT,FTS]) × (1-3% 滑点))
    const ticketU = ethers.parseUnits('10', 18);
    const quoteV9 = ((ticketU * sim.world.pair.r0) / sim.world.pair.r1) * 9700n / 10000n;
    check('claimWin minFtsOut 按官网口径计算(路由报价×97%)而非固定 0', cw && cw.args[2] === quoteV9.toString(), cw && (cw.args[2] + ' 期望 ' + quoteV9));
    check('领取日志包含 minFts 值', sim.text().includes(`minFts=${quoteV9}`), sim.lines.filter(l => /claimWin|领取中奖/.test(l)).slice(0, 2).join(' | '));
    await sleep(1200);
    check('中奖额度入账 10U', (sim.world.quota.get(lc(w0.address)) || 0n) === ethers.parseUnits('10', 18),
      String(sim.world.quota.get(lc(w0.address))));
    check('没有误领退款(中奖者走 claimWin)', sim.sends('claimRefundAndAirdrop').length === 0);
  } finally { await sim.stop(); }
});

scenario('S3 超时轮次回落 claimRefundOnly', async () => {
  const sim = new Sim('S3');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1, { state: 3 });   // 超时全员退款轮
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.writeFiles();
    sim.start('run');
    const c = await sim.waitSend(s => s.fn === 'claimRefundOnly', 20000, 'claimRefundOnly');
    check('超时轮次走 claimRefundOnly', !!c);
    check('没有发 claimRefundAndAirdrop', sim.sends('claimRefundAndAirdrop').length === 0);
  } finally { await sim.stop(); }
});

scenario('S4 瞬态 revert 不标记已领, 恢复后补领', async () => {
  const sim = new Sim('S4');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1, { state: 2 });
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.world.transientClaims.add('0:1');           // 强制 "please wait"(瞬态)
    sim.writeFiles();
    sim.start('run');
    await sleep(8000);                               // 两个领取周期
    check('瞬态 revert 期间不发交易', sim.sends('claimRefundAndAirdrop').length === 0);
    check('日志按"保留稍后重试"处理(不永久标记)', /保留稍后重试/.test(sim.text()));
    sim.world.transientClaims.delete('0:1');         // 条件恢复
    const c = await sim.waitSend(s => s.fn === 'claimRefundAndAirdrop', 20000, '恢复后补领');
    check('条件恢复后成功补领', !!c);
  } finally { await sim.stop(); }
});

scenario('S5 终态 already claimed 永久标记不重发', async () => {
  const sim = new Sim('S5');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1, { state: 2 });
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.world.claimed.add(lc(w0.address) + ':0:1');  // 链上已领过
    sim.writeFiles();
    sim.start('run');
    await sleep(12000);                              // 2+ 个领取周期
    check('终态轮次零交易', sim.world.stats.sends.length === 0, '实际 ' + sim.world.stats.sends.length + ' 笔');
    check('日志无刷屏(节流生效)', (sim.text().match(/already claimed/g) || []).length <= 3);
  } finally { await sim.stop(); }
});

scenario('S6 资金不足跳过 + 灵活决策自动凑单', async () => {
  const sim = new Sim('S6');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    const [wA, wB] = sim.addWallets(2, { bnb: 1, usdt: 100 });
    sim.world.fund(wA.address, { bnb: 1, usdt: 4 });   // A 只有 4U, 票价 10U
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles({ FLEX_DECISION: true, FLEX_FUND_AGGREGATION: true, FLEX_GAS_POOLING: false, SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60 });
    sim.start('run');
    // 注意: 凑单成功时不会打"USDT 余额不足"(那是 flex 关闭/无 donor 时的路径)，
    // 这里断言灵活决策自身的日志
    check('不足时自动触发凑单(灵活决策日志)', await sim.waitLog(/\[灵活决策\] USDT 不足/, 20000));
    const tr = await sim.waitSend(s => s.fn === 'transfer', 25000, 'flex transfer');
    check('灵活决策从富余账号转 USDT', !!tr && tr.from === lc(wB.address));
    const en = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE) && s.from === lc(wA.address), 25000, 'V9 entry after topup');
    check('凑单后 A 成功入场(V9 许可入场)', !!en);
  } finally { await sim.stop(); }
});

scenario('S7 授权策略: 默认无限授权; 拒绝无限回落官网页面金额; 旧版 rounds 模式收敛上限', async () => {
  // A) 默认 APPROVE_MODE=infinite: 直接发 MaxUint256 无限授权, 一次授权长期可用
  const simA = new Sim('S7a');
  try {
    await simA.addNode({});
    const api = await simA.addPermitApi();
    simA.addWallets(1);
    openRoom0(simA.world, { count: 35 });
    simA.writeFiles();
    simA.start('run');
    const ap = await simA.waitSend(s => s.fn === 'approve', 15000, 'approve(infinite)');
    check('默认无限授权: approve 金额 = MaxUint256', ap && ap.args[1] === MAX_UINT256.toString() && lc(ap.args[0]) === lc(ADDR.QUEUE), ap && ap.args[1]);
    const en = await simA.waitV9Send(15000);
    check('无限授权后 V9 入场成功', !!en);
    check('许可 API 仅 1 次 permit(无多余重试)', api.stats.permits === 1, 'permits=' + api.stats.permits);
  } finally { await simA.stop(); }
  // B) 代币拒绝无限授权(模拟只允许有限额度的代币): 预检失败 -> 自动回落官网页面金额 = 恰好 1 场票价(10U)
  const simB = new Sim('S7b');
  try {
    await simB.addNode({});
    await simB.addPermitApi();
    simB.addWallets(1);
    simB.world.approveRejectInfinite.add(lc(ADDR.USDT));
    openRoom0(simB.world, { count: 35 });
    simB.writeFiles();
    simB.start('run');
    const ap = await simB.waitSend(s => s.fn === 'approve', 20000, 'approve(fallback webpage)');
    check('无限授权被拒后回落: approve 金额 = 官网页面 1 场票价 10U', ap && ap.args[1] === (10n * 10n ** 18n).toString(), ap && ap.args[1]);
    check('日志明确记录回落原因', /无限授权被拒绝.*回落到官网页面金额重试/.test(simB.text()), simB.lines.filter(l => /授权|回落/.test(l)).slice(0, 5).join(' | '));
    const en = await simB.waitV9Send(15000);
    check('回落授权后入场成功', !!en);
    check('链上只有 1 笔成功授权(无限授权在预检阶段即被拒, 未上链)', simB.sends('approve').length === 1, 'approves=' + simB.sends('approve').length);
  } finally { await simB.stop(); }
  // C) 旧版有限额度模式(兼容保留): APPROVE_MODE=rounds + APPROVE_ROUNDS=50 收敛到上限 3 场 = 30U
  const simC = new Sim('S7c');
  try {
    await simC.addNode({});
    await simC.addPermitApi();
    simC.addWallets(1);
    openRoom0(simC.world, { count: 35 });
    simC.writeFiles({ APPROVE_MODE: 'rounds', APPROVE_ROUNDS: 50 });
    simC.start('run');
    const ap = await simC.waitSend(s => s.fn === 'approve', 15000, 'approve(rounds)');
    check('旧版 rounds 模式: 授权额被压到上限 3 场 = 30U', ap && ap.args[1] === (30n * 10n ** 18n).toString(), ap && ap.args[1]);
    check('日志说明收敛到上限 3 场', await simC.waitLog(/收敛到上限 3 场/, 5000));
  } finally { await simC.stop(); }
}, 150000);

scenario('S8 v1.11.0 每日场次新语义: 开启 1 场 / 开启 0 场(不是不限) / 关闭不限 / 账号级 0 场 / FStar 0 场', async () => {
  // A) 开启限制且每天 1 场: 第一次入场成功, 第二次被拦截
  const simA = new Sim('S8a');
  try {
    await simA.addNode({});
    await simA.addPermitApi();
    const [w0] = simA.addWallets(1);
    openRoom0(simA.world, { count: 35, round: 1 });
    simA.writeFiles({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 1 });
    simA.start('run');
    await simA.waitV9Send(15000, 'first V9 entry');
    ok('第一次入场成功');
    // 开第二轮并落在抢位区间 -> 应被每日上限拦截
    // (模拟链要显式推进区块: 引擎按设计靠"新块"驱动状态重读, 真链上 0.75s 一块)
    openRoom0(simA.world, { count: 36, round: 2 });
    simA.world.advance(1);
    check('第二次入场被每日上限拦截', await simA.waitLog(/跳过入场: 全局每日 1 场已用完\(今日 1\)/, 15000));
    await sleep(2500);
    check('只发出 1 笔 V9 enterQueueWithPermit', simA.v9Sends().length === 1, '实际 ' + simA.v9Sends().length);
    const cnt = JSON.parse(fs.readFileSync(path.join(simA.dir, 'entry-counter.json'), 'utf8'));
    check('计数器 total=1 且按账号记账', cnt.total === 1 && cnt.accounts[w0.address] === 1);
  } finally { await simA.stop(); }
  // B) 开启限制且数值 0: 就是 0 场(不允许入场), 不是"不限"; 且限制检查在授权之前 -> 零交易
  const simB = new Sim('S8b');
  try {
    await simB.addNode({});
    await simB.addPermitApi();
    simB.addWallets(1);
    openRoom0(simB.world, { count: 35, round: 1 });
    simB.writeFiles({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 0 });
    simB.start('run');
    check('开启 0 场: 明确提示不允许入场', await simB.waitLog(/跳过入场: 全局每日场次限制为 0 场\(不允许入场；要不限请关闭每日场次限制\)/, 15000), simB.lines.slice(-5).join(' | '));
    await sleep(1500);
    check('开启 0 场: 零交易(连授权都不发)', simB.world.stats.sends.length === 0, 'sends=' + simB.world.stats.sends.length);
    check('开启 0 场: 零许可请求', simB.permitApi.stats.requests.length === 0, 'req=' + simB.permitApi.stats.requests.length);
    check('开启 0 场: 不写入场计数', !fs.existsSync(path.join(simB.dir, 'entry-counter.json')));
  } finally { await simB.stop(); }
  // C) 关闭限制(ENABLED=false): 数值即使写 0 也是"不限", 正常入场
  const simC = new Sim('S8c');
  try {
    await simC.addNode({});
    await simC.addPermitApi();
    simC.addWallets(1);
    openRoom0(simC.world, { count: 35, round: 1 });
    simC.writeFiles({ DAILY_ENTRY_LIMIT_ENABLED: false, DAILY_ENTRY_LIMIT: 0 });
    simC.start('run');
    const en = await simC.waitV9Send(15000);
    check('关闭限制(ENABLED=false, 数值 0)视为不限, 正常入场', !!en);
    check('启动日志说明: 每日场次限制 关(不限)', /每日场次限制: V9=关\(不限\)/.test(simC.text()), simC.lines.filter(l => l.includes('每日场次限制')).join(' | '));
  } finally { await simC.stop(); }
  // D) 账号级限制 0 场(wallets.json): 仅该账号被拦, 全局仍为关闭
  const simD = new Sim('S8d');
  try {
    await simD.addNode({});
    await simD.addPermitApi();
    const w = ethers.Wallet.createRandom();
    simD.world.fund(w.address, { bnb: 1, usdt: 1000 });
    openRoom0(simD.world, { count: 35, round: 1 });
    simD.writeFiles({}, { rawWallets: { wallets: [{ ADDRESS: w.address, PRIVATE_KEY: w.privateKey, REFERRER: ADDR.ZERO, DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 0 }] } });
    simD.start('run');
    check('账号级 0 场: 提示本账号不允许入场', await simD.waitLog(/跳过入场: 本账号每日场次限制为 0 场\(不允许入场/, 15000), simD.lines.slice(-5).join(' | '));
    await sleep(1200);
    check('账号级 0 场: 零交易', simD.world.stats.sends.length === 0, 'sends=' + simD.world.stats.sends.length);
  } finally { await simD.stop(); }
  // E) FStar 每日场次开启 0 场: 子币不入场, 母币 V9 不受影响
  const simE = new Sim('S8e');
  try {
    await simE.addNode({});
    const api = await simE.addPermitApi();
    simE.addWallets(1, { bnb: 1, usdt: 1000, fts: 10 });
    openRoom0(simE.world, { count: 35, round: 1 });
    simE.world.openFStarRound(0, { count: 35 });
    simE.writeFiles({ FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0], FSTAR_DAILY_ENTRY_LIMIT_ENABLED: true, FSTAR_DAILY_ENTRY_LIMIT: 0 });
    simE.start('run');
    const en = await simE.waitV9Send(20000);
    check('FStar 0 场时 V9 仍正常入场', !!en);
    check('FStar 0 场提示出现', await simE.waitLog(/跳过 FStar 入场: FStar 每日场次限制为 0 场/, 10000), simE.lines.filter(l => l.includes('FStar')).slice(-4).join(' | '));
    await sleep(1500);
    check('FStar 零交易(未授权 FTS、未入场)', simE.fstarSends().length === 0 && !simE.sends('approve').some(s => lc(s.to) === lc(ADDR.FSTAR_FTS)) && simE.world.acct(simE.wallets[0].ADDRESS).fts === ethers.parseUnits('10', 18),
      'fstarSends=' + simE.fstarSends().length);
    check('FStar 未申请许可(许可 API 只有 V9 通道请求)', api.stats.requests.every(r => r.path.startsWith('/api/entry-permit')), JSON.stringify(api.stats.requests.map(r => r.path)));
  } finally { await simE.stop(); }
}, 150000);

scenario('S9 半残节点: 启动筛除 + 运行期冷却切换', async () => {
  const sim = new Sim('S9');
  try {
    const n1 = await sim.addNode({ name: 'n1' });
    const n2 = await sim.addNode({ name: 'n2', profile: 'queueCallUnsupported' });
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 10 });            // 先不在抢位区间, 排除竞态
    sim.writeFiles();
    sim.start('run');
    check('启动即完成节点探测', await sim.waitLog(/主节点/, 15000));
    await sleep(2500);                               // 让引擎跑一段正常流量
    check('半残节点被探测筛掉(n2 仅有探测请求)', n2.stats.requests <= 8 && n1.stats.requests > n2.stats.requests + 5,
      `n1=${n1.stats.requests} n2=${n2.stats.requests}`);
    // 运行期: n1 变半残, n2 恢复 -> 应冷却 n1 并切换, 切换后新块驱动入场走 n2
    const n2Base = n2.stats.requests;
    n1.setProfile('queueCallUnsupported');
    n2.setProfile('ok');
    sim.world.round(0, 1).count = 35n;              // 进入抢位区间
    check('识别节点故障并冷却切换', await sim.waitLog(/冷却并切换|节点不可用/, 25000));
    sim.world.advance(1);                           // 切换完成后推块, 驱动新一轮状态读取
    const en = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), 25000, 'V9 entry after failover');
    check('故障切换后业务恢复(V9 许可入场成功)', !!en);
    await sleep(2000);
    check('切换后 n2 承接流量(恢复节点被复活)', n2.stats.requests > n2Base + 3, `n2 base=${n2Base} now=${n2.stats.requests}`);
  } finally { await sim.stop(); }
});

scenario('S10 429 限流: 冷却限流节点业务不中断', async () => {
  const sim = new Sim('S10');
  try {
    // 确定性构造: 启动时只有 n1 健康(n2 黑洞被探测筛除)，账号绑定 n1；
    // 然后 n1 变 429、n2 恢复 —— 必须识别限流、冷却 n1、复活并切到 n2 继续业务。
    const n1 = await sim.addNode({ name: 'n1' });
    const n2 = await sim.addNode({ name: 'n2', profile: 'blackhole' });
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles();
    sim.start('run');
    const en1 = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), 25000, 'V9 entry via n1');
    check('阶段1: 单一健康节点正常入场', !!en1);
    // JSON-RPC 层限流(HTTP 200 + error): 命中引擎 isRateLimited 专用路径("节点限流(429)"日志)。
    // 注: HTTP 状态码 429 会被 ethers v6 内部静默重试直到超时, 走的是 isNetworkErr 冷却路径(同样能自愈)。
    n1.setProfile('rpcRateLimit');
    n2.setProfile('ok');
    openRoom0(sim.world, { count: 36, round: 2 });
    // 限流错误的呈现形态取决于第一个失败请求的类型(ethers v6 行为):
    //   普通 RPC(eth_blockNumber 等) -> UNKNOWN_ERROR coalesce -> isRateLimited -> "节点限流(429)" 日志
    //   eth_call/estimateGas          -> CALL_EXCEPTION missing revert data -> isNetworkErr -> "节点不可用…冷却并切换"
    // 两条路径都必须: 识别故障 + 冷却该节点 + 切换 + 业务恢复
    check('限流被识别并冷却切换(任一路径)', await sim.waitLog(/限流\(429\)|节点限流|节点不可用.*冷却并切换/, 30000));
    check('已切换主节点', await sim.waitLog(/已切换节点/, 20000));
    sim.world.advance(1);                            // 推块驱动新轮次状态读取(切换后走 n2)
    const en2 = await sim.waitSend(() => sim.sends('enterQueueWithPermit').length >= 2, 35000, 'second V9 entry via n2');
    check('阶段2: 限流风暴中业务不中断(第二轮入场成功)', !!en2);
    check('n2 恢复后承接流量', n2.stats.requests > 5, 'n2=' + n2.stats.requests);
  } finally { await sim.stop(); }
}, 90000);

scenario('S11 矿机产出: pending>0 立即领; 无矿机静默', async () => {
  const sim = new Sim('S11');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1, { bnb: 1, usdt: 100 });
    sim.world.miningPending.set(lc(w0.address), ethers.parseUnits('5', 18));
    // 老金库无记录 -> pendingReward revert(无data), 应静默按 0
    openRoom0(sim.world, { count: 10 });
    sim.writeFiles({ MINING_CLAIM_MS: 15000 });
    sim.start('run');
    const c = await sim.waitSend(s => s.fn === 'claim' && lc(s.to) === lc(ADDR.MINING_V8), 35000, 'mining claim');
    check('检测到可领 FTS 立即领取', !!c);
    await sleep(1000);
    check('领取后 pending 清零', (sim.world.miningPending.get(lc(w0.address)) || 0n) === 0n);
    check('FTS 到账 5 枚', sim.world.acct(w0.address).fts >= ethers.parseUnits('5', 18));
    check('老金库无矿机不刷错误(节流)', (sim.text().match(/老版矿机.*失败/g) || []).length <= 2);
  } finally { await sim.stop(); }
}, 75000);

scenario('S12 组矿机(老系统固定100U)', async () => {
  const sim = new Sim('S12');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1, { bnb: 2, usdt: 500 });
    sim.world.legacyQuota.set(lc(w0.address), ethers.parseUnits('150', 18));
    openRoom0(sim.world, { count: 10 });
    sim.writeFiles({ MINER_ENABLED: true, MINER_MODE: 'old', MINER_USD: 100, MINER_ROOM: 0, MINER_CHECK_MS: 10000 });
    sim.start('run');
    const ap = await sim.waitSend(s => s.fn === 'approve' && lc(s.to) === lc(ADDR.USDT) && lc(s.args[0]) === lc(ADDR.LEGACY_QUEUE), 30000, 'approve to legacy queue');
    check('先授权老队列 100U', ap && ap.args[1] === (100n * 10n ** 18n).toString(), ap && ap.args[1]);
    const fl = await sim.waitSend(s => s.fn === 'formLP', 30000, 'formLP');
    check('formLP 组机交易已广播', !!fl);
    await sleep(1000);
    check('固定扣 100U(额度 150->50)', sim.world.legacyQuota.get(lc(w0.address)) === ethers.parseUnits('50', 18),
      String(sim.world.legacyQuota.get(lc(w0.address))));
    check('USDT 扣款 100', sim.world.acct(w0.address).usdt === ethers.parseUnits('400', 18));
  } finally { await sim.stop(); }
}, 75000);

scenario('S13 FTS 买卖: 吃单/自有单过滤/卖单闸门/落盘', async () => {
  const sim = new Sim('S13');
  try {
    await sim.addNode({});
    const [w0, w1] = sim.addWallets(2, { bnb: 1, usdt: 500 });
    // 挂单: #1 他人 0.4U(该吃) #2 他人 0.5U(超阈值) #3 自有账号 w1 0.1U(多账号都不能吃)
    sim.world.addOrder(ethers.Wallet.createRandom().address, 100, 40);
    sim.world.addOrder(ethers.Wallet.createRandom().address, 100, 50);
    sim.world.addOrder(w1.address, 100, 10);
    openRoom0(sim.world, { count: 10 });
    sim.writeFiles({
      TRADE_BUY_ENABLED: true, TRADE_BUY_MAX_PRICE: 0.45, TRADE_BUY_MAX_TOTAL: 60,
      TRADE_SELL_ENABLED: true, TRADE_SELL_MODE: 'fixed', TRADE_SELL_PRICE: 0.45, TRADE_SELL_AMOUNT: 50,
      TRADE_SELL_MAX_ORDERS: 1, TRADE_SELL_COOLDOWN_MS: 300000
    });
    sim.start('run', { FTS_TRADE_CHECK_MS: '2000' });
    const f = await sim.waitSend(s => s.fn === 'fillOrder', 30000, 'fillOrder');
    check('低价单被吃掉(#1)', f && f.args[0] === '1');
    await sleep(5000);
    check('超阈值单没吃(#2)', !sim.sends('fillOrder').some(s => s.args[0] === '2'));
    check('自有账号单没吃(#3, 多账号互斥)', !sim.sends('fillOrder').some(s => s.args[0] === '3'));
    const st = JSON.parse(fs.readFileSync(path.join(sim.dir, 'trade-state.json'), 'utf8'));
    const day = new Date().toISOString().slice(0, 10);
    check('每日花费 40U 已落盘(重启不清零)', st[day] && Number(st[day][lc(w0.address)]) === 40, JSON.stringify(st));
    const co = await sim.waitSend(s => s.fn === 'createOrder', 30000, 'createOrder');
    check('卖单条件满足时挂单(spot 0.4664>=0.45)', !!co);
    await sleep(6000);
    check('卖单累计上限=1, 不重复挂', sim.sends('createOrder').length === 1, '实际 ' + sim.sends('createOrder').length);
  } finally { await sim.stop(); }
}, 90000);

scenario('S14 多账号多节点分摊 + 闸门不顶穿', async () => {
  const sim = new Sim('S14');
  try {
    const n1 = await sim.addNode({ name: 'n1' });
    const n2 = await sim.addNode({ name: 'n2' });
    const n3 = await sim.addNode({ name: 'n3' });
    await sim.addPermitApi();
    const ws = sim.addWallets(6);
    for (const w of ws) sim.world.setAllowance(w.address, ADDR.QUEUE, ethers.parseUnits('30', 18));
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles();
    sim.start('run');
    // 等 6 个账号全部入场
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && sim.v9Sends().length < 6) await sleep(300);
    check('6 个账号全部入场(V9 许可链)', sim.v9Sends().length === 6, '实际 ' + sim.v9Sends().length);
    const uniq = new Set(sim.v9Sends().map(s => s.from));
    check('入场来自 6 个不同账号', uniq.size === 6, 'uniq=' + uniq.size);
    check('6 份一次性许可互不相同(每账号独立申请)', new Set(sim.v9Sends().map(s => s.signature)).size === 6 && sim.permitApi.stats.permits === 6,
      'permits=' + sim.permitApi.stats.permits);
    check('3 个节点都分到请求', [n1, n2, n3].every(n => n.stats.requests > 0),
      [n1, n2, n3].map(n => n.stats.requests).join('/'));
    check('共享读也分散(provider 直通修复生效)', [n1, n2, n3].filter(n => n.stats.requests > 15).length >= 2,
      [n1, n2, n3].map(n => n.stats.requests).join('/'));
    check('每节点峰值并发未超闸门(12)', [n1, n2, n3].every(n => n.stats.peakInflight <= 12),
      [n1, n2, n3].map(n => n.stats.peakInflight).join('/'));
    check('无 429/限流告警', !/限流\(429\)/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S15 dry-run 全流程演练零上链', async () => {
  const sim = new Sim('S15');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1);
    sim.world.joined.add(lc(w0.address) + ':0:1');
    openRoom0(sim.world, { count: 35, round: 2 });
    sim.writeFiles();
    sim.start('dry-run');
    check('演练日志出现 [DRY-RUN]', await sim.waitLog(/\[DRY-RUN\] 将发送/, 20000));
    await sleep(6000);
    check('零交易上链', sim.world.stats.sends.length === 0, '实际 ' + sim.world.stats.sends.length);
    check('dry-run 不计入场次数', !fs.existsSync(path.join(sim.dir, 'entry-counter.json')));
    check('演练覆盖 V9 许可入场与领取', await sim.waitLog(/\[DRY-RUN\] 将发送 \[房间0\(10U\)\] V9 许可入场/, 10000), sim.lines.filter(l => l.includes('DRY-RUN')).slice(0, 4).join(' | '));
    check('dry-run 也走过真实许可链(本地 mock API 收到 challenge/session/permit)', sim.permitApi.stats.permits === 1, JSON.stringify({ c: sim.permitApi.stats.challenges, s: sim.permitApi.stats.sessions, p: sim.permitApi.stats.permits }));
  } finally { await sim.stop(); }
});

scenario('S16 selftest 只读体检', async () => {
  // 健康世界 -> exit 0
  const sim = new Sim('S16a');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1, { bnb: 1, usdt: 100 });
    sim.world.setAllowance(w0.address, ADDR.QUEUE, ethers.parseUnits('10', 18));
    openRoom0(sim.world, { count: 5 });
    sim.writeFiles();
    sim.start('selftest');
    const ex = await sim.waitExit(30000);
    check('健康世界 selftest exit 0', ex && ex.code === 0, JSON.stringify(ex));
    check('输出含自检报告', /FTS 自检报告/.test(sim.text()));
    check('输出含只读检查通过', /基础只读检查通过/.test(sim.text()));
    check('输出含 V9 expectedRound 预演信息', /V9 expectedRound=1/.test(sim.text()), sim.lines.filter(l => l.includes('expectedRound')).slice(0, 2).join('|'));
    check('claim 预演路径已执行(无可领轮次时提示属正常)', /claimRefundAndAirdrop 预演通过|claim 预演不可用/.test(sim.text()));
    check('selftest 零交易(含零许可请求)', sim.world.stats.sends.length === 0 && sim.permitApi === null);
  } finally { await sim.stop(); }
  // 缺 BNB -> exit 1
  const sim2 = new Sim('S16b');
  try {
    await sim2.addNode({});
    sim2.addWallets(1, { bnb: 0, usdt: 100 });
    openRoom0(sim2.world, { count: 5 });
    sim2.writeFiles();
    sim2.start('selftest');
    const ex = await sim2.waitExit(30000);
    check('缺 BNB selftest exit 1', ex && ex.code === 1, JSON.stringify(ex));
    check('明确指出 BNB 不足', /BNB 不足/.test(sim2.text()));
  } finally { await sim2.stop(); }
}, 90000);

scenario('S17 极限: 满员/无轮次/块风暴', async () => {
  const sim = new Sim('S17');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    sim.world.currentRound[0] = 1;
    sim.world.rounds.set('0:1', { count: 100n, state: 0, startTime: BigInt(Math.floor(Date.now() / 1000) - 10), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    // 房间1/2 从未开轮(currentRound=0)
    sim.writeFiles({ ROOMS: [0, 1, 2] });
    sim.start('run');
    await sim.waitLog(/心跳|节点分层池已就绪/, 15000);
    sim.world.advance(50);                            // 50 块风暴
    await sleep(6000);
    check('满员轮次不入场', sim.sends('enterQueueWithPermit').length === 0);
    check('无轮次房间零 roundInfo(0) 调用(v1.8.6 修复)', !sim.world.stats.roundInfoCalls.some(c => c.endsWith(':0')),
      JSON.stringify(sim.world.stats.roundInfoCalls.slice(0, 10)));
    check('块风暴下进程存活', !sim.exited);
    check('无未捕获异常', !/未捕获异常/.test(sim.text()));
    // 满员轮结算后, 之前 join 的轮次可领
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.world.settle(0, 1, { winners: [] });
    const c = await sim.waitSend(s => s.fn === 'claimRefundAndAirdrop', 20000, 'claim after settle');
    check('结算后照常领取', !!c);
  } finally { await sim.stop(); }
}, 75000);

scenario('S18 nonce 断档自愈(填坑交易)', async () => {
  const sim = new Sim('S18');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35 });
    sim.world.dropNextSend = true;                    // 第一笔广播被 mempool 丢弃
    sim.writeFiles();
    sim.start('run');
    check('确认超时告警出现', await sim.waitLog(/等待确认超时|确认超时/, 20000));
    check('nonce 卡住被巡检发现', await sim.waitLog(/nonce 疑似卡住/, 40000));
    const gap = await sim.waitSend(s => s.to === lc(w0.address) && s.value === '0', 30000, 'gap fill tx');
    check('填坑交易已广播', !!gap);
    const en = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), 40000, 'V9 entry after heal');
    check('自愈后业务恢复(入场成功)', !!en);
  } finally { await sim.stop(); }
}, 120000);

scenario('S19 WS 断线重连 + 轮询兜底', async () => {
  const sim = new Sim('S19');
  try {
    const n1 = await sim.addNode({ ws: true });
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 25 });
    sim.writeFiles();
    sim.start('run');
    check('WebSocket 已连接', await sim.waitLog(/WebSocket 已连接/, 15000));
    // WS 推块驱动: 手动推进区块 -> 进入抢位区间后入场
    sim.world.round(0, 1).count = 35n;
    sim.world.advance(1);
    const en = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), 15000, 'V9 entry via ws block');
    check('WS 推块驱动入场', !!en);
    // 掐断 WS
    for (const s of n1.wsServer.clients) { try { s.terminate(); } catch (e) { } }
    await n1.wsServer.close();
    check('感知 WS 断开', await sim.waitLog(/WebSocket 断开|WS provider 异常|未收到新块/, 30000));
    // 恢复 WS(原端口重建)
    await n1.restartWs();
    check('触发自动重连流程', await sim.waitLog(/秒后重连 WebSocket/, 40000));
    const t1 = Date.now();
    while ((sim.text().match(/WebSocket 已连接/g) || []).length < 2 && Date.now() - t1 < 45000) await sleep(300);
    check('WS 重连成功(第二次连接建立)', (sim.text().match(/WebSocket 已连接/g) || []).length >= 2,
      'connected=' + (sim.text().match(/WebSocket 已连接/g) || []).length);
    check('断连期间进程存活(轮询兜底)', !sim.exited);
  } finally { await sim.stop(); }
}, 120000);

scenario('S20 全节点不可用 exit 22', async () => {
  const sim = new Sim('S20');
  try {
    await sim.addNode({ profile: 'blackhole' });
    await sim.addNode({ profile: 'blackhole' });
    sim.addWallets(1);
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles();
    sim.start('run', { FTS_PROBE_TIMEOUT_MS: '1200', FTS_RPC_TIMEOUT_MS: '2000' });
    const ex = await sim.waitExit(30000);
    check('全部节点不可用时 exit 22', ex && ex.code === 22, JSON.stringify(ex));
    check('明确报 RPC 初始化失败', /RPC 初始化失败|所有 HTTP 节点不可用/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S21 v1.11.0 钱包自动加密(免密码 secret.key 自动生成)正常运行; 旧版 v1 密码文件+环境变量一次迁移', async () => {
  // A) 明文 wallets.json + 不设任何密码环境变量: 启动自动加密为 v2, secret.key 自动生成, 全程无密码交互
  const sim = new Sim('S21a');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles();
    sim.start('run', { FTS_WALLET_PASSWORD: '' });
    const en = await sim.waitV9Send(20000, 'V9 entry with auto-encrypted wallets');
    check('不设密码环境变量: 自动加密后正常入场', !!en);
    await sleep(800);
    const wf = JSON.parse(fs.readFileSync(path.join(sim.dir, 'wallets.json'), 'utf8'));
    check('wallets.json 已自动加密(v2: auto + aes-256-gcm + scrypt(secret.key))',
      wf.encrypted === true && wf.auto === true && wf.v === 2 && wf.cipher === 'aes-256-gcm' && !!wf.salt && !!wf.iv && !!wf.tag && !!wf.data,
      JSON.stringify(Object.keys(wf)));
    const rawText = JSON.stringify(wf);
    check('密文不含明文私钥与钱包地址', !rawText.includes(w0.privateKey.slice(2)) && !rawText.toLowerCase().includes(w0.address.toLowerCase().slice(2)));
    const keyFile = path.join(sim.dir, 'secret.key');
    check('已自动生成 secret.key(64 位 hex)', fs.existsSync(keyFile) && /^[0-9a-f]{64}\s*$/.test(fs.readFileSync(keyFile, 'utf8')));
    check('日志说明自动加密且无需手动设环境变量', /wallets\.json 已自动加密\(1 个账号: 私钥与钱包地址；密钥为脚本目录 secret\.key，无需手动设环境变量\)/.test(sim.text()),
      sim.lines.filter(l => l.includes('加密')).slice(0, 3).join(' | '));
    check('全程无密码交互/索要密码', !/输入密码|请输入密码|Password:|设置.*FTS_WALLET_PASSWORD/.test(sim.text()));
  } finally { await sim.stop(); }
  // B) 旧版 v1 密码加密文件: 不给旧密码 -> 优雅失败(exit 21, 不索要密码不卡死); 给一次旧密码环境变量 -> 自动迁移为 v2; 之后不再需要
  const sim2 = new Sim('S21b');
  try {
    await sim2.addNode({});
    await sim2.addPermitApi();
    const [w1] = sim2.addWallets(1);
    const LEGACY_PWD = 'legacy-pass-123';
    const v1 = encryptLegacyV1({ wallets: [{ ADDRESS: w1.address, PRIVATE_KEY: w1.privateKey, REFERRER: ADDR.ZERO }] }, LEGACY_PWD);
    // sim2.writeFiles 会写 wallets.json: 先写普通文件再由下方覆盖为 v1 密文
    openRoom0(sim2.world, { count: 35, round: 1 });
    sim2.writeFiles();
    const wfile = path.join(sim2.dir, 'wallets.json');
    fs.writeFileSync(wfile, JSON.stringify(v1, null, 2));
    sim2.start('run', { FTS_WALLET_PASSWORD: '' });
    const ex = await sim2.waitExit(20000);
    check('旧版 v1 且无旧密码: 明确报错并退出(exit 21), 不索要密码不卡死', ex && ex.code === 21, JSON.stringify(ex));
    check('提示旧版密码加密需一次性设置 FTS_WALLET_PASSWORD 自动迁移', /旧版密码加密/.test(sim2.text()) && /FTS_WALLET_PASSWORD/.test(sim2.text()),
      sim2.lines.filter(l => /密码|wallet/i.test(l)).slice(-3).join(' | '));
    check('失败时未破坏原 wallets.json(仍为 v1)', JSON.parse(fs.readFileSync(wfile, 'utf8')).v === 1);
    // 给一次旧密码环境变量: 自动迁移为 v2 并正常入场
    sim2.start('run', { FTS_WALLET_PASSWORD: LEGACY_PWD });
    const en1 = await sim2.waitV9Send(20000, 'V9 entry after v1->v2 migration');
    check('旧版 v1 + 旧密码环境变量: 自动迁移后正常入场', !!en1);
    await sleep(600);
    const wf2 = JSON.parse(fs.readFileSync(wfile, 'utf8'));
    check('v1 已迁移为 v2 自动加密(不再依赖旧密码)', wf2.encrypted === true && wf2.auto === true && wf2.v === 2 && !JSON.stringify(wf2).includes(w1.privateKey.slice(2)));
    check('日志记录已迁移为自动加密', /旧版密码加密已迁移为自动加密|wallets\.json 已自动加密/.test(sim2.text()), sim2.lines.filter(l => l.includes('加密')).slice(0, 3).join(' | '));
    // 重启且不再提供旧密码 -> 依然能解密并入场
    await sim2.killChild();
    openRoom0(sim2.world, { count: 35, round: 2 });
    sim2.start('run', { FTS_WALLET_PASSWORD: '' });
    const en2 = await sim2.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), 20000, 'V9 entry after restart without legacy password');
    check('迁移后重启(无旧密码环境变量)仍正常入场', !!en2);
  } finally { await sim2.stop(); }
}, 150000);

scenario('S22 终态短路: 不再为注定失败的轮次多发 claimRefundOnly', async () => {
  const sim = new Sim('S22');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1, { state: 2 });
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.world.claimed.add(lc(w0.address) + ':0:1');   // 链上已领过 -> 终态
    sim.writeFiles();
    sim.start('run');
    await sleep(12000);                                 // 2+ 个领取周期
    const calls = sim.world.stats.fnCalls;
    check('claimRefundAndAirdrop 预检发生过', (calls.claimRefundAndAirdrop || 0) >= 1, JSON.stringify(calls));
    check('终态后 claimRefundOnly 零冗余调用(v1.8.6 短路生效)', (calls.claimRefundOnly || 0) === 0,
      'claimRefundOnly=' + (calls.claimRefundOnly || 0));
    check('全程零交易(已领轮次不重发)', sim.world.stats.sends.length === 0);
    check('轮次被永久标记(第二轮扫描不再重复预检)', (calls.claimRefundAndAirdrop || 0) <= 3,
      'AndAirdrop calls=' + (calls.claimRefundAndAirdrop || 0));
  } finally { await sim.stop(); }
});

// =====================================================================
// v1.10.0: V9 / FStar 许可链端到端场景（本地 mock 链 + 本地 mock 许可 API）
// =====================================================================
// 最小请求头断言: Node 传输层只允许 content-type(+Bearer)，绝不伪造 Origin/Referer/浏览器 UA
function assertMinimalHeaders(api, label) {
  const reqs = api.stats.requests;
  const bad = reqs.filter(r => {
    const h = r.headers || {};
    return h.origin || h.referer || /Mozilla|Chrome\/|Safari|Edg\//i.test(String(h['user-agent'] || ''));
  });
  check(`${label}: 许可请求不含伪造的 Origin/Referer/浏览器 UA`, reqs.length > 0 && bad.length === 0,
    bad.length ? JSON.stringify(bad[0].headers).slice(0, 220) : `reqs=${reqs.length}`);
  check(`${label}: 所有许可请求 content-type=application/json`,
    reqs.every(r => /application\/json/i.test(String(r.headers['content-type'] || ''))));
  const authed = reqs.filter(r => r.headers.authorization);
  check(`${label}: 仅 /permit 与 /captcha/refresh 携带 Authorization: Bearer`,
    authed.length > 0 && authed.every(r => /\/(permit|captcha\/refresh)$/.test(r.path) && /^Bearer tok_[0-9a-f]+$/.test(String(r.headers.authorization))),
    JSON.stringify(authed.map(r => [r.path, Boolean(r.headers.authorization)])));
}

// v1.11.0 验证码自动识别: 在求解器目录预放置自定义 solver.cjs(模拟已安装的 OCR 引擎; 引擎自动发现并调用, 无需用户配置命令)
function installCustomSolver(sim, answer) {
  const dir = path.join(sim.dir, 'captcha-solver');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'solver.cjs'),
    `#!/usr/bin/env node\n// 仿真验证码求解器: 忽略图片内容, 直接输出预设识别结果\nprocess.stdout.write(${JSON.stringify(String(answer))} + '\\n');\n`);
  return dir;
}

scenario('S23 V9 许可链端到端: challenge→签名→session→permit→4参数入场 + 最小请求头 + 一次性许可', async () => {
  const sim = new Sim('S23');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    const REF = ethers.Wallet.createRandom().address;
    sim.world.referrers.set(lc(w0.address), REF);
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles();
    sim.start('run');
    const en = await sim.waitV9Send(15000);
    check('V9 入场交易已上链且目标是 V9 主队列', !!en && lc(en.to) === lc(ADDR.QUEUE), en && en.to);
    check('permit 绑定 player/room/round/nonce(round=expectedRound=1)',
      !!en && en.permit.player === lc(w0.address) && en.permit.room === 0 && en.permit.round === '1' && en.permit.nonce === '0',
      en && JSON.stringify(en.permit));
    check('referrer 来自链上 referrerOfV2', !!en && en.referrer === lc(REF), en && en.referrer);
    check('许可签名经链上校验通过并已入队、许可标记已消费',
      sim.world.joined.has(lc(w0.address) + ':0:1') && sim.world.usedPermits.size === 1);
    check('四层请求: challenge=1 session=1 permit=1',
      api.stats.challenges === 1 && api.stats.sessions === 1 && api.stats.permits === 1,
      JSON.stringify({ c: api.stats.challenges, s: api.stats.sessions, p: api.stats.permits }));
    check('challenge 请求体仅 {wallet}', api.stats.requests.some(r => /\/challenge$/.test(r.path) && r.body && Object.keys(r.body).join(',') === 'wallet' && lc(r.body.wallet) === lc(w0.address)));
    check('session 请求体 {wallet, signature}', api.stats.requests.some(r => /\/session$/.test(r.path) && r.body && typeof r.body.signature === 'string' && /^0x[0-9a-f]+$/i.test(r.body.signature)));
    check('permit 请求体 {room:0} 且携带 Bearer 会话', api.stats.requests.some(r => /\/permit$/.test(r.path) && r.body && r.body.room === 0 && /^Bearer tok_/.test(String(r.headers.authorization || ''))));
    assertMinimalHeaders(api, 'V9');
    check('日志未泄露会话 token 与许可签名', !/tok_[0-9a-f]{8}/.test(sim.text()) && !sim.text().includes(en.signature));
    // 入场成功后同一轮次不再重复申请许可(推进 3 个区块，count=36 仍在抢位区间)
    await sleep(500);
    const before = { c: api.stats.challenges, p: api.stats.permits };
    sim.world.advance(3);
    await sleep(2500);
    check('入场成功后同一轮次不重复申请许可', api.stats.challenges === before.c && api.stats.permits === before.p && sim.v9Sends().length === 1,
      JSON.stringify({ before, after: { c: api.stats.challenges, p: api.stats.permits }, sends: sim.v9Sends().length }));
    // 一次性许可重放: 用同一张已消费的许可再模拟一次调用，合约必须拒绝
    const v9Iface = new ethers.Interface(['function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)']);
    const replayData = v9Iface.encodeFunctionData('enterQueueWithPermit', [0, REF, { player: w0.address, room: 0, round: 1n, expiry: BigInt(en.permit.expiry), nonce: BigInt(en.permit.nonce) }, en.signature]);
    const replay = sim.world.simulate(ADDR.QUEUE, replayData, w0.address, 0n, false);
    check('同一张许可重放被链上拒绝(permit used)', !replay.ok && /permit used/.test(replay.reason), replay.reason);
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S24 V9 链上业务终态(已入场): 不重复申请许可', async () => {
  const sim = new Sim('S24');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi();
    const [w0] = sim.addWallets(1);
    // 链上 count=35 看起来可抢，但该地址已在本轮(预置 joined) -> enterQueueWithPermit 预检必然 revert "already joined"
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.world.joined.add(lc(w0.address) + ':0:1');
    sim.writeFiles();
    sim.start('run');
    check('许可申请后预检命中业务状态(已入场)', await sim.waitLog(/V9 许可入场\(当前 35 人, 轮次 1\) 预检未通过\(业务状态，正常\)/, 15000), sim.lines.slice(-6).join(' | '));
    check('记录为业务终态: 本轮不再重试', /V9 入场被链上业务规则拒绝，本轮不再重试\(不重复申请许可\)/.test(sim.text()));
    check('没有发出入场交易', sim.v9Sends().length === 0);
    const p1 = api.stats.permits;
    sim.world.advance(3);
    await sleep(2500);
    check('后续区块不再重复申请许可(permits 仍为 1)', p1 === 1 && api.stats.permits === 1, 'permits=' + api.stats.permits);
  } finally { await sim.stop(); }
}, 60000);

scenario('S25 V9 官方每日场次上限(UTC+8 日界): 当日满额零许可请求; 跨日不误判', async () => {
  const sim = new Sim('S25a');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi();
    sim.addWallets(1);
    sim.world.rooms[0].todayRounds = sim.world.rooms[0].dailyLimit;   // 100/100 当日已满
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles();
    sim.start('run');
    check('识别官方每日场次已用完并跳过', await sim.waitLog(/V9 官方每日场次已用完\(100\/100\)/, 15000));
    await sleep(1200);
    sim.world.advance(2);
    await sleep(1200);
    check('满额时零交易(连授权都不发)', sim.world.stats.sends.length === 0, 'sends=' + sim.world.stats.sends.length);
    check('满额时不申请许可(零许可 API 请求)', api.stats.requests.length === 0 && api.stats.permits === 0, 'requests=' + api.stats.requests.length);
  } finally { await sim.stop(); }
  // 跨日: todayRoundsDay 是昨天 -> 官网公式视为"新的一天"，不应误判为已满
  const sim2 = new Sim('S25b');
  try {
    await sim2.addNode({});
    const api2 = await sim2.addPermitApi();
    sim2.addWallets(1);
    sim2.world.rooms[0].todayRounds = sim2.world.rooms[0].dailyLimit;     // 昨天的 100/100
    sim2.world.rooms[0].todayRoundsDay = dayKeyCn() - 1;
    openRoom0(sim2.world, { count: 35, round: 1 });
    sim2.writeFiles();
    sim2.start('run');
    const en = await sim2.waitV9Send(15000);
    check('跨日(todayRoundsDay=昨天)不误判上限，入场成功', !!en);
    check('入场后链上今日计数重置为 1(日界=今天 UTC+8)',
      sim2.world.rooms[0].todayRounds === 1 && sim2.world.rooms[0].todayRoundsDay === dayKeyCn(),
      JSON.stringify({ tr: sim2.world.rooms[0].todayRounds, day: sim2.world.rooms[0].todayRoundsDay, today: dayKeyCn() }));
    check('跨日场景许可链正常请求 1 次', api2.stats.permits === 1, 'permits=' + api2.stats.permits);
  } finally { await sim2.stop(); }
}, 60000);

scenario('S26 V9 风控熔断 fail-closed: circuitTripped=true / 读取失败均不入场，恢复后入场', async () => {
  const sim = new Sim('S26');
  try {
    const node = await sim.addNode({});
    const api = await sim.addPermitApi();
    sim.addWallets(1);
    sim.world.riskTripped.v9 = true;
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles();
    sim.start('run');
    check('熔断期间识别并暂停入场', await sim.waitLog(/V9 风控熔断\(circuitTripped=true\)/, 15000));
    await sleep(600);
    check('熔断期间零交易、零许可请求', sim.world.stats.sends.length === 0 && api.stats.requests.length === 0,
      `sends=${sim.world.stats.sends.length} req=${api.stats.requests.length}`);
    // 模拟风控读取失败 -> fail-closed(4s 缓存过期后再读)
    await sleep(4200);
    sim.world.riskTripped.v9 = false;
    const riskKey = lc(ADDR.RISK_V9) + ':' + IF.risk.getFunction('circuitTripped').selector;
    node.failCalls.set(riskKey, 'risk rpc down');
    sim.world.advance(1);
    check('读取失败按熔断处理(fail-closed)', await sim.waitLog(/风控状态读取失败，按熔断处理/, 15000));
    check('读取失败期间仍零交易、零许可请求', sim.world.stats.sends.length === 0 && api.stats.requests.length === 0,
      `sends=${sim.world.stats.sends.length} req=${api.stats.requests.length}`);
    // 恢复风控读取 + 等缓存过期 -> 自动入场
    node.failCalls.delete(riskKey);
    await sleep(4500);
    sim.world.advance(2);
    const en = await sim.waitV9Send(15000);
    check('风控恢复后自动入场', !!en);
    check('恢复后只申请了 1 次许可', api.stats.permits === 1 && api.stats.challenges === 1, JSON.stringify({ p: api.stats.permits, c: api.stats.challenges }));
  } finally { await sim.stop(); }
}, 60000);

scenario('S27 FStar 子币端到端: FTS 无限授权(MaxUint256) + FStar 许可 API + 3 参数无 referrer 入场', async () => {
  const sim = new Sim('S27');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi();
    const [w0] = sim.addWallets(1, { bnb: 1, usdt: 0, fts: 10 });
    openRoom0(sim.world, { count: 0, round: 1 });     // V9 轮次已结算/不开放 -> V9 不动作
    sim.world.settle(0, 1, { state: 2 });
    sim.world.openFStarRound(0, { count: 35 });       // FStar 房间0 第1轮 35 人(在抢位区间)
    sim.writeFiles({ FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0] });
    sim.start('run');
    const en = await sim.waitFStarSend(20000);
    check('FStar 入场交易已上链且目标是 FStar 队列', !!en && lc(en.to) === lc(ADDR.FSTAR_QUEUE), en && en.to);
    check('FStar 交易为 3 参数(无 referrer)', !!en && en.referrer === null && en.args.length === 3, en && JSON.stringify(en.args));
    check('FStar permit 绑定 player/room/round',
      !!en && en.permit.player === lc(w0.address) && en.permit.room === 0 && en.permit.round === '1' && en.permit.nonce === '0',
      en && JSON.stringify(en.permit));
    const ap = sim.sends('approve').find(s => lc(s.to) === lc(ADDR.TOKEN) && lc(s.args[0]) === lc(ADDR.FSTAR_QUEUE));
    check('FTS 默认无限授权: approve 金额 = MaxUint256(spender=FStar 队列)', !!ap && ap.args[1] === MAX_UINT256.toString(), ap && ap.args[1]);
    check('FTS 无限授权日志出现', /FTS 授权 无限\(MaxUint256\)/.test(sim.text()), sim.lines.filter(l => /授权/.test(l)).slice(0, 3).join(' | '));
    check('FTS 余额 10 -> 7(扣 3 FTS 门票)', sim.world.acct(w0.address).fts === ethers.parseUnits('7', 18), ethers.formatUnits(sim.world.acct(w0.address).fts, 18));
    check('已加入 FStar 本轮、消费 1 张 FStar 许可', sim.world.fstarJoined.has(lc(w0.address) + ':0:1') && sim.world.usedPermits.size === 1);
    check('未触碰 V9 许可 API / 未发 V9 入场交易', api.stats.requests.every(r => r.path.startsWith('/api/fstar-permit')) && sim.v9Sends().length === 0,
      JSON.stringify(api.stats.requests.map(r => r.path)));
    check('FStar 许可链: challenge=1 session=1 permit=1', api.stats.challenges === 1 && api.stats.sessions === 1 && api.stats.permits === 1,
      JSON.stringify({ c: api.stats.challenges, s: api.stats.sessions, p: api.stats.permits }));
    check('FStar permit 请求体 {room:0}', api.stats.requests.some(r => /\/permit$/.test(r.path) && r.body && r.body.room === 0));
    assertMinimalHeaders(api, 'FStar');
    check('FStar 入场确认(链上 receipt status=1)', await sim.waitLog(/FStar 许可入场\(当前 35 人, 轮次 1\) 成功/, 8000));
    check('FStar 入场计数落盘', await (async () => { const f = path.join(sim.dir, 'fstar-entry-counter.json'); for (let i = 0; i < 30 && !fs.existsSync(f); i++) await sleep(100); return fs.existsSync(f); })());
    check('入场日志含 FStar 房间与轮次', /FStar 许可入场\(当前 35 人, 轮次 1\)/.test(sim.text()), sim.lines.filter(l => l.includes('FStar 许可入场')).slice(0, 2).join('|'));
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S28 双星互不阻塞: FStar 门票不足不影响 V9; V9 许可 API 故障不影响 FStar', async () => {
  const sim = new Sim('S28a');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    sim.addWallets(1, { bnb: 1, usdt: 1000, fts: 0 });       // 没有 FTS 门票
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.world.openFStarRound(0, { count: 35 });
    sim.writeFiles({ FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0] });
    sim.start('run');
    const en = await sim.waitV9Send(20000);
    check('V9 正常入场', !!en);
    await sleep(1200);
    check('FStar 因 FTS 余额不足被跳过(零交易、零 FStar 许可请求)',
      sim.fstarSends().length === 0 && sim.world.fstarJoined.size === 0 && !sim.text().includes('FStar 许可入场'),
      'fstarSends=' + sim.fstarSends().length);
    check('日志明确说明不影响 V9', /FTS 余额不足/.test(sim.text()) && /不影响 V9 母币/.test(sim.text()));
  } finally { await sim.stop(); }
  const sim2 = new Sim('S28b');
  try {
    await sim2.addNode({});
    const api2 = await sim2.addPermitApi();                  // 只有 FStar 能连上 mock；V9 许可 API 指向拒绝连接端口
    sim2.addWallets(1, { bnb: 1, usdt: 1000, fts: 10 });
    openRoom0(sim2.world, { count: 35, round: 1 });
    sim2.world.openFStarRound(0, { count: 35 });
    sim2.writeFiles({ FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0] });
    sim2.start('run', { FTS_PERMIT_API_BASE: 'http://127.0.0.1:1/api/entry-permit' });
    const en = await sim2.waitFStarSend(25000);
    check('V9 许可 API 不可用时 FStar 仍正常入场', !!en);
    // v1.11.0: V9 登录对网络错误也做有限重试(退避, 最多 4 次)后才放弃 → 等失败日志出现再断言
    const v9Failed = await sim2.waitLog(/V9 许可申请失败/, 12000);
    check('V9 因许可申请失败未发交易', v9Failed && sim2.v9Sends().length === 0,
      sim2.lines.filter(l => l.includes('许可申请失败')).slice(0, 2).join('|') + ' v9Sends=' + sim2.v9Sends().length);
    check('FStar 许可请求全部走 FStar 通道', api2.stats.permits === 1 && api2.stats.requests.every(r => r.path.startsWith('/api/fstar-permit')));
  } finally { await sim2.stop(); }
}, 75000);

scenario('S29 v1.11.0 验证码自动识别: 自动调用求解器通过验证码并签发许可(无需配置命令/答案不落日志/临时图清理)', async () => {
  const sim = new Sim('S29');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi({ captcha: { mode: 'always', answer: 'AB12' } });
    sim.addWallets(1);
    openRoom0(sim.world, { count: 35, round: 1 });
    const solverDir = installCustomSolver(sim, 'AB12');
    sim.writeFiles({ CAPTCHA_AUTO_SOLVE: true, CAPTCHA_MAX_ATTEMPTS: 2, CAPTCHA_BACKOFF_MS: 100, CAPTCHA_PAUSE_MS: 60000 });
    sim.start('run');
    const en = await sim.waitV9Send(20000);
    check('自动识别验证码通过后 V9 入场成功', !!en, sim.lines.slice(-6).join(' | '));
    check('日志出现自动识别完成且未打印答案', /验证码自动识别完成/.test(sim.text()) && !sim.text().includes('AB12'), sim.lines.filter(l => /验证码/.test(l)).slice(-4).join(' | '));
    check('日志出现验证码通过提示', /验证码校验通过，许可已签发/.test(sim.text()));
    check('验证码请求统计: required=1 failed=0 refresh=0 permits=1',
      api.stats.captchaRequired === 1 && api.stats.captchaFailed === 0 && api.stats.refreshes === 0 && api.stats.permits === 1,
      JSON.stringify({ r: api.stats.captchaRequired, f: api.stats.captchaFailed, rf: api.stats.refreshes, p: api.stats.permits }));
    check('同一会话内完成挑战(不重复登录): challenge=1 session=1', api.stats.challenges === 1 && api.stats.sessions === 1,
      JSON.stringify({ c: api.stats.challenges, s: api.stats.sessions }));
    await sleep(500);
    const tmpDir = path.join(solverDir, 'tmp');
    const tmpLeft = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [];
    check('验证码临时图片已清理', tmpLeft.length === 0, JSON.stringify(tmpLeft));
    assertMinimalHeaders(api, 'V9 验证码');
  } finally { await sim.stop(); }
}, 60000);

scenario('S30 v1.11.0 验证码自动识别连续错误达上限: 有界重试后暂停该账号; 关闭唯一开关=不识别直接暂停', async () => {
  const sim = new Sim('S30');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi({ captcha: { mode: 'always', answer: 'AB12' } });
    sim.addWallets(1);
    openRoom0(sim.world, { count: 35, round: 1 });
    installCustomSolver(sim, 'ZZZZ');
    sim.writeFiles({ CAPTCHA_AUTO_SOLVE: true, CAPTCHA_MAX_ATTEMPTS: 2, CAPTCHA_BACKOFF_MS: 100, CAPTCHA_PAUSE_MS: 60000 });
    sim.start('run');
    check('达到最大尝试次数后暂停账号', await sim.waitLog(/验证码在 2 次尝试后仍未通过，实例已暂停/, 25000), sim.lines.filter(l => /验证码/.test(l)).slice(-4).join(' | '));
    check('暂停日志出现且未发入场交易(仅授权交易)', /验证码暂停约/.test(sim.text()) && sim.v9Sends().length === 0 && sim.fstarSends().length === 0 && sim.sends('approve').length <= 1,
      `v9=${sim.v9Sends().length} approve=${sim.sends('approve').length} pauseLog=${/验证码暂停约/.test(sim.text())}`);
    check('有界重试: required=1 failed=2 refresh=1 permits=0(未签发许可)',
      api.stats.captchaRequired === 1 && api.stats.captchaFailed === 2 && api.stats.refreshes === 1 && api.stats.permits === 0,
      JSON.stringify({ r: api.stats.captchaRequired, f: api.stats.captchaFailed, rf: api.stats.refreshes, p: api.stats.permits }));
    check('仅登录 1 次(同一会话内完成验证码重试)', api.stats.challenges === 1 && api.stats.sessions === 1, JSON.stringify({ c: api.stats.challenges, s: api.stats.sessions }));
    check('错误答案未写入日志', !sim.text().includes('ZZZZ'));
    const reqBefore = api.stats.requests.length;
    sim.world.advance(3);
    await sleep(2200);
    check('暂停期内后续区块不再请求许可 API', api.stats.requests.length === reqBefore && api.stats.permits === 0 && sim.v9Sends().length === 0,
      `requests ${reqBefore} -> ${api.stats.requests.length}`);
  } finally { await sim.stop(); }
  // 关闭唯一开关 CAPTCHA_AUTO_SOLVE=false: 不识别、不提交答案、不安装求解器 -> 有界暂停该账号
  const sim2 = new Sim('S30b');
  try {
    await sim2.addNode({});
    const api2 = await sim2.addPermitApi({ captcha: { mode: 'always', answer: 'AB12' } });
    sim2.addWallets(1);
    openRoom0(sim2.world, { count: 35, round: 1 });
    sim2.writeFiles({ CAPTCHA_AUTO_SOLVE: false, CAPTCHA_MAX_ATTEMPTS: 2, CAPTCHA_BACKOFF_MS: 100, CAPTCHA_PAUSE_MS: 60000 });
    sim2.start('run');
    check('关闭自动识别: 明确提示验证码兜底已禁用并暂停', await sim2.waitLog(/验证码兜底已禁用，实例已暂停/, 15000), sim2.lines.filter(l => /验证码/.test(l)).slice(-3).join(' | '));
    check('关闭自动识别: 暂停日志出现且零入场交易', /验证码暂停约/.test(sim2.text()) && sim2.v9Sends().length === 0 && sim2.world.stats.sends.filter(s => s.fn !== 'approve').length === 0);
    check('关闭自动识别: 未提交任何验证码答案(required=1 failed=0 permits=0)',
      api2.stats.captchaRequired === 1 && api2.stats.captchaFailed === 0 && api2.stats.permits === 0 && !api2.stats.requests.some(r => r.body && r.body.captchaAnswer !== undefined),
      JSON.stringify({ r: api2.stats.captchaRequired, f: api2.stats.captchaFailed, p: api2.stats.permits }));
    check('关闭自动识别: 不会创建/安装验证码求解器目录', !fs.existsSync(path.join(sim2.dir, 'captcha-solver')));
  } finally { await sim2.stop(); }
}, 90000);

// =====================================================================
// v1.11.0: 新功能场景
// =====================================================================
scenario('S31 V9 claimWin minFtsOut = max(协议下限 winClaimFloorFts, 路由报价×(1-滑点))', async () => {
  const sim = new Sim('S31');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    settledRound(sim.world, 0, 1, { winners: [w0.address] });
    sim.world.joined.add(lc(w0.address) + ':0:1');
    const FLOOR = ethers.parseUnits('50', 18);
    sim.world.v9ClaimFloor[0] = FLOOR;     // 协议下限(50 FTS) 高于路由报价(~20.7 FTS)
    sim.writeFiles();
    sim.start('run');
    const cw = await sim.waitSend(s => s.fn === 'claimWin', 20000, 'claimWin(floor)');
    check('claimWin 已上链', !!cw);
    check('协议下限高于路由报价时取协议下限 winClaimFloorFts(50 FTS)', !!cw && cw.args[2] === FLOOR.toString(), cw && cw.args[2]);
    check('领取日志 minFts 为协议下限', sim.text().includes(`minFts=${FLOOR}`), sim.lines.filter(l => /领取中奖/.test(l)).slice(0, 2).join(' | '));
    await sleep(800);
    check('中奖额度入账 10U', (sim.world.quota.get(lc(w0.address)) || 0n) === ethers.parseUnits('10', 18));
  } finally { await sim.stop(); }
}, 60000);

scenario('S32 FStar 子币自动领取: 未中奖返利 / 中奖 claimWin(minOut) / 超时退款 / 未参与不领 / 未结算不领 / 不重复', async () => {
  const sim = new Sim('S32');
  try {
    await sim.addNode({});
    const [wLoser, wWinner, wTimeout, wIdle] = sim.addWallets(4, { bnb: 1, usdt: 0, fts: 10 });
    // FStar 房间0: 轮次1 已开奖(state=2, 中奖者 wWinner, wLoser 未中奖); 轮次2 超时退款(state=3, wTimeout);
    //            轮次3 开放中(state=0, wLoser 参与但未结算 -> 不能领)
    sim.world.openFStarRound(0, { count: 12 });
    sim.world.settleFStar(0, 1, { state: 2, winners: [wWinner.address] });
    sim.world.fstarJoined.add(lc(wLoser.address) + ':0:1');
    sim.world.fstarJoined.add(lc(wWinner.address) + ':0:1');
    sim.world.openFStarRound(0, { count: 7 });
    sim.world.settleFStar(0, 2, { state: 3, winners: [] });
    sim.world.fstarJoined.add(lc(wTimeout.address) + ':0:2');
    sim.world.openFStarRound(0, { count: 2 });
    sim.world.fstarJoined.add(lc(wLoser.address) + ':0:3');
    sim.writeFiles({ FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0] });
    sim.start('run');
    const fstarClaimSends = () => sim.world.stats.sends.filter(s => (s.fn === 'claimRefundAndAirdrop' || s.fn === 'claimRefundOnly' || s.fn === 'claimWin') && lc(s.to) === lc(ADDR.FSTAR_QUEUE));
    const t0 = Date.now();
    while (Date.now() - t0 < 25000 && fstarClaimSends().length < 3) await sleep(200);
    await sleep(600);
    const sends = fstarClaimSends();
    check('共 3 笔 FStar 领取交易(4 个账号里只有 3 个该领)', sends.length === 3, JSON.stringify(sends.map(s => [s.fn, s.from.slice(0, 8), s.args[1]])));
    const loserTx = sends.find(s => s.from === lc(wLoser.address));
    check('state=2 未中奖: claimRefundAndAirdrop(0, 1)', !!loserTx && loserTx.fn === 'claimRefundAndAirdrop' && loserTx.args[0] === '0' && loserTx.args[1] === '1', loserTx && loserTx.fn + ':' + loserTx.args.join(','));
    const winnerTx = sends.find(s => s.from === lc(wWinner.address));
    const ticketFts = sim.world.fstarRooms[0].ticketFts;                        // 3 FTS
    const ftsIn = (ticketFts * sim.world.fstarBuybackBps) / 10000n;            // buybackBps=6000 -> 1.8 FTS
    const quoteOut = ftsIn * sim.world.fstarPrice;                             // 仿真报价 1 FTS = 50 FSTAR -> 90 FSTAR
    const expectMinOut = (quoteOut * 9700n) / 10000n;                          // 再减 3% 滑点 -> 87.3 FSTAR
    check('state=2 中奖: claimWin(0, 1, minOut=buybackBps→router 报价×97%)', !!winnerTx && winnerTx.fn === 'claimWin' && winnerTx.args[0] === '0' && winnerTx.args[1] === '1' && winnerTx.args[2] === expectMinOut.toString(),
      winnerTx && (winnerTx.args[2] + ' 期望 ' + expectMinOut));
    check('中奖领取日志含 minOut', sim.text().includes(`领取中奖奖励 轮次1(minOut=${expectMinOut})`), sim.lines.filter(l => /领取中奖/.test(l)).slice(0, 2).join(' | '));
    const timeoutTx = sends.find(s => s.from === lc(wTimeout.address));
    check('state=3 超时轮: claimRefundOnly(0, 2)', !!timeoutTx && timeoutTx.fn === 'claimRefundOnly' && timeoutTx.args[0] === '0' && timeoutTx.args[1] === '2', timeoutTx && timeoutTx.fn + ':' + timeoutTx.args.join(','));
    check('未参与账号不领(零交易)', !sends.some(s => s.from === lc(wIdle.address)));
    check('未结算(state=0)轮次不领', !sends.some(s => s.args[1] === '3'));
    check('FStar 返利/退款日志出现', /\[FStar·房间0\] 领取返利 轮次1\(state=2\)/.test(sim.text()) && /\[FStar·房间0\] 领取退款 轮次2\(state=3\)/.test(sim.text()), sim.lines.filter(l => /FStar·房间0/.test(l)).slice(0, 5).join(' | '));
    await sleep(500);
    const aLoser = sim.world.acct(wLoser.address), aWinner = sim.world.acct(wWinner.address), aTimeout = sim.world.acct(wTimeout.address), aIdle = sim.world.acct(wIdle.address);
    check('退款账目: 未中奖/超时账号各退回 3 FTS(10->13)', aLoser.fts === ethers.parseUnits('13', 18) && aTimeout.fts === ethers.parseUnits('13', 18), ethers.formatUnits(aLoser.fts, 18) + '/' + ethers.formatUnits(aTimeout.fts, 18));
    check('中奖账号: 门票不退, 收到 90 FSTAR 奖励', aWinner.fts === ethers.parseUnits('10', 18) && aWinner.fstar === quoteOut, ethers.formatUnits(aWinner.fstar, 18));
    check('未参与账号余额不变(10 FTS)', aIdle.fts === ethers.parseUnits('10', 18) && aIdle.fstar === 0n);
    check('未触碰 V9 母币队列(无 V9 交易)', sim.world.stats.sends.every(s => lc(s.to) !== lc(ADDR.QUEUE)));
    // 等下一个领取周期(CLAIM_INTERVAL_MS=5000 + 0~5s 抖动): 已领轮次不得重复发交易
    const before = fstarClaimSends().length;
    sim.world.advance(2);
    await sleep(11500);
    check('已领轮次不重复发交易(下一领取周期后仍为 3 笔)', fstarClaimSends().length === before, `before=${before} after=${fstarClaimSends().length}: ` + JSON.stringify(fstarClaimSends().map(s => [s.fn, s.from.slice(0, 8), s.args[1]])));
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
}, 90000);

scenario('S33 灵活资金决策 FTS 凑单: 子币门票不足从富余账号转 FTS -> 授权 -> 入场', async () => {
  const sim = new Sim('S33');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi();
    const [wA, wB] = sim.addWallets(2, { bnb: 1, usdt: 0, fts: 0 });
    sim.world.fund(wB.address, { fts: 100 });
    sim.world.openFStarRound(0, { count: 35 });
    sim.writeFiles({
      FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0],
      FLEX_DECISION: true, FLEX_FUND_AGGREGATION: true, FLEX_GAS_POOLING: false, FLEX_DONOR_KEEP_FTS: 0
    }, {
      rawWallets: {
        wallets: [
          { ADDRESS: wA.address, PRIVATE_KEY: wA.privateKey, REFERRER: ADDR.ZERO },
          // B 只是资金 donor(抢位区间设成永远不满足), 避免 B 自己也入场干扰账目
          { ADDRESS: wB.address, PRIVATE_KEY: wB.privateKey, REFERRER: ADDR.ZERO, SNIPE_MIN_COUNT: 500, SNIPE_MAX_COUNT: 600 }
        ]
      }
    });
    sim.start('run');
    check('A 缺 FTS 触发灵活决策凑单日志', await sim.waitLog(/\[灵活决策\] FTS 不足\(0\.0\)，从 .* 凑 3\.0 FTS/, 20000), sim.lines.filter(l => l.includes('灵活决策')).slice(0, 3).join(' | '));
    const tr = await sim.waitSend(s => s.fn === 'transfer' && s.from === lc(wB.address) && lc(s.to) === lc(ADDR.FSTAR_FTS) && lc(s.args[0]) === lc(wA.address), 15000, 'FTS flex transfer');
    check('从富余账号 B 转 FTS 给 A(数量=门票 3 FTS)', !!tr && tr.args[1] === ethers.parseUnits('3', 18).toString(), tr && tr.args[1]);
    const en = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.FSTAR_QUEUE) && s.from === lc(wA.address), 20000, 'FStar entry after FTS topup');
    check('FTS 凑单后 A 成功入场 FStar', !!en);
    const ap = sim.sends('approve').find(s => lc(s.to) === lc(ADDR.FSTAR_FTS) && lc(s.args[0]) === lc(ADDR.FSTAR_QUEUE) && s.from === lc(wA.address));
    check('A 的 FTS 授权为无限授权 MaxUint256', !!ap && ap.args[1] === MAX_UINT256.toString(), ap && ap.args[1]);
    await sleep(800);
    check('FTS 账目: A=0(收 3 付 3), B=97', sim.world.acct(wA.address).fts === 0n && sim.world.acct(wB.address).fts === ethers.parseUnits('97', 18),
      `A=${ethers.formatUnits(sim.world.acct(wA.address).fts, 18)} B=${ethers.formatUnits(sim.world.acct(wB.address).fts, 18)}`);
    check('B 因抢位条件不满足未入场', sim.world.stats.sends.filter(s => s.fn === 'enterQueueWithPermit' && s.from === lc(wB.address)).length === 0);
    check('FStar 许可正常签发(1 张)', api.stats.permits === 1 && api.stats.requests.every(r => r.path.startsWith('/api/fstar-permit')));
  } finally { await sim.stop(); }
}, 60000);

scenario('S34 V9 + FStar 同时开场并行处理(两路许可请求同时在飞, 不串行等待)', async () => {
  const sim = new Sim('S34');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi({ permitDelayMs: 900 });
    sim.addWallets(1, { bnb: 1, usdt: 1000, fts: 10 });
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.world.openFStarRound(0, { count: 35 });
    sim.writeFiles({ FSTAR_ENABLED: true, FSTAR_ROOMS: [0], ROOMS: [0] });
    sim.start('run');
    const enV9 = await sim.waitV9Send(25000);
    const enFs = await sim.waitFStarSend(25000);
    check('V9 入场成功', !!enV9);
    check('FStar 入场成功', !!enFs);
    check('V9 与 FStar 两路 /permit 请求同时在飞(peakConcurrentPermits>=2)', api.stats.peakConcurrentPermits >= 2, 'peak=' + api.stats.peakConcurrentPermits + ' permits=' + api.stats.permits);
    check('两路许可各签发 1 张(V9 + FStar 共 2 次 /permit)', api.stats.permits === 2, 'permits=' + api.stats.permits);
    check('两通道各自登录 1 次(挑战/会话互不覆盖)', api.stats.challenges === 2 && api.stats.sessions === 2 && api.stats.races === 0,
      JSON.stringify({ c: api.stats.challenges, s: api.stats.sessions, races: api.stats.races }));
    check('两条入场日志都出现', /V9 许可入场\(当前 35 人, 轮次 1\) 成功/.test(sim.text()) && /FStar 许可入场\(当前 35 人, 轮次 1\) 成功/.test(sim.text()),
      sim.lines.filter(l => /许可入场/.test(l)).slice(-4).join(' | '));
    check('两笔入场交易都已上链(账号 nonce 连续, 无撞号)', sim.v9Sends().length === 1 && sim.fstarSends().length === 1 && sim.world.stats.sends.filter(s => s.fn === 'enterQueueWithPermit').length === 2);
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S35 并发登录竞态(BAD_LOGIN_SIGNATURE)与会话过期(SESSION_EXPIRED)自愈', async () => {
  const sim = new Sim('S35');
  try {
    await sim.addNode({});
    const api = await sim.addPermitApi({ raceSessions: 2, expireSessionOnPermit: 1 });
    sim.addWallets(1);
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles();
    sim.start('run');
    const en = await sim.waitV9Send(25000);
    check('登录挑战被并发覆盖 2 次 + 会话过期 1 次后仍成功入场', !!en, sim.lines.slice(-8).join(' | '));
    check('故障注入全部命中: races=2 badLoginSignature=2 sessionExpired=1',
      api.stats.races === 2 && api.stats.badLoginSignature === 2 && api.stats.sessionExpired === 1,
      JSON.stringify({ races: api.stats.races, bad: api.stats.badLoginSignature, exp: api.stats.sessionExpired }));
    check('登录竞态换新挑战重试日志出现', /登录挑战被其它浏览器\/页面的并发登录覆盖或过期，换新挑战重试/.test(sim.text()), sim.lines.filter(l => /登录|挑战/.test(l)).slice(-4).join(' | '));
    check('会话过期重新认证日志出现', /会话过期，使用全新挑战重新认证后仅重试一次/.test(sim.text()));
    check('最终只签发并消费 1 张有效许可(permits=1)', api.stats.permits === 1 && sim.world.usedPermits.size === 1 && sim.v9Sends().length === 1,
      JSON.stringify({ permits: api.stats.permits, used: sim.world.usedPermits.size }));
    check('整个自愈过程只发出 1 笔入场交易', sim.world.stats.sends.filter(s => s.fn === 'enterQueueWithPermit').length === 1);
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S36 推荐人识别优先级: V9 referrerOfV2 -> FStar referralAdapter -> 官网绑定 API', async () => {
  const sim = new Sim('S36');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    const REF_API = ethers.Wallet.createRandom().address;
    const REF_ADAPTER = ethers.Wallet.createRandom().address;
    const REF_V9 = ethers.Wallet.createRandom().address;
    const REF_WRONG = ethers.Wallet.createRandom().address;
    const site = await sim.addSite({ bindings: {} });
    const [wV9, wAdapter, wApi, wNone] = sim.addWallets(4);
    sim.world.referrers.set(lc(wV9.address), REF_V9);
    // wAdapter: V9 队列 referrerOfV2 为 0, 仅 FStar referralAdapter.referrerOf 有值
    sim.world.adapterReferrers.set(lc(wAdapter.address), REF_ADAPTER);
    // wApi: 链上两处均为 0, 官网绑定 API 返回 REF_API
    site.setBinding(wApi.address, REF_API);
    // wV9 在官网绑定 API 里故意放一个不同推荐人: 验证链上优先于 API
    site.setBinding(wV9.address, REF_WRONG);
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles({ GAME_URL: site.url + '/dapp/game', MARKET_URL: site.url + '/dapp/market', SITE_DISCOVERY: false });
    sim.start('run');
    const t0 = Date.now();
    while (Date.now() - t0 < 25000 && sim.v9Sends().length < 4) await sleep(200);
    const by = addr => sim.v9Sends().find(s => s.from === lc(addr));
    check('4 个账号全部入场', sim.v9Sends().length === 4, 'sends=' + sim.v9Sends().length);
    check('链上 V9 referrerOfV2 优先(即使官网绑定 API 返回别的)', !!by(wV9.address) && by(wV9.address).referrer === lc(REF_V9), by(wV9.address) && by(wV9.address).referrer);
    check('V9 链上为 0 时回落到 FStar referralAdapter.referrerOf', !!by(wAdapter.address) && by(wAdapter.address).referrer === lc(REF_ADAPTER), by(wAdapter.address) && by(wAdapter.address).referrer);
    check('链上两处均为 0 时回落到官网绑定 API /api/game-stats/bindings/user/<addr>', !!by(wApi.address) && by(wApi.address).referrer === lc(REF_API), by(wApi.address) && by(wApi.address).referrer);
    check('无任何推荐人绑定 -> 零地址(正常入场)', !!by(wNone.address) && by(wNone.address).referrer === lc(ADDR.ZERO), by(wNone.address) && by(wNone.address).referrer);
    check('官网绑定 API 确实被查询(含 wApi 地址)', site.stats.requests.some(r => r.path.toLowerCase().includes(lc(wApi.address))), JSON.stringify(site.stats.requests.slice(0, 6)));
    check('推荐人自动识别成功日志出现(至少 3 个账号)', (sim.text().match(/推荐人自动识别成功/g) || []).length >= 3, sim.lines.filter(l => l.includes('推荐人')).slice(0, 5).join(' | '));
    check('无未捕获异常', !/未捕获异常|FATAL/.test(sim.text()));
  } finally { await sim.stop(); }
}, 60000);

scenario('S37 账户管理 wadmin: 增/删/清空/列表/账号级每日场次(0 场)/自动加密存储/Token 加密/旧版 v1 兼容', async () => {
  const sim = new Sim('S37');
  try {
    sim.writeFiles({}, { rawWallets: { wallets: [] } });
    const wA = ethers.Wallet.createRandom();
    const wB = ethers.Wallet.createRandom();
    const REF = ethers.Wallet.createRandom().address;
    // 1) add: 小写地址 / 无 0x 私钥 / 小写推荐人 -> 统一按 EIP-55 校验和保存
    let r = sim.wadmin(['add'], `${wA.privateKey.slice(2)}\n${wA.address.toLowerCase()}\n${REF.toLowerCase()}\n`);
    check('wadmin add 成功(exit 0)', r.code === 0, JSON.stringify({ code: r.code, out: r.out.slice(0, 200) }));
    r = sim.wadmin(['add'], `${wB.privateKey}\n${wB.address}\n\n`);
    check('wadmin add 第二个账号成功(空推荐人 -> 零地址)', r.code === 0, r.out.slice(0, 200));
    let wf = JSON.parse(fs.readFileSync(path.join(sim.dir, 'wallets.json'), 'utf8'));
    check('wallets.json 自动加密(v2)且不含明文私钥/地址', wf.encrypted === true && wf.auto === true && wf.v === 2 && !JSON.stringify(wf).includes(wA.privateKey.slice(2)) && !JSON.stringify(wf).toLowerCase().includes(wA.address.toLowerCase().slice(2)));
    check('secret.key 已生成', fs.existsSync(path.join(sim.dir, 'secret.key')));
    r = sim.wadmin(['count']);
    check('wadmin count = 2', r.code === 0 && r.stdout.trim() === '2', r.out.trim());
    r = sim.wadmin(['list']);
    let list = [];
    try { list = JSON.parse(r.stdout.trim().split('\n').pop()); } catch (e) { }
    check('wadmin list 返回 JSON: 地址规范为 EIP-55 校验和, 推荐人规范化', list.length === 2 && list[0].address === wA.address && list[0].referrer === ethers.getAddress(REF.toLowerCase()) && list[1].address === wB.address && list[1].referrer === ADDR.ZERO,
      JSON.stringify(list));
    r = sim.wadmin(['list-text']);
    check('wadmin list-text 展示账号/推荐人/每日场次(默认跟随全局)', r.code === 0 && r.stdout.includes(wA.address) && /每日场次 跟随全局/.test(r.stdout), r.out.slice(0, 300));
    // 2) 异常输入可读错误 + 退出码(向导据此给出具体失败原因, 不再只有笼统的"写入失败")
    r = sim.wadmin(['add'], `${wA.privateKey}\n${wA.address}\n${ADDR.ZERO}\n`);
    check('重复地址被拒绝: exit 2 + 明确提示"该地址已在列表中"', r.code === 2 && /该地址已在列表中/.test(r.out), JSON.stringify({ code: r.code, out: r.out.slice(0, 120) }));
    r = sim.wadmin(['add'], `${wB.privateKey}\n${wA.address}\n\n`);
    check('私钥与地址不匹配被拒绝: exit 3 + 实际地址提示', r.code === 3 && /私钥与地址不匹配/.test(r.out) && r.out.includes(wB.address), JSON.stringify({ code: r.code, out: r.out.slice(0, 160) }));
    r = sim.wadmin(['add'], `not-a-key\n${wA.address}\n\n`);
    check('私钥格式错误: exit 4', r.code === 4 && /私钥格式错误/.test(r.out), JSON.stringify({ code: r.code, out: r.out.slice(0, 120) }));
    r = sim.wadmin(['count']);
    check('失败的 add 不改变账号数(仍为 2)', r.stdout.trim() === '2');
    // 3) 账号级每日场次(含 0 场 = 不允许入场)
    r = sim.wadmin(['limit', '0', '0']);
    check('limit 0 0: 成功', r.code === 0, r.out);
    r = sim.wadmin(['list']);
    list = JSON.parse(r.stdout.trim().split('\n').pop());
    check('账号0: DAILY_ENTRY_LIMIT_ENABLED=true, DAILY_ENTRY_LIMIT=0(0 场=不允许入场)', list[0].dailyLimitEnabled === true && list[0].dailyLimit === 0, JSON.stringify(list[0]));
    r = sim.wadmin(['list-text']);
    check('list-text 显示 "每日场次 0 场"', /每日场次 0 场/.test(r.stdout), r.stdout.slice(0, 200));
    r = sim.wadmin(['limit', '1', '7']);
    r = sim.wadmin(['list']);
    list = JSON.parse(r.stdout.trim().split('\n').pop());
    check('账号1: 可设为 7 场', list[1].dailyLimitEnabled === true && list[1].dailyLimit === 7, JSON.stringify(list[1]));
    r = sim.wadmin(['limit', '1', 'off']);
    r = sim.wadmin(['list']);
    list = JSON.parse(r.stdout.trim().split('\n').pop());
    check('账号1: off -> 关闭限制(false, 数值清除)', list[1].dailyLimitEnabled === false && list[1].dailyLimit === undefined, JSON.stringify(list[1]));
    r = sim.wadmin(['limit', '0', 'abc']);
    check('limit 非法参数被拒绝 exit 2', r.code === 2, JSON.stringify({ code: r.code, out: r.out.slice(0, 120) }));
    // 4) del 单个删除 / clear 清空
    r = sim.wadmin(['del', '0']);
    check('wadmin del 0 删除单个账号并输出被删地址', r.code === 0 && r.stdout.trim() === wA.address, r.out.trim());
    r = sim.wadmin(['count']);
    check('删除后剩余 1 个账号', r.stdout.trim() === '1');
    r = sim.wadmin(['list']);
    list = JSON.parse(r.stdout.trim().split('\n').pop());
    check('剩余账号为原第二个账号', list.length === 1 && list[0].address === wB.address, JSON.stringify(list));
    r = sim.wadmin(['del', '5']);
    check('del 越界索引被拒绝 exit 2', r.code === 2, JSON.stringify({ code: r.code }));
    r = sim.wadmin(['clear']);
    r = sim.wadmin(['count']);
    check('wadmin clear 清空全部账号(count=0)', r.code === 0 && r.stdout.trim() === '0', r.out.trim());
    r = sim.wadmin(['list-text']);
    check('空列表提示 (还没有账号)', /还没有账号/.test(r.stdout), r.stdout);
    // 5) GitHub 更新 Token 加密存储(ftssec1) + 不回显
    const cfgFile = path.join(sim.dir, 'config.json');
    const cfgObj = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    cfgObj.UPDATE_TOKEN = 'ghp_legacy_plaintext_token_1234567890';
    fs.writeFileSync(cfgFile, JSON.stringify(cfgObj, null, 2));
    r = sim.wadmin(['token-status']);
    check('旧版明文 UPDATE_TOKEN 仍识别为已配置', r.stdout.trim() === 'configured', r.out);
    const NEWTOK = 'github_pat_SIM_new_token_abcdefghijklmnop';
    r = sim.wadmin(['set-update-token'], NEWTOK + '\n');
    check('set-update-token 成功 exit 0', r.code === 0, r.out);
    const rawCfg = fs.readFileSync(cfgFile, 'utf8');
    const cfgAfter = JSON.parse(rawCfg);
    check('Token 加密保存为 UPDATE_TOKEN_ENC(ftssec1:...), 不再有明文 UPDATE_TOKEN', typeof cfgAfter.UPDATE_TOKEN_ENC === 'string' && cfgAfter.UPDATE_TOKEN_ENC.startsWith('ftssec1:') && cfgAfter.UPDATE_TOKEN === undefined && !rawCfg.includes(NEWTOK));
    r = sim.wadmin(['get-update-token']);
    check('get-update-token 用 secret.key 自动解密还原原文', r.code === 0 && r.stdout.trim() === NEWTOK, r.out.slice(0, 100));
    r = sim.wadmin(['token-status']);
    check('token-status = configured', r.stdout.trim() === 'configured');
    const keyBak = fs.readFileSync(path.join(sim.dir, 'secret.key'), 'utf8');
    fs.rmSync(path.join(sim.dir, 'secret.key'));
    r = sim.wadmin(['get-update-token']);
    check('缺少 secret.key 时解密返回空(不崩溃不泄露)', r.code === 0 && r.stdout.trim() === '', JSON.stringify(r.out));
    fs.writeFileSync(path.join(sim.dir, 'secret.key'), keyBak);
    r = sim.wadmin(['set-update-token'], '');
    const cfgCleared = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    check('空输入清除 Token: UPDATE_TOKEN_ENC 与 UPDATE_TOKEN 均删除', cfgCleared.UPDATE_TOKEN_ENC === undefined && cfgCleared.UPDATE_TOKEN === undefined, JSON.stringify(Object.keys(cfgCleared)));
    r = sim.wadmin(['token-status']);
    check('清除后 token-status 为空', r.stdout.trim() === '');
    // 6) 旧版 v1 钱包加密 + 忘记密码: 明确提示/可迁移/clear 无需解密仍能重录
    fs.writeFileSync(path.join(sim.dir, 'wallets.json'), JSON.stringify(encryptLegacyV1({ wallets: [{ ADDRESS: wA.address, PRIVATE_KEY: wA.privateKey, REFERRER: ADDR.ZERO }] }, 'legacy-pwd-999'), null, 2));
    fs.rmSync(path.join(sim.dir, 'secret.key'));   // 模拟旧版环境(还没有 secret.key)
    r = sim.wadmin(['count'], '', { FTS_WALLET_PASSWORD: '' });
    check('旧版 v1 文件无旧密码: 明确提示设置一次 FTS_WALLET_PASSWORD(不索要密码不卡死)', r.code === 1 && /旧版密码加密/.test(r.out) && /FTS_WALLET_PASSWORD/.test(r.out), JSON.stringify({ code: r.code, out: r.out.slice(0, 160) }));
    r = sim.wadmin(['count'], '', { FTS_WALLET_PASSWORD: 'legacy-pwd-999' });
    check('旧版 v1 文件 + 旧密码环境变量: 可正常读取(count=1)', r.code === 0 && r.stdout.trim() === '1', JSON.stringify({ code: r.code, out: r.out.slice(0, 160) }));
    r = sim.wadmin(['clear'], '', { FTS_WALLET_PASSWORD: '' });
    check('旧版 v1 文件忘记密码: clear 无需解密即可清空重录(exit 0)', r.code === 0, JSON.stringify({ code: r.code, out: r.out.slice(0, 160) }));
    r = sim.wadmin(['count']);
    check('clear 后已是 v2 自动加密且 count=0(重新生成 secret.key)', r.code === 0 && r.stdout.trim() === '0' && fs.existsSync(path.join(sim.dir, 'secret.key')) && JSON.parse(fs.readFileSync(path.join(sim.dir, 'wallets.json'), 'utf8')).auto === true, r.out.slice(0, 160));
  } finally { await sim.stop(); }
}, 90000);

// ---------------- 主入口 ----------------
(async () => {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  const v9Only = args.includes('--v9');
  const V9_SCENARIOS = new Set(['S23', 'S24', 'S25', 'S26', 'S27', 'S28', 'S29', 'S30']);
  const selected = scenarios.filter(s => {
    const id = s.name.split(' ')[0];
    if (only && id !== only) return false;
    if (v9Only && !V9_SCENARIOS.has(id)) return false;
    return true;
  });
  if (args.includes('--list')) { selected.forEach(s => console.log(s.name)); return; }
  console.log('===== FTS-Queue-Bot 模拟链场景测试 (' + selected.length + ' 个场景) =====\n');
  const t00 = Date.now();
  for (const s of selected) {
    console.log('▶ ' + s.name);
    let timer = null;
    try {
      await Promise.race([
        s.fn(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('场景超时 ' + s.timeout + 'ms')), s.timeout); })
      ]);
    } catch (e) {
      bad(s.name + ' 异常', String(e && e.message || e));
    } finally { if (timer) clearTimeout(timer); }
    console.log('');
  }
  console.log('========================================');
  console.log(`用时 ${Math.round((Date.now() - t00) / 1000)}s | ✅ ${PASS} 项通过 | ❌ ${FAIL} 项失败`);
  if (failures.length) { console.log('失败清单:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(FAIL === 0 ? 0 : 1);
})();
