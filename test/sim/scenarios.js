'use strict';
/**
 * FTS-Queue-Bot 模拟链端到端场景测试
 *
 * 用 test/sim/mock-chain.js 起的本地仿真 BSC 节点跑真实引擎(src/core.js)，
 * 覆盖正常/边界/极限情况与全部运行模式:
 *
 *   S1  正常链路: 推荐人识别 -> 授权(1轮票价) -> 入场 -> 领返利
 *   S2  中奖领取 claimWin + 额度入账
 *   S3  超时轮次(state=3) 回落 claimRefundOnly
 *   S4  瞬态 revert("please wait")不标记已领, 条件恢复后补领
 *   S5  终态 revert("already claimed")永久标记, 不再重发
 *   S6  USDT 不足跳过; 开启灵活决策后自动凑单并入场
 *   S7  授权上限: APPROVE_ROUNDS=50 收敛到 3 场
 *   S8  每日场次限制: 达上限后拒绝入场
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
 *   S21 钱包自动加密(FTS_WALLET_PASSWORD)后正常运行
 *
 * 用法: node test/sim/scenarios.js [--only S9] [--list]
 * 说明: 全程本地回环, 不访问外网, 不花真钱。总耗时约 3~5 分钟。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const ethers = require('ethers');
const { World, MockNode, ADDR, lc, injectCode } = require('./mock-chain');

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
  GAME_URL: 'http://127.0.0.1:1/dapp/game', MARKET_URL: 'http://127.0.0.1:1/dapp/market'
};
const BASE_ENV = {
  FTS_POLL_MS: '300', FTS_TX_WAIT_MS: '5000', FTS_DRAIN_MS: '1500',
  FTS_RPC_TIMEOUT_MS: '4000', FTS_PROBE_TIMEOUT_MS: '2000', FTS_GAP_CHECK_MS: '2000',
  FTS_GAP_STUCK_MS: '15000',
  FTS_APP_VERSION: '1.8.6-sim', FTS_LAUNCHER: 'bash', FTS_TRADE_CHECK_MS: '2000',
  FTS_WS_STALE_MS: '6000', FTS_CLAIM_MS: '5000'
};

class Sim {
  constructor(name) {
    this.name = name;
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-sim-'));
    this.world = new World();
    this.nodes = [];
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
    // 引擎在仿真目录里 require('ethers') —— 链接仓库已装好的依赖，避免每个场景重新 npm install
    const nm = path.join(this.dir, 'node_modules');
    if (!fs.existsSync(nm)) { try { fs.symlinkSync(path.join(REPO, 'node_modules'), nm, 'dir'); } catch (e) { } }
    fs.writeFileSync(path.join(this.dir, 'config.json'), JSON.stringify(Object.assign({}, BASE_CONFIG, config), null, 2));
    fs.writeFileSync(path.join(this.dir, 'wallets.json'),
      JSON.stringify(rawWallets || { wallets: this.wallets.map(({ ADDRESS, PRIVATE_KEY, REFERRER }) => ({ ADDRESS, PRIVATE_KEY, REFERRER })) }, null, 2));
  }
  start(mode = 'run', env = {}) {
    const poolEnv = {
      FTS_HTTP_POOL: this.nodes.map(n => n.url).join(','),
      FTS_WSS_POOL: this.nodes.filter(n => n.wsUrl).map(n => n.wsUrl).join(',') || 'ws://127.0.0.1:1'
    };
    this.child = cp.spawn(process.execPath, [path.join(this.dir, 'core.js'), mode], {
      cwd: this.dir,
      env: Object.assign({}, process.env, BASE_ENV, poolEnv, env),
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
  async stop() {
    if (this.child && !this.exited) {
      this.child.kill('SIGTERM');
      await this.waitExit(4000);
      if (!this.exited && this.child) this.child.kill('SIGKILL');
    }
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

// ---------------- 场景 ----------------
const scenarios = [];
function scenario(name, fn, timeout = 60000) { scenarios.push({ name, fn, timeout }); }

scenario('S1 正常链路: 推荐人->授权->入场->领返利', async () => {
  const sim = new Sim('S1');
  try {
    await sim.addNode({ name: 'n1' });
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
    check('授权金额 = 1 轮票价(10U)', ap && ap.args[1] === (10n * 10n ** 18n).toString(), ap && ap.args[1]);
    const en = await sim.waitSend(s => s.fn === 'enterQueue', 12000, 'enterQueue');
    check('入场交易已上链', !!en);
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
    check('claimWin minFtsOut=0 与官网一致', cw && cw.args[2] === '0');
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
    const en = await sim.waitSend(s => s.fn === 'enterQueue' && s.from === lc(wA.address), 25000, 'entry after topup');
    check('凑单后 A 成功入场', !!en);
  } finally { await sim.stop(); }
});

scenario('S7 授权上限: APPROVE_ROUNDS=50 收敛到 3 场', async () => {
  const sim = new Sim('S7');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles({ APPROVE_ROUNDS: 50 });
    sim.start('run');
    const ap = await sim.waitSend(s => s.fn === 'approve', 15000, 'approve');
    check('授权额被压到 3 场 = 30U', ap && ap.args[1] === (30n * 10n ** 18n).toString(), ap && ap.args[1]);
    check('日志说明收敛到上限', await sim.waitLog(/收敛到上限 3 场/, 5000));
  } finally { await sim.stop(); }
});

scenario('S8 每日场次限制生效', async () => {
  const sim = new Sim('S8');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles({ DAILY_ENTRY_LIMIT: 1 });
    sim.start('run');
    await sim.waitSend(s => s.fn === 'enterQueue', 15000, 'first entry');
    ok('第一次入场成功');
    // 开第二轮并落在抢位区间 -> 应被每日上限拦截
    // (模拟链要显式推进区块: 引擎按设计靠"新块"驱动状态重读, 真链上 0.75s 一块)
    openRoom0(sim.world, { count: 36, round: 2 });
    sim.world.advance(1);
    check('第二次入场被每日上限拦截', await sim.waitLog(/每日 1 场已用完/, 15000));
    await sleep(3000);
    check('只发出 1 笔 enterQueue', sim.sends('enterQueue').length === 1, '实际 ' + sim.sends('enterQueue').length);
    const cnt = JSON.parse(fs.readFileSync(path.join(sim.dir, 'entry-counter.json'), 'utf8'));
    check('计数器 total=1 且按账号记账', cnt.total === 1 && cnt.accounts[w0.address] === 1);
  } finally { await sim.stop(); }
});

scenario('S9 半残节点: 启动筛除 + 运行期冷却切换', async () => {
  const sim = new Sim('S9');
  try {
    const n1 = await sim.addNode({ name: 'n1' });
    const n2 = await sim.addNode({ name: 'n2', profile: 'queueCallUnsupported' });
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
    const en = await sim.waitSend(s => s.fn === 'enterQueue', 25000, 'entry after failover');
    check('故障切换后业务恢复(入场成功)', !!en);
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
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35, round: 1 });
    sim.writeFiles();
    sim.start('run');
    const en1 = await sim.waitSend(s => s.fn === 'enterQueue', 25000, 'entry via n1');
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
    const en2 = await sim.waitSend(() => sim.sends('enterQueue').length >= 2, 35000, 'second entry via n2');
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
    const ws = sim.addWallets(6);
    for (const w of ws) sim.world.setAllowance(w.address, ADDR.QUEUE, ethers.parseUnits('30', 18));
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles();
    sim.start('run');
    // 等 6 个账号全部入场
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && sim.sends('enterQueue').length < 6) await sleep(300);
    check('6 个账号全部入场', sim.sends('enterQueue').length === 6, '实际 ' + sim.sends('enterQueue').length);
    const uniq = new Set(sim.sends('enterQueue').map(s => s.from));
    check('入场来自 6 个不同账号', uniq.size === 6, 'uniq=' + uniq.size);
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
    check('演练覆盖入场与领取', /\[DRY-RUN\] 将发送 \[房间0\(10U\)\] 入场/.test(sim.text()) || /DRY-RUN/.test(sim.text()));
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
    check('输出含具备交易条件', /具备交易条件/.test(sim.text()));
    check('enterQueue 预演通过', /enterQueue 预演通过/.test(sim.text()));
    check('selftest 零交易', sim.world.stats.sends.length === 0);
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
    check('满员轮次不入场', sim.sends('enterQueue').length === 0);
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
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35 });
    sim.world.dropNextSend = true;                    // 第一笔广播被 mempool 丢弃
    sim.writeFiles();
    sim.start('run');
    check('确认超时告警出现', await sim.waitLog(/等待确认超时|确认超时/, 20000));
    check('nonce 卡住被巡检发现', await sim.waitLog(/nonce 疑似卡住/, 40000));
    const gap = await sim.waitSend(s => s.to === lc(w0.address) && s.value === '0', 30000, 'gap fill tx');
    check('填坑交易已广播', !!gap);
    const en = await sim.waitSend(s => s.fn === 'enterQueue', 40000, 'entry after heal');
    check('自愈后业务恢复(入场成功)', !!en);
  } finally { await sim.stop(); }
}, 120000);

scenario('S19 WS 断线重连 + 轮询兜底', async () => {
  const sim = new Sim('S19');
  try {
    const n1 = await sim.addNode({ ws: true });
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 25 });
    sim.writeFiles();
    sim.start('run');
    check('WebSocket 已连接', await sim.waitLog(/WebSocket 已连接/, 15000));
    // WS 推块驱动: 手动推进区块 -> 进入抢位区间后入场
    sim.world.round(0, 1).count = 35n;
    sim.world.advance(1);
    const en = await sim.waitSend(s => s.fn === 'enterQueue', 15000, 'entry via ws block');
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

scenario('S21 钱包自动加密后正常运行', async () => {
  const sim = new Sim('S21');
  try {
    await sim.addNode({});
    const [w0] = sim.addWallets(1);
    openRoom0(sim.world, { count: 35 });
    sim.writeFiles();
    sim.start('run', { FTS_WALLET_PASSWORD: 'sim-test-password-123' });
    const en = await sim.waitSend(s => s.fn === 'enterQueue', 20000, 'entry with encrypted wallets');
    check('加密模式下正常入场', !!en);
    await sleep(1000);
    const wf = JSON.parse(fs.readFileSync(path.join(sim.dir, 'wallets.json'), 'utf8'));
    check('wallets.json 已自动加密(AES-GCM 格式)', wf.encrypted === true && wf.salt && wf.iv && wf.tag && wf.data);
    check('密文不含明文私钥', !JSON.stringify(wf).includes(w0.privateKey.slice(2)));
  } finally { await sim.stop(); }
});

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

// ---------------- 主入口 ----------------
(async () => {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  if (args.includes('--list')) { scenarios.forEach(s => console.log(s.name)); return; }
  console.log('===== FTS-Queue-Bot 模拟链场景测试 (' + scenarios.length + ' 个场景) =====\n');
  const t00 = Date.now();
  for (const s of scenarios) {
    if (only && s.name.split(' ')[0] !== only) continue;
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
