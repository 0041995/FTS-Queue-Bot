'use strict';
/**
 * 模拟 BSC 链节点 (JSON-RPC over HTTP + WebSocket) + 模拟官方许可 API
 *
 * 为 FTS-Queue-Bot 提供端到端仿真环境：实现 core.js 用到的全部 RPC 方法，
 * 内置 Fatris 合约族的状态机（V9 主队列 / FStar 子币队列 / FTS 代币 / USDT / 矿机金库 / 市场 / DEX pair），支持:
 *   - 按函数级的业务 revert（已满/已领取/未结算/非中奖者/授权不足/许可无效/许可重放…）
 *   - 故障注入 profile: 半残节点(队列 eth_call 不支持) / 429 限流 / 黑洞超时 / 丢交易
 *   - 并发在飞计数(验证每节点闸门) 与交易流水(验证发了什么交易)
 *   - 区块推进 + WS newHeads 推送
 *   - MockPermitApi: 与生产一致的 /challenge → personal_sign → /session → /permit → /captcha/refresh
 *     四层许可链（V9 与 FStar 各一套），许可签名由世界内的模拟后端私钥签发，链上合约按签名校验
 *
 * 合约地址使用与官网一致的真实地址（core 默认值即指向它们）。
 * v1.10.0: 主队列 ADDR.QUEUE 改为官网 V9 地址 0xABD0…；旧 V8 队列保留为 ADDR.QUEUE_V8。
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const {
  Interface, AbiCoder, Wallet, Transaction, id, formatUnits, parseUnits, parseEther, getAddress,
  solidityPackedKeccak256, getBytes, verifyMessage
} = require('ethers');

// ---------- 与官网/ core.js 一致的地址 ----------
const ADDR = {
  QUEUE: '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E',       // V9 主队列(官网 VITE_P2_QUEUE)
  QUEUE_V8: '0xe2E751cF79A5Ce03fED12Abf15acFA7383E296bF',    // 旧 V8 队列(仅历史只读)
  RISK_V9: '0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb',
  VERIFIER_V9: '0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942',
  // v1.13.0: 官方 FStar 新队列(VITE_LOTTERY_QUEUE)；旧队列 0x2DC7… 已停用(VITE_LEGACY_LOTTERY_QUEUES)
  FSTAR_QUEUE: '0xDAaC64BCa20392279530D0f484185ea4E720a744',
  FSTAR_QUEUE_LEGACY: '0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1',
  FSTAR_TOKEN: '0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71', // FSTAR 奖励代币(只用地址占位)
  FSTAR_FTS: '0xe27023ef180541ce8dce4f507c7914b1f59fd96c',   // FStar 门票 = 母币 FTS
  FSTAR_RISK: '0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090',
  FSTAR_VERIFIER: '0x8f20Ad9877E696e6637e64C9c6EE02768472307D',
  USDT: '0x55d398326f99059fF775485246999027B3197955',
  LEGACY_QUEUE: '0x94DbcCFC460FA428755F0392ff282B83696B277d', // 老队列/矿机组装
  MINING_V8: '0xeC388916991332C71548E9911A73802f0F459EC5',
  LEGACY_MINING: '0xa710e7e87efc10dc4d9d22dc6446c66f0897d868',
  MARKET: '0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075',
  PAIR: '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3',
  TOKEN: '0xe27023ef180541ce8dce4f507c7914b1f59fd96c',
  // v1.11.0: PancakeSwap V2 Router(官网 claimWin 最小输出报价 getAmountsOut) + FStar 推荐关系适配器
  ROUTER: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
  FSTAR_ADAPTER: '0x61773098E9aF2e1a979bF30eCf83dB2915BC48c6',
  // v1.14.0: 矿机/仓位金库(与 core.js 默认值一致；2026-12-26 官网 bundle 核对)
  V9_POSITION_VAULT: '0x5eA94E38D6ea83AC95871990052Edb91126c50bc',
  V9_GAME_LOCK_V7: '0x2bb05FAD64c64d827051Cdf863E5f3cFeB8aA4d3',
  V9_LEGACY_GAME_LOCK_V7: '0x8f25C66c047E76b3567B917dA0Dad5B6a512073B',
  FSTAR_POSITION_VAULT: '0x747988547359E82e1D4F4c1800625f52F1bFa999',
  FSTAR_MINING_VAULT: '0x1690449c616d6cB66dbcA558553551d020572A4b',
  FSTAR_PAIR: '0x15aec9d0803be8205585B072E2cE5026730753D8',
  ZERO: '0x0000000000000000000000000000000000000000'
};

// 旧 V8 队列/老队列用 ABI（无许可）
const QUEUE_ABI = [
  'function currentRound(uint8 room) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function enterQueue(uint8 room, address referrer)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
  'function claimRefundOnly(uint8 room, uint256 roundIndex)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)',
  'function formLP(uint8 room)',
  'function pendingQuotaUsd(address) view returns (uint256)',
  'function quotaMigrated(address) view returns (bool)',
  'function roomCount() view returns (uint8)',
  'function referrerOfV2(address) view returns (address)'
];
// V9 主队列 ABI（与官网 bundle 一致：enterQueueWithPermit 4 参数，含 referrer）
const V9_QUEUE_ABI = [
  'function currentRound(uint8 room) view returns (uint256)',
  'function expectedRound(uint8 room) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function enterQueue(uint8 room, address referrer)',
  'function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
  'function claimRefundOnly(uint8 room, uint256 roundIndex)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)',
  'function formLP(uint8 room)',
  'function pendingQuotaUsd(address) view returns (uint256)',
  'function quotaMigrated(address) view returns (bool)',
  'function roomCount() view returns (uint8)',
  'function referrerOfV2(address) view returns (address)',
  // v1.11.0: claimWin 最小输出(协议下限 + 路由报价)
  'function winClaimFloorFts(uint8 room) view returns (uint256)',
  'function router() view returns (address)'
];
// FStar 子币队列 ABI（官网 /fstar/ bundle：enterQueueWithPermit 3 参数，无 referrer）
const FSTAR_QUEUE_ABI = [
  'function expectedRound(uint8 room) view returns (uint256)',
  'function roundCount(uint8 room) view returns (uint256)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketFts, uint256 maxCapacity, uint8 winnerCount, uint256 loserAirdropUsd, uint256 winQuotaFts, uint256 activateQuotaFts, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function getRoundInfo(uint8 room, uint256 roundId) view returns (uint8 state, uint256 entryCount, uint256 startTime, uint256 vrfRequestId, uint256 winnerClaimDeadline, address[] winners)',
  'function roundsRemainingToday(uint8 room) view returns (uint16)',
  'function effectiveDailyRoundLimit(uint8 room) view returns (uint16)',
  'function getUserRoundStatus(uint8 room, uint256 roundId, address user) view returns (bool joined, bool isWinner, bool refundClaimed, bool winClaimed)',
  'function enterQueueWithPermit(uint8 room, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function claimRefundOnly(uint8 room, uint256 roundId)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundId)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFstarBought)',
  // v1.11.0: claimWin 最小输出(官网同款: buybackBps → router.getAmountsOut(FTS→FSTAR) 减滑点)
  'function buybackBps() view returns (uint256)',
  'function router() view returns (address)'
];
const ROUTER_ABI = ['function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)'];
const REFERRAL_ADAPTER_ABI = [
  'function referrerOf(address user) view returns (address)',
  'function directCountOf(address user) view returns (uint256)'
];
const RISK_ABI = ['function circuitTripped() view returns (bool)'];
const USDT_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
];
const MINING_V8_ABI = [
  'function pendingOf(address) view returns (uint256)',
  'function trancheCount(address) view returns (uint256)',
  'function claim() returns (uint256)',
  'function machineOf(address) view returns ((uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool done)[] list, bool isActive)'
];
const MINING_LEGACY_ABI = [
  'function pendingReward(address) view returns (uint256)',
  'function claim() returns (uint256)'
];
const MARKET_ABI = [
  'function fts() view returns (address)',
  'function usdt() view returns (address)',
  'function pair() view returns (address)',
  'function poolPrice() view returns (uint256)',
  'function nextOrderId() view returns (uint256)',
  'function orders(uint256) view returns (address seller, uint256 ftsAmount, uint256 totalPriceU, uint256 createdAt, uint8 status, uint256 feeBps)',
  'function fillOrder(uint256 orderId)',
  'function createOrder(uint256 ftsAmount, uint256 totalPriceU) returns (uint256)',
  'function cancelOrder(uint256 orderId)'
];
const PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function totalSupply() view returns (uint256)'
];
// ---- v1.14.0: 矿机相关合约 ABI(与 core.js 一致) ----
const V9_POSITION_VAULT_ABI = [
  'function activePositionCount(address) view returns (uint256)',
  'function activePositionIdsOf(address, uint256) view returns (uint256)',
  'function positionIdsOf(address, uint256) view returns (uint256)',
  'function positions(uint256) view returns (address account, uint256 lpAmount, uint256 initialUsdtLeg, uint256 initialFtsLeg, uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool machineDone, bool lockActive, uint8 source, address offeredTo, uint256 transferCount)',
  'function pendingPosition(uint256) view returns (uint256)',
  'function claimPosition(uint256)',
  'function claimAllPositions()',
  'function withdrawPosition(uint256 id, uint256 minUsdt, uint256 minFts)'
];
const FSTAR_POSITION_VAULT_ABI = [
  'function activePositionCount(address) view returns (uint256)',
  'function userPositionIds(address, uint256) view returns (uint256)',
  'function positions(uint256) view returns (uint256 id, address owner, uint256 room, uint256 lpAmount, uint256 initialFtsLeg, uint256 initialFstarLeg, uint256 totalQuotaUsd, uint256 releasedUsd, uint256 totalClaimedFstar, uint256 startDay, uint256 claimedDays, bool machineDone, bool lockActive)',
  'function pendingPositionReward(uint256) view returns (uint256 pendingUsd, uint256 estimatedFstar, uint256 claimableDaysCount)',
  'function claimPosition(uint256)',
  'function claimAllPositions()',
  'function withdrawPosition(uint256 id, uint256 minFtsOut, uint256 minFstarOut)'
];
const GAME_LOCK_V7_ABI = [
  'function gameLockOf(address) view returns (uint256 lpAmount, uint256 usdtLeg, uint256 ftsLeg, bool active)',
  'function withdrawGameLP()'
];
const FSTAR_MINING_VAULT_ABI = [
  'function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)',
  'function pendingOf(address) view returns (uint256)'
];
const LEGACY_MACHINE_ABI = [
  'function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)'
];

const IF = {
  queue: new Interface(QUEUE_ABI),
  v9queue: new Interface(V9_QUEUE_ABI),
  fstarQueue: new Interface(FSTAR_QUEUE_ABI),
  risk: new Interface(RISK_ABI),
  usdt: new Interface(USDT_ABI),
  miningV8: new Interface(MINING_V8_ABI),
  miningLegacy: new Interface(MINING_LEGACY_ABI),
  market: new Interface(MARKET_ABI),
  pair: new Interface(PAIR_ABI),
  router: new Interface(ROUTER_ABI),
  adapter: new Interface(REFERRAL_ADAPTER_ABI),
  v9PositionVault: new Interface(V9_POSITION_VAULT_ABI),
  fstarPositionVault: new Interface(FSTAR_POSITION_VAULT_ABI),
  gameLockV7: new Interface(GAME_LOCK_V7_ABI),
  fstarMiningVault: new Interface(FSTAR_MINING_VAULT_ABI),
  legacyMachine: new Interface(LEGACY_MACHINE_ABI)
};
const coder = AbiCoder.defaultAbiCoder();
const lc = a => String(a).toLowerCase();
const hex = n => '0x' + BigInt(n).toString(16);
const revertData = msg => '0x08c379a0' + coder.encode(['string'], [msg]).slice(2);

// 假字节码: 把接口全部 selector 拼进去，让 probe.js 的"字节码含 selector"探测能命中
const fakeCode = iface => '0x60806040' + iface.fragments.filter(f => f.type === 'function').map(f => f.selector.slice(2)).join('');
const CODE = {
  [lc(ADDR.QUEUE)]: fakeCode(IF.v9queue),
  [lc(ADDR.QUEUE_V8)]: fakeCode(IF.queue),
  [lc(ADDR.RISK_V9)]: fakeCode(IF.risk),
  [lc(ADDR.FSTAR_QUEUE)]: fakeCode(IF.fstarQueue),
  [lc(ADDR.FSTAR_RISK)]: fakeCode(IF.risk),
  [lc(ADDR.USDT)]: fakeCode(IF.usdt),
  [lc(ADDR.LEGACY_QUEUE)]: fakeCode(IF.queue),
  [lc(ADDR.MINING_V8)]: fakeCode(IF.miningV8),
  [lc(ADDR.LEGACY_MINING)]: fakeCode(IF.miningLegacy),
  [lc(ADDR.MARKET)]: fakeCode(IF.market),
  [lc(ADDR.PAIR)]: fakeCode(IF.pair),
  [lc(ADDR.TOKEN)]: fakeCode(IF.usdt),
  [lc(ADDR.FSTAR_TOKEN)]: fakeCode(IF.usdt),
  [lc(ADDR.ROUTER)]: fakeCode(IF.router),
  [lc(ADDR.FSTAR_ADAPTER)]: fakeCode(IF.adapter),
  [lc(ADDR.V9_POSITION_VAULT)]: fakeCode(IF.v9PositionVault),
  [lc(ADDR.V9_GAME_LOCK_V7)]: fakeCode(IF.gameLockV7),
  [lc(ADDR.V9_LEGACY_GAME_LOCK_V7)]: fakeCode(IF.gameLockV7),
  [lc(ADDR.FSTAR_POSITION_VAULT)]: fakeCode(IF.fstarPositionVault),
  [lc(ADDR.FSTAR_MINING_VAULT)]: fakeCode(IF.fstarMiningVault),
  [lc(ADDR.FSTAR_PAIR)]: fakeCode(IF.pair)
};

// v1.12.0: expectedRound(uint8) 的 selector（staleState 夹具按它识别调用）
const EXPECTED_ROUND_SEL = IF.v9queue.getFunction('expectedRound').selector;

// ---------- 许可签名口径（模拟后端签名者 ↔ 模拟链上合约校验） ----------
// 生产上是后端 ENTRY_VERIFIER 对许可摘要签名、链上合约/验证合约校验；仿真里用同一套
// solidityPackedKeccak256 + EIP-191 personal_sign，世界内的随机私钥作为签名者。
function permitDigest(channel, p) {
  const domain = channel === 'fstar' ? 'FSTAR_PERMIT' : 'FTS_V9_PERMIT';
  return solidityPackedKeccak256(
    ['string', 'address', 'uint8', 'uint256', 'uint256', 'uint256'],
    [domain, p.player, Number(p.room), BigInt(p.round), BigInt(p.expiry), BigInt(p.nonce)]
  );
}
function permitKey(channel, p) {
  return `${channel}|${lc(p.player)}|${Number(p.room)}|${String(p.round)}|${String(p.nonce)}`;
}
// 北京时间日界公式，与官网前端 / core.js 的 V9 每日上限判断一致
const dayKeyCn = (nowSec = Math.floor(Date.now() / 1000)) => Math.floor((nowSec + 8 * 3600) / 86400);

// ---------- 世界状态 ----------
class World {
  constructor() {
    this.height = 47000000;
    this.timestamp = Math.floor(Date.now() / 1000);
    this.accounts = new Map();   // lc addr -> {bnb, usdt, fts, nonce, unmined: Map<nonce,hash>}
    this.allowance = new Map();  // owner|spender -> BigInt
    this.rooms = {
      0: { ticket: parseUnits('10', 18), cap: 100n, winners: 2n, airdrop: parseUnits('0.06', 18), threshold: parseUnits('100', 18), enabled: true, dailyLimit: 100, todayRounds: 10, todayRoundsDay: null },
      1: { ticket: parseUnits('50', 18), cap: 100n, winners: 2n, airdrop: parseUnits('0.3', 18), threshold: parseUnits('100', 18), enabled: true, dailyLimit: 4, todayRounds: 1, todayRoundsDay: null },
      2: { ticket: parseUnits('100', 18), cap: 100n, winners: 2n, airdrop: parseUnits('0.6', 18), threshold: parseUnits('200', 18), enabled: true, dailyLimit: 0, todayRounds: 0, todayRoundsDay: null }
    };
    // FStar 子币房间（官网实时参数快照的仿真版：0/1/2 启用，3~5 未启用）
    this.fstarRooms = {
      0: { ticketFts: parseUnits('3', 18), cap: 100, winners: 2, airdrop: 0n, winQuota: 0n, activateQuota: 0n, enabled: true, dailyLimit: 100, todayRounds: 0, todayRoundsDay: null },
      1: { ticketFts: parseUnits('10', 18), cap: 60, winners: 3, airdrop: 0n, winQuota: 0n, activateQuota: 0n, enabled: true, dailyLimit: 60, todayRounds: 0, todayRoundsDay: null },
      2: { ticketFts: parseUnits('30', 18), cap: 30, winners: 4, airdrop: 0n, winQuota: 0n, activateQuota: 0n, enabled: true, dailyLimit: 30, todayRounds: 0, todayRoundsDay: null },
      3: { ticketFts: parseUnits('50', 18), cap: 20, winners: 4, airdrop: 0n, winQuota: 0n, activateQuota: 0n, enabled: false, dailyLimit: 20, todayRounds: 0, todayRoundsDay: null },
      4: { ticketFts: parseUnits('80', 18), cap: 20, winners: 5, airdrop: 0n, winQuota: 0n, activateQuota: 0n, enabled: false, dailyLimit: 20, todayRounds: 0, todayRoundsDay: null },
      5: { ticketFts: parseUnits('120', 18), cap: 20, winners: 5, airdrop: 0n, winQuota: 0n, activateQuota: 0n, enabled: false, dailyLimit: 20, todayRounds: 0, todayRoundsDay: null }
    };
    this.currentRound = { 0: 0, 1: 0, 2: 0 };          // V9/旧队列 room -> rId (0=尚无轮次)
    this.rounds = new Map();                            // 'room:r' -> {count, state, startTime, deadline, winners[]}
    this.joined = new Set();                            // 'addr:room:r'
    this.claimed = new Set();                           // 'addr:room:r'
    this.referrers = new Map();                         // lc addr -> referrer
    this.referrerUsed = new Map();                      // 'addr:room:r' -> 入场时携带的 referrer
    this.quota = new Map();                             // 新队列额度 lc addr -> BigInt
    this.legacyQuota = new Map();                       // 老队列额度
    this.miningPending = new Map();                     // v8 金库可领 FTS
    this.legacyMiningPending = new Map();               // 老金库可领 FTS(无记录 = revert)
    this.transientClaims = new Set();                   // 'room:r' 强制 "please wait"(可恢复 revert)
    this.orders = new Map();                            // id -> {seller, ftsAmount, totalPriceU, createdAt, status, feeBps}
    this.nextOrderId = 1;
    this.pair = { r0: parseUnits('100000', 18), r1: parseUnits('46635', 18), token0: ADDR.TOKEN }; // FTS/USDT 价 ≈ 0.4664
    this.machines = new Set();                          // 组过矿机的地址
    this.txs = new Map();                               // hash -> {receipt, from, to, fn, args, value}
    this.dropNextSend = false;                          // 丢下一笔广播(制造 nonce 断档)
    this.stats = { sends: [], bySelector: {}, calls: 0, estimate: 0, roundInfoCalls: [], fnCalls: {} };
    this.wsSubs = new Set();

    // ---- V9 / FStar 许可链状态 ----
    this.permitSigner = Wallet.createRandom();          // V9 模拟后端签名者
    this.fstarPermitSigner = Wallet.createRandom();     // FStar 模拟后端签名者
    this.riskTripped = { v9: false, fstar: false };     // 风控熔断开关
    this.usedPermits = new Set();                       // 已消费的一次性许可 key
    this.issuedPermits = new Map();                     // 模拟 API 侧签发缓存(按 channel|wallet|room|round)
    this.fstarCurrentRound = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    this.fstarRounds = new Map();                       // 'room:r' -> {state, entryCount, startTime, deadline, winners[]}
    this.fstarJoined = new Set();
    this.fstarClaimed = new Set();            // 兼容旧字段: 任一领取(退款/中奖)记录
    this.fstarRefundClaimed = new Set();      // v1.11.0: 退款/返利已领
    this.fstarWinClaimed = new Set();         // v1.11.0: 中奖奖励已领
    // ---- v1.11.0: claimWin 最小输出报价 / 授权行为注入 / 推荐关系适配器 ----
    this.v9ClaimFloor = { 0: 0n, 1: 0n, 2: 0n };   // winClaimFloorFts(room) 协议下限
    this.fstarBuybackBps = 6000n;                  // FStar buybackBps()
    this.v9Router = ADDR.ROUTER;                   // V9 queue.router()
    this.fstarRouter = ADDR.ROUTER;                // FStar queue.router()
    this.fstarPrice = 50n;                         // 模拟报价: 1 FTS = 50 FSTAR
    this.approveRejectInfinite = new Set();        // 这些代币地址拒绝 MaxUint256 无限授权(触发回落官网金额)
    this.approveRejectAll = new Set();             // 这些代币地址拒绝一切授权
    this.failTransferFrom = new Set();             // v1.14.0: 这些地址发起的 ERC20 transfer 一律 revert(模拟转出失败)
    this.adapterReferrers = new Map();             // FStar referralAdapter.referrerOf 独立映射(不设则回落到 referrers)
    // ---- v1.14.0: 矿机/仓位金库 + DEX LP 供应量 ----
    this.v9Positions = new Map();                  // id(string) -> V9 PositionVault 仓位
    this.fstarPositions = new Map();               // id(string) -> FStar PositionVault 仓位
    this.nextV9PositionId = 1;
    this.nextFstarPositionId = 1;
    this.gameLocks = new Map();                    // `${lc(contract)}|${lc(account)}` -> {lpAmount, usdtLeg, ftsLeg, active}
    this.legacyMachines = new Map();               // addr -> {quotaUsd, releasedUsd, startDay, claimedDays, active}
    this.v8Machines = new Map();                   // addr -> {list:[...], isActive}
    this.fstarMachines = new Map();                // addr -> {quotaUsd, releasedUsd, startDay, claimedDays, active}
    this.pairSupply = parseUnits('1000000', 18);   // V9 pair LP totalSupply
    this.fstarPair = { r0: parseUnits('100000', 18), r1: parseUnits('5000000', 18), token0: ADDR.FSTAR_FTS, token1: ADDR.FSTAR_TOKEN, supply: parseUnits('500000', 18), totalSupply: parseUnits('500000', 18) };
  }
  // ---- v1.14.0: 测试布置辅助 ----
  addV9Position(account, opts = {}) {
    const id = String(opts.id !== undefined ? opts.id : this.nextV9PositionId++);
    if (opts.id !== undefined) this.nextV9PositionId = Math.max(this.nextV9PositionId, Number(opts.id) + 1);
    this.v9Positions.set(id, {
      id, account: lc(account),
      lpAmount: opts.lpAmount !== undefined ? BigInt(opts.lpAmount) : parseUnits('10', 18),
      initialUsdtLeg: opts.initialUsdtLeg !== undefined ? BigInt(opts.initialUsdtLeg) : parseUnits('50', 18),
      initialFtsLeg: opts.initialFtsLeg !== undefined ? BigInt(opts.initialFtsLeg) : parseUnits('107', 18),
      quotaUsd: opts.quotaUsd !== undefined ? BigInt(opts.quotaUsd) : parseUnits('100', 18),
      releasedUsd: opts.releasedUsd !== undefined ? BigInt(opts.releasedUsd) : 0n,
      startDay: opts.startDay !== undefined ? Number(opts.startDay) : dayKeyCn(),
      claimedDays: opts.claimedDays !== undefined ? Number(opts.claimedDays) : 0,
      machineDone: opts.machineDone !== undefined ? Boolean(opts.machineDone) : false,
      lockActive: opts.lockActive !== undefined ? Boolean(opts.lockActive) : true,
      source: opts.source !== undefined ? Number(opts.source) : 0,
      offeredTo: opts.offeredTo || ADDR.ZERO,
      transferCount: opts.transferCount !== undefined ? Number(opts.transferCount) : 0,
    });
    return id;
  }
  addFstarPosition(account, opts = {}) {
    const id = String(opts.id !== undefined ? opts.id : this.nextFstarPositionId++);
    if (opts.id !== undefined) this.nextFstarPositionId = Math.max(this.nextFstarPositionId, Number(opts.id) + 1);
    this.fstarPositions.set(id, {
      id, owner: lc(account), room: opts.room !== undefined ? Number(opts.room) : 0,
      lpAmount: opts.lpAmount !== undefined ? BigInt(opts.lpAmount) : parseUnits('5', 18),
      initialFtsLeg: opts.initialFtsLeg !== undefined ? BigInt(opts.initialFtsLeg) : parseUnits('30', 18),
      initialFstarLeg: opts.initialFstarLeg !== undefined ? BigInt(opts.initialFstarLeg) : parseUnits('1500', 18),
      totalQuotaUsd: opts.totalQuotaUsd !== undefined ? BigInt(opts.totalQuotaUsd) : parseUnits('100', 18),
      releasedUsd: opts.releasedUsd !== undefined ? BigInt(opts.releasedUsd) : 0n,
      totalClaimedFstar: opts.totalClaimedFstar !== undefined ? BigInt(opts.totalClaimedFstar) : 0n,
      startDay: opts.startDay !== undefined ? Number(opts.startDay) : dayKeyCn(),
      claimedDays: opts.claimedDays !== undefined ? Number(opts.claimedDays) : 0,
      machineDone: opts.machineDone !== undefined ? Boolean(opts.machineDone) : false,
      lockActive: opts.lockActive !== undefined ? Boolean(opts.lockActive) : true,
    });
    return id;
  }
  setGameLock(account, opts = {}, contractAddr = ADDR.V9_GAME_LOCK_V7) {
    this.gameLocks.set(lc(contractAddr) + '|' + lc(account), {
      lpAmount: opts.lpAmount !== undefined ? BigInt(opts.lpAmount) : parseUnits('2', 18),
      usdtLeg: opts.usdtLeg !== undefined ? BigInt(opts.usdtLeg) : parseUnits('80', 18),
      ftsLeg: opts.ftsLeg !== undefined ? BigInt(opts.ftsLeg) : parseUnits('40', 18),
      active: opts.active !== undefined ? Boolean(opts.active) : true,
    });
  }
  setLegacyMachine(account, opts = {}) {
    this.legacyMachines.set(lc(account), {
      quotaUsd: opts.quotaUsd !== undefined ? BigInt(opts.quotaUsd) : parseUnits('100', 18),
      releasedUsd: opts.releasedUsd !== undefined ? BigInt(opts.releasedUsd) : 0n,
      startDay: opts.startDay !== undefined ? Number(opts.startDay) : dayKeyCn(),
      claimedDays: opts.claimedDays !== undefined ? Number(opts.claimedDays) : 0,
      active: opts.active !== undefined ? Boolean(opts.active) : true,
    });
  }
  setV8Machine(account, list = [], isActive = true) {
    this.v8Machines.set(lc(account), {
      list: list.map(m => ({
        quotaUsd: m.quotaUsd !== undefined ? BigInt(m.quotaUsd) : parseUnits('100', 18),
        releasedUsd: m.releasedUsd !== undefined ? BigInt(m.releasedUsd) : 0n,
        startDay: m.startDay !== undefined ? Number(m.startDay) : dayKeyCn(),
        claimedDays: m.claimedDays !== undefined ? Number(m.claimedDays) : 0,
        done: Boolean(m.done),
      })),
      isActive: Boolean(isActive),
    });
  }
  setFstarMachine(account, opts = {}) {
    this.fstarMachines.set(lc(account), {
      quotaUsd: opts.quotaUsd !== undefined ? BigInt(opts.quotaUsd) : parseUnits('100', 18),
      releasedUsd: opts.releasedUsd !== undefined ? BigInt(opts.releasedUsd) : 0n,
      startDay: opts.startDay !== undefined ? Number(opts.startDay) : dayKeyCn(),
      claimedDays: opts.claimedDays !== undefined ? Number(opts.claimedDays) : 0,
      active: opts.active !== undefined ? Boolean(opts.active) : true,
    });
  }
  acct(addr) {
    const k = lc(addr);
    if (!this.accounts.has(k)) this.accounts.set(k, { bnb: 0n, usdt: 0n, fts: 0n, fstar: 0n, nonce: 0, unmined: new Map() });
    return this.accounts.get(k);
  }
  fund(addr, { bnb, usdt, fts, fstar }) {
    const a = this.acct(addr);
    if (bnb !== undefined) a.bnb = typeof bnb === 'bigint' ? bnb : parseEther(String(bnb));
    if (usdt !== undefined) a.usdt = typeof usdt === 'bigint' ? usdt : parseUnits(String(usdt), 18);
    if (fts !== undefined) a.fts = typeof fts === 'bigint' ? fts : parseUnits(String(fts), 18);
    if (fstar !== undefined) a.fstar = typeof fstar === 'bigint' ? fstar : parseUnits(String(fstar), 18);
  }
  // 路由报价(简化版: 不扣手续费): USDT↔FTS 走 FTS/USDT 池储备, FTS↔FSTAR 走 fstarPrice
  quoteHop(amountIn, from, to) {
    from = lc(from); to = lc(to);
    const amt = BigInt(amountIn);
    const fts = lc(ADDR.FSTAR_FTS), usdt = lc(ADDR.USDT), fstar = lc(ADDR.FSTAR_TOKEN);
    if (from === usdt && to === fts) return (amt * this.pair.r0) / this.pair.r1;
    if (from === fts && to === usdt) return (amt * this.pair.r1) / this.pair.r0;
    if (from === fts && to === fstar) return amt * this.fstarPrice;
    if (from === fstar && to === fts) return amt / this.fstarPrice;
    return null;
  }
  setAllowance(owner, spender, amt) { this.allowance.set(lc(owner) + '|' + lc(spender), amt); }
  getAllowance(owner, spender) { return this.allowance.get(lc(owner) + '|' + lc(spender)) || 0n; }
  // 开一轮新 round(state 0=进行中)
  openRound(room, { count = 0, startTime = null } = {}) {
    const r = ++this.currentRound[room];
    this.rounds.set(room + ':' + r, {
      count: BigInt(count), state: 0,
      startTime: BigInt(startTime !== null ? startTime : Math.floor(Date.now() / 1000) - 5),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: []
    });
    return r;
  }
  round(room, r) { return this.rounds.get(room + ':' + r); }
  settle(room, r, { winners = [], state = 2 } = {}) {
    const rd = this.round(room, r);
    if (!rd) throw new Error('round 不存在: ' + room + ':' + r);
    rd.state = state; rd.winners = winners.map(lc);
  }
  // ---- FStar 轮次 ----
  openFStarRound(room, { count = 0, startTime = null } = {}) {
    const r = ++this.fstarCurrentRound[room];
    this.fstarRounds.set(room + ':' + r, {
      entryCount: BigInt(count), state: 0,
      startTime: BigInt(startTime !== null ? startTime : Math.floor(Date.now() / 1000) - 5),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [], vrfRequestId: 0n, winnerClaimDeadline: 0n
    });
    return r;
  }
  fstarRound(room, r) { return this.fstarRounds.get(room + ':' + r); }
  settleFStar(room, r, { winners = [], state = 2 } = {}) {
    const rd = this.fstarRound(room, r);
    if (!rd) throw new Error('FStar round 不存在: ' + room + ':' + r);
    rd.state = state; rd.winners = winners.map(lc);
  }
  advance(n = 1) {
    this.height += n; this.timestamp += n * 3;
    const blk = { number: hex(this.height), hash: id('blk' + this.height), parentHash: id('blk' + (this.height - 1)), timestamp: hex(this.timestamp) };
    for (const sub of this.wsSubs) { try { sub(blk); } catch (e) { } }
  }
  addOrder(seller, fts, totalU, status = 1) {
    const oid = this.nextOrderId++;
    this.orders.set(oid, { seller: lc(seller), ftsAmount: parseUnits(String(fts), 18), totalPriceU: parseUnits(String(totalU), 18), createdAt: BigInt(this.timestamp), status, feeBps: 100n });
    return oid;
  }
  pendingNonce(addr) { const a = this.acct(addr); return a.nonce + a.unmined.size; }

  // 校验一次性许可：玩家/房间/轮次/过期/签名/未使用
  verifyPermit(channel, pm, signature, { player = null, room = null, round = null, nowSec = null } = {}) {
    const label = channel === 'fstar' ? 'FstarQueue' : 'QueueV9';
    const p = {
      player: String(pm.player), room: Number(pm.room), round: String(pm.round),
      expiry: String(pm.expiry), nonce: String(pm.nonce)
    };
    if (!/^0x[0-9a-fA-F]{40}$/.test(p.player)) return { ok: false, reason: `${label}: permit player` };
    if (player && lc(p.player) !== lc(player)) return { ok: false, reason: `${label}: permit player` };
    if (room != null && p.room !== Number(room)) return { ok: false, reason: `${label}: permit room` };
    if (round != null && p.round !== String(round)) return { ok: false, reason: `${label}: permit round` };
    const now = nowSec == null ? Math.floor(Date.now() / 1000) : nowSec;
    if (!(BigInt(p.expiry) > BigInt(now))) return { ok: false, reason: `${label}: permit expired` };
    const signer = channel === 'fstar' ? this.fstarPermitSigner : this.permitSigner;
    let rec = null;
    try { rec = verifyMessage(getBytes(permitDigest(channel, p)), signature); } catch (e) { rec = null; }
    if (!rec || lc(rec) !== lc(signer.address)) return { ok: false, reason: `${label}: invalid signature` };
    if (this.usedPermits.has(permitKey(channel, p))) return { ok: false, reason: `${label}: permit used` };
    return { ok: true, p, key: permitKey(channel, p) };
  }

  // ---------- 合约调用模拟: 返回 {ok, result?} 或 {ok:false, reason, data?} ----------
  simulate(to, data, from, value, apply) {
    to = lc(to);
    const fail = reason => ({ ok: false, reason, data: revertData(reason) });
    const okR = result => ({ ok: true, result: result === undefined ? '0x' : result });
    // 函数级调用计数(场景断言用, 如"终态短路后 claimRefundOnly 零调用")
    try {
      const pf = this.parseTxAny(to, data);
      if (pf) this.stats.fnCalls[pf.name] = (this.stats.fnCalls[pf.name] || 0) + 1;
    } catch (e) { }
    // 原生 BNB 转账(nonce 自愈的 0 值自转 / 灵活决策匀 gas): 无 data，不走合约逻辑
    if (!data || data === '0x') {
      const amt = BigInt(value || 0);
      if (apply && amt > 0n) {
        const src = this.acct(from), dst = this.acct(to);
        if (src.bnb < amt) return fail('insufficient funds for gas * price + value');
        src.bnb -= amt; dst.bnb += amt;
      }
      return okR('0x');
    }
    let parsed = null;
    const tryParse = (i) => { try { return i.parseTransaction({ data, value: value || 0n }); } catch (e) { return null; } };
    if (to === lc(ADDR.USDT) || to === lc(ADDR.TOKEN) || to === lc(ADDR.FSTAR_FTS) || to === lc(ADDR.FSTAR_TOKEN)) {
      const isFts = to === lc(ADDR.TOKEN) || to === lc(ADDR.FSTAR_FTS);
      const isFstarTok = to === lc(ADDR.FSTAR_TOKEN);
      const balOf = a => (isFts ? a.fts : isFstarTok ? (a.fstar || 0n) : a.usdt);
      parsed = tryParse(IF.usdt);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'decimals') return okR(coder.encode(['uint8'], [18]));
      if (fn === 'symbol') return okR(coder.encode(['string'], [isFts ? 'FTS' : isFstarTok ? 'FSTAR' : 'Tether USD']));
      if (fn === 'balanceOf') {
        const a = this.acct(args[0]);
        return okR(coder.encode(['uint256'], [balOf(a)]));
      }
      if (fn === 'allowance') return okR(coder.encode(['uint256'], [this.getAllowance(args[0], args[1])]));
      if (fn === 'approve') {
        const amt = BigInt(args[1]);
        if (this.approveRejectAll.has(to)) return fail('ERC20: approval disabled');
        if (amt === ((1n << 256n) - 1n) && this.approveRejectInfinite.has(to)) return fail('ERC20: infinite approval not allowed');
        if (apply) this.setAllowance(from, args[0], amt);
        return okR(coder.encode(['bool'], [true]));
      }
      if (fn === 'transfer') {
        const amt = BigInt(args[1]); const src = this.acct(from); const dst = this.acct(args[0]);
        if (this.failTransferFrom.has(lc(from))) return fail('transfer disabled (test fixture)');
        if (balOf(src) < amt) return fail('transfer amount exceeds balance');
        if (apply) {
          if (isFts) { src.fts -= amt; dst.fts += amt; }
          else if (isFstarTok) { src.fstar -= amt; dst.fstar += amt; }
          else { src.usdt -= amt; dst.usdt += amt; }
        }
        return okR(coder.encode(['bool'], [true]));
      }
      return fail('unknown fn');
    }
    // ---- v1.11.0: DEX Router(getAmountsOut 报价) ----
    if (to === lc(ADDR.ROUTER)) {
      parsed = tryParse(IF.router);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'getAmountsOut') {
        const amt = BigInt(parsed.args[0]);
        const path = Array.from(parsed.args[1] || []).map(String);
        if (path.length < 2) return fail('Router: INVALID_PATH');
        const amounts = [amt];
        let out = amt;
        for (let i = 0; i < path.length - 1; i++) {
          const next = this.quoteHop(out, path[i], path[i + 1]);
          if (next === null) return fail('Router: INVALID_PATH');
          out = next; amounts.push(out);
        }
        return okR(coder.encode(['uint256[]'], [amounts]));
      }
      return fail('unknown fn');
    }
    // ---- v1.11.0: FStar 推荐关系适配器 ----
    if (to === lc(ADDR.FSTAR_ADAPTER)) {
      parsed = tryParse(IF.adapter);
      if (!parsed) return fail('unknown selector');
      const user = lc(parsed.args[0]);
      if (parsed.name === 'referrerOf') return okR(coder.encode(['address'], [this.adapterReferrers.get(user) || this.referrers.get(user) || ADDR.ZERO]));
      if (parsed.name === 'directCountOf') return okR(coder.encode(['uint256'], [0n]));
      return fail('unknown fn');
    }
    // ---- 风控合约（V9 / FStar） ----
    if (to === lc(ADDR.RISK_V9) || to === lc(ADDR.FSTAR_RISK)) {
      parsed = tryParse(IF.risk);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'circuitTripped') {
        const tripped = to === lc(ADDR.RISK_V9) ? this.riskTripped.v9 : this.riskTripped.fstar;
        return okR(coder.encode(['bool'], [Boolean(tripped)]));
      }
      return fail('unknown fn');
    }
    // ---- V9 主队列 ----
    if (to === lc(ADDR.QUEUE)) {
      parsed = tryParse(IF.v9queue);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'roomCount') return okR(coder.encode(['uint8'], [3]));
      const room = args.length > 0 ? Number(args[0]) : NaN;   // router()/buybackBps() 等无参函数
      const rc = this.rooms[room];
      const curRound = () => Number(this.currentRound[room]) || 0;
      if (fn === 'expectedRound' || fn === 'currentRound') return okR(coder.encode(['uint256'], [BigInt(curRound())]));
      if (fn === 'roomConfigs') {
        if (!rc) return fail('room not configured');
        return okR(coder.encode(
          ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'uint16', 'uint16', 'uint32'],
          [rc.ticket, rc.cap, rc.winners, rc.airdrop, rc.threshold, rc.enabled, rc.dailyLimit, rc.todayRounds, rc.todayRoundsDay == null ? dayKeyCn() : rc.todayRoundsDay]
        ));
      }
      if (fn === 'roundInfo') {
        this.stats.roundInfoCalls.push(room + ':' + Number(args[1]));
        const rd = this.round(room, Number(args[1]));
        if (!rd) return { ok: false, reason: 'ARRAY_RANGE_ERROR' };   // 无 revert data(与真实合约一致)
        return okR(coder.encode(['uint256', 'uint256', 'uint8', 'uint256', 'address[]'],
          [rd.count, rd.startTime, rd.state, rd.deadline, rd.winners.map(w => w.length === 42 ? w : ADDR.ZERO)]));
      }
      if (fn === 'referrerOfV2') return okR(coder.encode(['address'], [this.referrers.get(lc(args[0])) || ADDR.ZERO]));
      if (fn === 'quotaMigrated') return okR(coder.encode(['bool'], [false]));
      if (fn === 'pendingQuotaUsd') return okR(coder.encode(['uint256'], [this.quota.get(lc(args[0])) || 0n]));
      // v1.11.0: claimWin 最小输出报价来源
      if (fn === 'winClaimFloorFts') return okR(coder.encode(['uint256'], [this.v9ClaimFloor[room] || 0n]));
      if (fn === 'router') return okR(coder.encode(['address'], [this.v9Router || ADDR.ZERO]));
      if (fn === 'formLP') {
        if (!rc) return fail('QueueV9: room not configured');
        const q = this.quota.get(lc(from)) || 0n;
        if (q < rc.threshold) return fail('QueueV9: quota insufficient');
        if (this.getAllowance(from, to) < q) return fail('ERC20: insufficient allowance');
        if (this.acct(from).usdt < q) return fail('ERC20: transfer amount exceeds balance');
        if (apply) { this.acct(from).usdt -= q; this.quota.set(lc(from), 0n); this.machines.add(lc(from)); }
        return okR();
      }
      if (fn === 'enterQueue') return fail('QueueV9: entry permit required');
      if (fn === 'enterQueueWithPermit') {
        const referrer = args[1]; const pm = args[2]; const sig = args[3];
        if (!rc) return fail('QueueV9: room not configured');
        if (!rc.enabled) return fail('QueueV9: room disabled');
        if (this.riskTripped.v9) return fail('Risk: circuit tripped');
        const r = curRound(); const rd = this.round(room, r);
        if (!rd || rd.state !== 0) return fail('QueueV9: round not open');
        const vr = this.verifyPermit('v9', pm, sig, { player: from, room, round: r });
        if (!vr.ok) return fail(vr.reason);
        if (rd.count >= rc.cap) return fail('QueueV9: full');
        const today = dayKeyCn();
        const activeDay = rc.todayRoundsDay == null ? today : rc.todayRoundsDay;
        if (rc.dailyLimit > 0 && activeDay === today && rc.todayRounds >= rc.dailyLimit) return fail('QueueV9: daily round limit');
        const jk = lc(from) + ':' + room + ':' + r;
        if (this.joined.has(jk)) return fail('QueueV9: already joined');
        if (referrer && lc(referrer) === lc(from)) return fail('QueueV9: bad referrer');
        if (this.getAllowance(from, to) < rc.ticket) return fail('ERC20: insufficient allowance');
        if (this.acct(from).usdt < rc.ticket) return fail('ERC20: transfer amount exceeds balance');
        if (apply) {
          this.acct(from).usdt -= rc.ticket;
          this.joined.add(jk); rd.count++;
          if (activeDay === today) rc.todayRounds++;
          else { rc.todayRounds = 1; rc.todayRoundsDay = today; }
          this.usedPermits.add(vr.key);
          this.referrerUsed.set(jk, lc(referrer || ADDR.ZERO));
        }
        return okR();
      }
      if (fn === 'claimRefundAndAirdrop' || fn === 'claimRefundOnly') {
        const r = Number(args[1]);
        const rd = this.round(room, r);
        if (!rd) return fail('Queue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!this.joined.has(ck)) return fail('Queue: not in round');
        if (this.claimed.has(ck)) return fail('Queue: already claimed');
        if (this.transientClaims.has(room + ':' + r)) return fail('Queue: please wait');
        if (rd.winners.includes(lc(from))) return fail('Queue: not eligible');
        if (fn === 'claimRefundAndAirdrop' && rd.state === 3) return fail('Queue: not refunding');
        if (rd.state === 0) return fail('Queue: not settled');
        if (apply) {
          this.claimed.add(ck);
          this.acct(from).usdt += rc.ticket;                 // 退本金
          this.acct(from).fts += rc.airdrop;                 // 空投(按U计, 简化为FTS数量)
        }
        return okR();
      }
      if (fn === 'claimWin') {
        const r = Number(args[1]);
        const rd = this.round(room, r);
        if (!rd) return fail('Queue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!rd.winners.includes(lc(from))) return fail('Queue: not winner');
        if (this.claimed.has(ck)) return fail('Queue: already claimed');
        if (this.transientClaims.has(room + ':' + r)) return fail('Queue: please wait');
        if (rd.state !== 2) return fail('Queue: not settled');
        if (apply) {
          this.claimed.add(ck);
          this.quota.set(lc(from), (this.quota.get(lc(from)) || 0n) + rc.ticket);
        }
        return okR();
      }
      return fail('unknown fn');
    }
    // ---- FStar 子币队列 ----
    if (to === lc(ADDR.FSTAR_QUEUE)) {
      parsed = tryParse(IF.fstarQueue);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      const room = args.length > 0 ? Number(args[0]) : NaN;   // buybackBps()/router() 等无参函数
      const rc = this.fstarRooms[room];
      const curRound = () => Number(this.fstarCurrentRound[room]) || 0;
      const dayOf = (c) => (c && c.todayRoundsDay != null ? c.todayRoundsDay : dayKeyCn());
      const remainingToday = (c) => {
        if (!c) return 0;
        const today = dayKeyCn();
        return dayOf(c) === today ? Math.max(0, c.dailyLimit - c.todayRounds) : c.dailyLimit;
      };
      if (fn === 'expectedRound' || fn === 'roundCount') return okR(coder.encode(['uint256'], [BigInt(curRound())]));
      if (fn === 'roomConfigs') {
        if (!rc) return fail('room not configured');
        return okR(coder.encode(
          ['uint256', 'uint256', 'uint8', 'uint256', 'uint256', 'uint256', 'bool', 'uint16', 'uint16', 'uint32'],
          [rc.ticketFts, rc.cap, rc.winners, rc.airdrop, rc.winQuota, rc.activateQuota, rc.enabled, rc.dailyLimit, rc.todayRounds, dayOf(rc)]
        ));
      }
      if (fn === 'roundsRemainingToday') return okR(coder.encode(['uint16'], [remainingToday(rc)]));
      if (fn === 'effectiveDailyRoundLimit') return okR(coder.encode(['uint16'], [rc ? rc.dailyLimit : 0]));
      if (fn === 'getRoundInfo') {
        const rd = this.fstarRound(room, Number(args[1]));
        if (!rd) return { ok: false, reason: 'ARRAY_RANGE_ERROR' };   // 无 revert data(与真实合约一致)
        return okR(coder.encode(['uint8', 'uint256', 'uint256', 'uint256', 'uint256', 'address[]'],
          [rd.state, rd.entryCount, rd.startTime, rd.vrfRequestId || 0n, rd.winnerClaimDeadline || 0n, rd.winners]));
      }
      // v1.11.0: claimWin 最小输出报价来源
      if (fn === 'buybackBps') return okR(coder.encode(['uint256'], [this.fstarBuybackBps]));
      if (fn === 'router') return okR(coder.encode(['address'], [this.fstarRouter || ADDR.ZERO]));
      if (fn === 'getUserRoundStatus') {
        const r = Number(args[1]); const user = lc(args[2]);
        const rd = this.fstarRound(room, r);
        const ck = user + ':' + room + ':' + r;
        const isWinner = Boolean(rd && rd.winners.includes(user));
        return okR(coder.encode(['bool', 'bool', 'bool', 'bool'],
          [this.fstarJoined.has(ck), isWinner, this.fstarRefundClaimed.has(ck), this.fstarWinClaimed.has(ck)]));
      }
      if (fn === 'enterQueueWithPermit') {
        const pm = args[1]; const sig = args[2];
        if (!rc) return fail('FstarQueue: room not configured');
        if (!rc.enabled) return fail('FstarQueue: room disabled');
        if (this.riskTripped.fstar) return fail('Risk: circuit tripped');
        const r = curRound(); const rd = this.fstarRound(room, r);
        if (!rd || rd.state !== 0) return fail('FstarQueue: round not open');
        const vr = this.verifyPermit('fstar', pm, sig, { player: from, room, round: r });
        if (!vr.ok) return fail(vr.reason);
        if (rd.entryCount >= BigInt(rc.cap)) return fail('FstarQueue: full');
        const today = dayKeyCn();
        if (rc.dailyLimit > 0 && dayOf(rc) === today && rc.todayRounds >= rc.dailyLimit) return fail('FstarQueue: daily round limit');
        const jk = lc(from) + ':' + room + ':' + r;
        if (this.fstarJoined.has(jk)) return fail('FstarQueue: already joined');
        if (this.getAllowance(from, to) < rc.ticketFts) return fail('ERC20: insufficient allowance');
        if (this.acct(from).fts < rc.ticketFts) return fail('ERC20: transfer amount exceeds balance');
        if (apply) {
          this.acct(from).fts -= rc.ticketFts;
          this.fstarJoined.add(jk); rd.entryCount++;
          if (dayOf(rc) === today) rc.todayRounds++;
          else { rc.todayRounds = 1; rc.todayRoundsDay = today; }
          this.usedPermits.add(vr.key);
        }
        return okR();
      }
      if (fn === 'claimRefundAndAirdrop' || fn === 'claimRefundOnly') {
        const r = Number(args[1]);
        const rd = this.fstarRound(room, r);
        if (!rd) return fail('FstarQueue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!this.fstarJoined.has(ck)) return fail('FstarQueue: not in round');
        if (this.fstarRefundClaimed.has(ck) || this.fstarWinClaimed.has(ck)) return fail('FstarQueue: already claimed');
        if (rd.winners.includes(lc(from))) return fail('FstarQueue: not eligible');
        if (this.transientClaims.has('fstar:' + room + ':' + r)) return fail('FstarQueue: please wait');
        if (fn === 'claimRefundAndAirdrop' && rd.state === 3) return fail('FstarQueue: not refunding');
        if (rd.state !== 2 && rd.state !== 3) return fail('FstarQueue: not settled');
        if (apply) {
          this.fstarRefundClaimed.add(ck); this.fstarClaimed.add(ck);
          this.acct(from).fts += rc.ticketFts;
          this.acct(from).fstar = (this.acct(from).fstar || 0n) + (rc.airdrop || 0n);
        }
        return okR();
      }
      if (fn === 'claimWin') {
        const r = Number(args[1]);
        const minOut = BigInt(args[2] || 0n);
        const rd = this.fstarRound(room, r);
        if (!rd) return fail('FstarQueue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!rd.winners.includes(lc(from))) return fail('FstarQueue: not winner');
        if (this.fstarWinClaimed.has(ck) || this.fstarRefundClaimed.has(ck)) return fail('FstarQueue: already claimed');
        if (this.transientClaims.has('fstar:' + room + ':' + r)) return fail('FstarQueue: please wait');
        if (rd.state !== 2) return fail('FstarQueue: not settled');
        if (rd.winnerClaimDeadline && rd.winnerClaimDeadline > 0n && BigInt(Math.floor(Date.now() / 1000)) > rd.winnerClaimDeadline) return fail('FstarQueue: claim window closed');
        // 模拟 buyback 报价: ticketFts × buybackBps / 10000 → FTS→FSTAR 兑换; minFstarBought 高于可买数量则滑点 revert
        const ftsIn = (rc.ticketFts * this.fstarBuybackBps) / 10000n;
        const out = ftsIn * this.fstarPrice;
        if (minOut > out) return fail('FstarQueue: slippage too high');
        if (apply) {
          this.fstarWinClaimed.add(ck); this.fstarClaimed.add(ck);
          this.acct(from).fstar = (this.acct(from).fstar || 0n) + out;
        }
        return okR();
      }
      return fail('unknown fn');
    }
    // ---- 旧 V8 队列 / 老队列(矿机组装) ----
    if (to === lc(ADDR.LEGACY_QUEUE) || to === lc(ADDR.QUEUE_V8)) {
      const legacy = to === lc(ADDR.LEGACY_QUEUE);
      parsed = tryParse(IF.queue);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'roomCount') return okR(coder.encode(['uint8'], [4]));
      const room = Number(args[0]); const rc = this.rooms[room];
      if (fn === 'expectedRound' || fn === 'currentRound') return okR(coder.encode(['uint256'], [BigInt(this.currentRound[room] || 0)]));
      if (fn === 'roomConfigs') {
        if (!rc) return fail('room not configured');
        return okR(coder.encode(
          ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'uint16', 'uint16', 'uint32'],
          [rc.ticket, rc.cap, rc.winners, rc.airdrop, rc.threshold, rc.enabled, rc.dailyLimit, rc.todayRounds, rc.todayRoundsDay == null ? dayKeyCn() : rc.todayRoundsDay]
        ));
      }
      if (fn === 'roundInfo') {
        this.stats.roundInfoCalls.push(room + ':' + Number(args[1]));
        const rd = this.round(room, Number(args[1]));
        if (!rd) return { ok: false, reason: 'ARRAY_RANGE_ERROR' };
        return okR(coder.encode(['uint256', 'uint256', 'uint8', 'uint256', 'address[]'],
          [rd.count, rd.startTime, rd.state, rd.deadline, rd.winners.map(w => w.length === 42 ? w : ADDR.ZERO)]));
      }
      if (fn === 'referrerOfV2') return okR(coder.encode(['address'], [this.referrers.get(lc(args[0])) || ADDR.ZERO]));
      if (fn === 'quotaMigrated') return okR(coder.encode(['bool'], [false]));
      if (fn === 'pendingQuotaUsd') {
        const m = legacy ? this.legacyQuota : this.quota;
        return okR(coder.encode(['uint256'], [m.get(lc(args[0])) || 0n]));
      }
      if (fn === 'enterQueue') {
        if (!rc) return fail('room not configured');
        if (!rc.enabled) return fail('Queue: room disabled');
        const r = this.currentRound[room]; const rd = this.round(room, r);
        if (!rd || rd.state !== 0) return fail('Queue: round not open');
        if (rd.count >= rc.cap) return fail('Queue: full');
        if (rc.dailyLimit > 0 && rc.todayRounds >= rc.dailyLimit) return fail('Queue: daily round limit');
        const jk = lc(from) + ':' + room + ':' + r;
        if (this.joined.has(jk)) return fail('Queue: already joined');
        if (this.getAllowance(from, to) < rc.ticket) return fail('ERC20: insufficient allowance');
        if (this.acct(from).usdt < rc.ticket) return fail('ERC20: transfer amount exceeds balance');
        if (apply) {
          this.acct(from).usdt -= rc.ticket;
          this.joined.add(jk); rd.count++;
        }
        return okR();
      }
      if (fn === 'claimRefundAndAirdrop' || fn === 'claimRefundOnly') {
        const r = Number(args[1]);
        const rd = this.round(room, r);
        if (!rd) return fail('Queue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!this.joined.has(ck)) return fail('Queue: not in round');
        if (this.claimed.has(ck)) return fail('Queue: already claimed');
        if (this.transientClaims.has(room + ':' + r)) return fail('Queue: please wait');
        if (rd.winners.includes(lc(from))) return fail('Queue: not eligible');
        if (fn === 'claimRefundAndAirdrop' && rd.state === 3) return fail('Queue: not refunding');
        if (rd.state === 0) return fail('Queue: not settled');
        if (apply) {
          this.claimed.add(ck);
          this.acct(from).usdt += rc.ticket;
          this.acct(from).fts += rc.airdrop;
        }
        return okR();
      }
      if (fn === 'claimWin') {
        const r = Number(args[1]);
        const rd = this.round(room, r);
        if (!rd) return fail('Queue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!rd.winners.includes(lc(from))) return fail('Queue: not winner');
        if (this.claimed.has(ck)) return fail('Queue: already claimed');
        if (this.transientClaims.has(room + ':' + r)) return fail('Queue: please wait');
        if (rd.state !== 2) return fail('Queue: not settled');
        if (apply) {
          this.claimed.add(ck);
          const m = legacy ? this.legacyQuota : this.quota;
          m.set(lc(from), (m.get(lc(from)) || 0n) + this.rooms[room].ticket);
        }
        return okR();
      }
      if (fn === 'formLP') {
        if (!rc) return fail('room not configured');
        const m = legacy ? this.legacyQuota : this.quota;
        const q = m.get(lc(from)) || 0n;
        if (q < rc.threshold) return fail('quota insufficient');
        const pay = legacy ? parseUnits('100', 18) : q;
        if (this.getAllowance(from, to) < pay) return fail('ERC20: insufficient allowance');
        if (this.acct(from).usdt < pay) return fail('ERC20: transfer amount exceeds balance');
        if (apply) {
          this.acct(from).usdt -= pay;
          m.set(lc(from), q - pay);
          this.machines.add(lc(from));
        }
        return okR();
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.MINING_V8)) {
      parsed = tryParse(IF.miningV8);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'pendingOf') return okR(coder.encode(['uint256'], [this.miningPending.get(lc(parsed.args[0])) || 0n]));
      if (parsed.name === 'trancheCount') return okR(coder.encode(['uint256'], [0n]));
      if (parsed.name === 'machineOf') {
        const m = this.v8Machines.get(lc(parsed.args[0]));
        const list = (m && m.list) || [];
        return okR(coder.encode(['tuple(uint256 quotaUsd,uint256 releasedUsd,uint256 startDay,uint256 claimedDays,bool done)[]', 'bool'], [list.map(x => [x.quotaUsd, x.releasedUsd, x.startDay, x.claimedDays, x.done]), !!(m && m.isActive)]));
      }
      if (parsed.name === 'claim') {
        const p = this.miningPending.get(lc(from)) || 0n;
        if (p <= 0n) return fail('nothing to claim');
        if (apply) { this.miningPending.set(lc(from), 0n); this.acct(from).fts += p; }
        return okR(coder.encode(['uint256'], [p]));
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.LEGACY_MINING)) {
      parsed = tryParse(IF.miningLegacy);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'pendingReward') {
        if (!this.legacyMiningPending.has(lc(parsed.args[0]))) return { ok: false, reason: 'no machine' }; // 无data revert(与真链一致)
        return okR(coder.encode(['uint256'], [this.legacyMiningPending.get(lc(parsed.args[0]))]));
      }
      if (parsed.name === 'claim') {
        const p = this.legacyMiningPending.get(lc(from)) || 0n;
        if (p <= 0n) return fail('nothing to claim');
        if (apply) { this.legacyMiningPending.set(lc(from), 0n); this.acct(from).fts += p; }
        return okR(coder.encode(['uint256'], [p]));
      }
      return fail('unknown fn');
    }
    // ---- v1.14.0: 老矿机 machineOf(无记录 → revert no machine, 与真链一致) ----
    if (to === lc(ADDR.LEGACY_MINING)) {
      parsed = tryParse(IF.legacyMachine);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'machineOf') {
        const m = this.legacyMachines.get(lc(parsed.args[0]));
        if (!m) return { ok: false, reason: 'no machine', data: '0x' };
        return okR(coder.encode(['uint256', 'uint256', 'uint256', 'uint256', 'bool'], [m.quotaUsd, m.releasedUsd, m.startDay, m.claimedDays, m.active]));
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.MARKET)) {
      parsed = tryParse(IF.market);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'fts') return okR(coder.encode(['address'], [ADDR.TOKEN]));
      if (fn === 'usdt') return okR(coder.encode(['address'], [ADDR.USDT]));
      if (fn === 'pair') return okR(coder.encode(['address'], [ADDR.PAIR]));
      if (fn === 'poolPrice') return okR(coder.encode(['uint256'], [parseUnits('0.4664', 18)]));
      if (fn === 'nextOrderId') return okR(coder.encode(['uint256'], [BigInt(this.nextOrderId)]));
      if (fn === 'orders') {
        const o = this.orders.get(Number(args[0]));
        if (!o) return okR(coder.encode(['address', 'uint256', 'uint256', 'uint256', 'uint8', 'uint256'], [ADDR.ZERO, 0n, 0n, 0n, 0, 0n]));
        return okR(coder.encode(['address', 'uint256', 'uint256', 'uint256', 'uint8', 'uint256'],
          [o.seller.length === 42 ? o.seller : ADDR.ZERO, o.ftsAmount, o.totalPriceU, o.createdAt, o.status, o.feeBps]));
      }
      if (fn === 'fillOrder') {
        const o = this.orders.get(Number(args[0]));
        if (!o || o.status !== 1) return fail('order not active');
        if (o.seller === lc(from)) return fail('cannot fill own order');
        if (this.acct(from).usdt < o.totalPriceU) return fail('insufficient balance');
        if (apply) {
          this.acct(from).usdt -= o.totalPriceU; this.acct(from).fts += o.ftsAmount;
          this.acct(o.seller).usdt += o.totalPriceU;
          o.status = 2;
        }
        return okR();
      }
      if (fn === 'createOrder') {
        if (apply) this.addOrder(from, Number(formatUnits(args[0], 18)), Number(formatUnits(args[1], 18)), 1);
        return okR(coder.encode(['uint256'], [BigInt(this.nextOrderId)]));
      }
      if (fn === 'cancelOrder') {
        const o = this.orders.get(Number(args[0]));
        if (!o || o.seller !== lc(from) || o.status !== 1) return fail('not your active order');
        if (apply) o.status = 3;
        return okR();
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.PAIR)) {
      parsed = tryParse(IF.pair);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'getReserves') return okR(coder.encode(['uint112', 'uint112', 'uint32'], [this.pair.r0, this.pair.r1, BigInt(this.timestamp)]));
      if (parsed.name === 'token0') return okR(coder.encode(['address'], [this.pair.token0]));
      if (parsed.name === 'token1') return okR(coder.encode(['address'], [this.pair.token0 === ADDR.TOKEN ? ADDR.USDT : ADDR.TOKEN]));
      if (parsed.name === 'totalSupply') return okR(coder.encode(['uint256'], [this.pairSupply]));
      return fail('unknown fn');
    }
    if (to === lc(ADDR.FSTAR_PAIR)) {
      parsed = tryParse(IF.pair);
      if (!parsed) return fail('unknown selector');
      const fp = this.fstarPair;
      if (parsed.name === 'getReserves') return okR(coder.encode(['uint112', 'uint112', 'uint32'], [fp.r0, fp.r1, BigInt(this.timestamp)]));
      if (parsed.name === 'token0') return okR(coder.encode(['address'], [fp.token0]));
      if (parsed.name === 'token1') return okR(coder.encode(['address'], [fp.token1]));
      if (parsed.name === 'totalSupply') return okR(coder.encode(['uint256'], [fp.supply]));
      return fail('unknown fn');
    }
    // ---- v1.14.0: V9 新版仓位金库(矿机) ----
    if (to === lc(ADDR.V9_POSITION_VAULT)) {
      parsed = tryParse(IF.v9PositionVault);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      const ZERO_POS = [ADDR.ZERO, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false, 0, ADDR.ZERO, 0n];
      const activeIdsOf = (addr) => Array.from(this.v9Positions.values()).filter(p => p.account === lc(addr) && p.lockActive).map(p => BigInt(p.id));
      const allIdsOf = (addr) => Array.from(this.v9Positions.values()).filter(p => p.account === lc(addr)).map(p => BigInt(p.id));
      if (fn === 'activePositionCount') return okR(coder.encode(['uint256'], [BigInt(activeIdsOf(args[0]).length)]));
      if (fn === 'activePositionIdsOf') { const ids = activeIdsOf(args[0]); return okR(coder.encode(['uint256'], [ids[Number(args[1])] ?? 0n])); }
      if (fn === 'positionIdsOf') { const ids = allIdsOf(args[0]); return okR(coder.encode(['uint256'], [ids[Number(args[1])] ?? 0n])); }
      if (fn === 'positions') {
        const p = this.v9Positions.get(String(args[0]));
        if (!p) return okR(coder.encode(['address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool', 'uint8', 'address', 'uint256'], ZERO_POS));
        return okR(coder.encode(['address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool', 'uint8', 'address', 'uint256'],
          [p.account, p.lpAmount, p.initialUsdtLeg, p.initialFtsLeg, p.quotaUsd, p.releasedUsd, p.startDay, p.claimedDays, p.machineDone, p.lockActive, p.source, p.offeredTo, p.transferCount]));
      }
      if (fn === 'pendingPosition') return okR(coder.encode(['uint256'], [0n]));
      if (fn === 'claimPosition' || fn === 'claimAllPositions') return okR();
      if (fn === 'withdrawPosition') {
        const p = this.v9Positions.get(String(args[0]));
        if (!p) return fail('position not found');
        if (p.account !== lc(from)) return fail('not position owner');
        if (!p.lockActive) return fail('position not active');
        if (this.pairSupply <= 0n) return fail('pair supply zero');
        const outUsdt = (p.lpAmount * this.pair.r1) / this.pairSupply;
        const outFts = (p.lpAmount * this.pair.r0) / this.pairSupply;
        if (outUsdt < BigInt(args[1])) return fail('slippage: USDT below min');
        if (outFts < BigInt(args[2])) return fail('slippage: FTS below min');
        if (apply) {
          const a = this.acct(from); a.usdt += outUsdt; a.fts += outFts;
          p.lockActive = false; p.machineDone = true; p.lpAmount = 0n; p.releasedUsd = p.quotaUsd;
        }
        return okR();
      }
      return fail('unknown fn');
    }
    // ---- v1.14.0: V9 老版游戏锁仓 ----
    if (to === lc(ADDR.V9_GAME_LOCK_V7) || to === lc(ADDR.V9_LEGACY_GAME_LOCK_V7)) {
      parsed = tryParse(IF.gameLockV7);
      if (!parsed) return fail('unknown selector');
      const key = to + '|' + lc(from);
      if (parsed.name === 'gameLockOf') {
        const g = this.gameLocks.get(to + '|' + lc(parsed.args[0]));
        if (!g) return okR(coder.encode(['uint256', 'uint256', 'uint256', 'bool'], [0n, 0n, 0n, false]));
        return okR(coder.encode(['uint256', 'uint256', 'uint256', 'bool'], [g.lpAmount, g.usdtLeg, g.ftsLeg, g.active]));
      }
      if (parsed.name === 'withdrawGameLP') {
        const g = this.gameLocks.get(key);
        if (!g || !g.active) return fail('no active game lock');
        if (apply) {
          const a = this.acct(from); a.usdt += g.usdtLeg; a.fts += g.ftsLeg;
          g.active = false; g.lpAmount = 0n;
        }
        return okR();
      }
      return fail('unknown fn');
    }
    // ---- v1.14.0: FStar 仓位金库(子币矿机) ----
    if (to === lc(ADDR.FSTAR_POSITION_VAULT)) {
      parsed = tryParse(IF.fstarPositionVault);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      const allIdsOf = (addr) => Array.from(this.fstarPositions.values()).filter(p => p.owner === lc(addr)).map(p => BigInt(p.id));
      if (fn === 'activePositionCount') return okR(coder.encode(['uint256'], [BigInt(Array.from(this.fstarPositions.values()).filter(p => p.owner === lc(args[0]) && p.lockActive).length)]));
      if (fn === 'userPositionIds') { const ids = allIdsOf(args[0]); return okR(coder.encode(['uint256'], [ids[Number(args[1])] ?? 0n])); }
      if (fn === 'positions') {
        const p = this.fstarPositions.get(String(args[0]));
        if (!p) return okR(coder.encode(['uint256', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool'],
          [args[0], ADDR.ZERO, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]));
        return okR(coder.encode(['uint256', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool'],
          [p.id, p.owner, p.room, p.lpAmount, p.initialFtsLeg, p.initialFstarLeg, p.totalQuotaUsd, p.releasedUsd, p.totalClaimedFstar, p.startDay, p.claimedDays, p.machineDone, p.lockActive]));
      }
      if (fn === 'pendingPositionReward') return okR(coder.encode(['uint256', 'uint256', 'uint256'], [0n, 0n, 0n]));
      if (fn === 'claimPosition' || fn === 'claimAllPositions') return okR();
      if (fn === 'withdrawPosition') {
        const p = this.fstarPositions.get(String(args[0]));
        if (!p) return fail('position not found');
        if (p.owner !== lc(from)) return fail('not position owner');
        if (!p.lockActive) return fail('position not active');
        const fp = this.fstarPair;
        if (fp.supply <= 0n) return fail('pair supply zero');
        const outFts = (p.lpAmount * fp.r0) / fp.supply;
        const outFstar = (p.lpAmount * fp.r1) / fp.supply;
        if (outFts < BigInt(args[1])) return fail('slippage: FTS below min');
        if (outFstar < BigInt(args[2])) return fail('slippage: FSTAR below min');
        if (apply) {
          const a = this.acct(from); a.fts += outFts; a.fstar = (a.fstar || 0n) + outFstar;
          p.lockActive = false; p.machineDone = true; p.lpAmount = 0n; p.releasedUsd = p.totalQuotaUsd;
        }
        return okR();
      }
      return fail('unknown fn');
    }
    // ---- v1.14.0: FStar 矿机金库(可选数据源) ----
    if (to === lc(ADDR.FSTAR_MINING_VAULT)) {
      parsed = tryParse(IF.fstarMiningVault);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'pendingOf') return okR(coder.encode(['uint256'], [0n]));
      if (parsed.name === 'machineOf') {
        const m = this.fstarMachines.get(lc(parsed.args[0]));
        if (!m) return okR(coder.encode(['uint256', 'uint256', 'uint256', 'uint256', 'bool'], [0n, 0n, 0n, 0n, false]));
        return okR(coder.encode(['uint256', 'uint256', 'uint256', 'uint256', 'bool'], [m.quotaUsd, m.releasedUsd, m.startDay, m.claimedDays, m.active]));
      }
      return fail('unknown fn');
    }
    return fail('no such contract');
  }

  // ---------- 交易上链 ----------
  sendRaw(raw, nodeStats) {
    const tx = Transaction.from(raw);
    const from = tx.from;
    const a = this.acct(from);
    if (tx.nonce < a.nonce) { const e = new Error('nonce too low: address ' + from + ', tx: ' + tx.nonce + ' state: ' + a.nonce); e.code = 'NONCE_EXPIRED'; throw e; }
    const sim = this.simulate(tx.to, tx.data, from, tx.value, false);
    if (!sim.ok) { const e = new Error('execution reverted: ' + sim.reason); e.code = 'CALL_EXCEPTION'; e.data = sim.data; throw e; }
    const hash = tx.hash;
    if (this.dropNextSend) {
      // 模拟"广播成功但被 mempool 丢弃": 返回 hash、pending nonce +1、永远没有 receipt
      this.dropNextSend = false;
      a.unmined.set(tx.nonce, hash);
      this.txs.set(hash, { dropped: true, from, to: tx.to, fn: '?', value: tx.value });
      return hash;
    }
    // 即时打包: 应用到世界状态并推进一个区块
    this.simulate(tx.to, tx.data, from, tx.value, true);
    a.nonce = tx.nonce + 1;
    // 清掉同 nonce 的 dropped 记录(被替换)
    if (a.unmined.has(tx.nonce)) a.unmined.delete(tx.nonce);
    this.height += 1; this.timestamp += 3;
    let fnName = 'transfer-native', args = [], extra = {};
    try {
      const p = this.parseTxAny(tx.to, tx.data);
      if (p) {
        fnName = p.name; args = [...p.args].map(String);
        if (fnName === 'enterQueueWithPermit') {
          if (lc(tx.to) === lc(ADDR.FSTAR_QUEUE)) {
            const pm = p.args[1];
            extra = {
              referrer: null,
              signature: String(p.args[2]),
              permit: { player: lc(pm.player), room: Number(pm.room), round: String(pm.round), expiry: String(pm.expiry), nonce: String(pm.nonce) }
            };
          } else {
            const pm = p.args[2];
            extra = {
              referrer: lc(p.args[1]),
              signature: String(p.args[3]),
              permit: { player: lc(pm.player), room: Number(pm.room), round: String(pm.round), expiry: String(pm.expiry), nonce: String(pm.nonce) }
            };
          }
        }
      }
    } catch (e) { }
    this.stats.sends.push(Object.assign({ hash, from: lc(from), to: lc(tx.to), fn: fnName, args, value: tx.value.toString(), height: this.height, gasPrice: (tx.gasPrice || 0n).toString(), gasLimit: tx.gasLimit ? tx.gasLimit.toString() : null }, extra));
    this.stats.bySelector[fnName] = (this.stats.bySelector[fnName] || 0) + 1;
    this.txs.set(hash, {
      from, to: tx.to, fn: fnName,
      receipt: {
        status: '0x1', blockNumber: hex(this.height), blockHash: id('blk' + this.height),
        transactionHash: hash, transactionIndex: '0x0', from: tx.from, to: tx.to,
        contractAddress: null, gasUsed: hex(tx.gasLimit / 2n), cumulativeGasUsed: hex(tx.gasLimit / 2n),
        effectiveGasPrice: hex(tx.gasPrice || 0n), logsBloom: '0x' + '00'.repeat(256), logs: [], type: '0x0',
        root: undefined
      }
    });
    // WS 推块(交易确认驱动 tx.wait)
    const blk = { number: hex(this.height), hash: id('blk' + this.height), parentHash: id('blk' + (this.height - 1)), timestamp: hex(this.timestamp) };
    for (const sub of this.wsSubs) { try { sub(blk); } catch (e) { } }
    return hash;
  }
  parseTxAny(to, data) {
    for (const i of Object.values(IF)) { try { const p = i.parseTransaction({ data, value: 0n }); if (p) return p; } catch (e) { } }
    return null;
  }
  receipt(hash) { const t = this.txs.get(hash); return t && t.receipt ? t.receipt : null; }
}

// ---------- 模拟官方许可 API（/api/entry-permit 与 /api/fstar-permit） ----------
// 与真实生产探测到的契约一致：
//   POST {base}/challenge {wallet} → 200 {wallet, message, expiresAt}
//   POST {base}/session   {wallet, signature} → 200 {token, expiresAt}；重放/过期 → 401 {error:"CHALLENGE_EXPIRED"}
//   POST {base}/permit    {room} Bearer → 200 {permit:{player,room,round,expiry,nonce}, signature, signer}
//            或 403 {error:"CAPTCHA_REQUIRED"/"CAPTCHA_FAILED", details:{captchaId, imageDataUrl, prompt}}
//            或 401 {error:"SESSION_EXPIRED"} / 400 {error:"BAD_ROOM"} / 404 {error:"not_found"}
//   POST {base}/captcha/refresh Bearer (V9 任意 body；FStar 必须 {room}) → 200 {captchaId, imageDataUrl, prompt}
// 不发 429（真实接口用 CAPTCHA_REQUIRED 升级验证码，而不是限流）。
const CAPTCHA_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

class MockPermitApi {
  constructor(world, { captcha = null, raceSessions = 0, expireSessionOnPermit = 0, permitDelayMs = 0, rejectWallet = null, nginx403First = 0 } = {}) {
    this.world = world;
    // v1.14.0: 接下来 N 个 HTTP 请求原样返回 nginx 裸 403 HTML(模拟直连/代理 IP 被封) → 触发换 IP
    this.nginx403Left = Math.max(0, Number(nginx403First) || 0);
    this.stats = this.stats || {};
    // v1.12.0: 合成夹具 —— 这些钱包在 /permit 一律收到应用层 JSON 403(用于验证“多干净代理仍被拒 → 钱包受限”归因; 非 fatris 已验证错误码)
    this.rejectWallets = new Set(Array.from(rejectWallet || [], (x) => String(x).toLowerCase()));
    // captcha 配置: null=不需要验证码；{ answer:'ABCD', mode:'always'|'after', after:N }
    this.captcha = captcha;
    // v1.11.0 并发/故障注入:
    //   raceSessions: 接下来 N 次 /session 模拟"被别的浏览器/页面抢先重新登录覆盖挑战" → 401 BAD_LOGIN_SIGNATURE
    //   expireSessionOnPermit: 接下来 N 次 /permit 模拟会话过期 → 401 SESSION_EXPIRED(需重新登录)
    //   permitDelayMs: /permit 响应延迟(用于验证 V9/FStar 并行入场: 两路许可请求同时在飞)
    this.raceLeft = Number(raceSessions) || 0;
    this.expireOnPermitLeft = Number(expireSessionOnPermit) || 0;
    this.permitDelayMs = Number(permitDelayMs) || 0;
    this.server = null;
    this.url = null;
    this.sessions = new Map();      // token -> {channel, wallet, expiresAt}
    this.challengeHistory = new Map(); // channel|wallet -> [{message, expiresAt, used, superseded}] (最新在末尾)
    this.captchas = new Map();      // id -> {channel, wallet, room, answer, used}
    this.seq = 0;
    this.stats = {
      challenges: 0, sessions: 0, permits: 0, refreshes: 0, captchaRequired: 0, captchaFailed: 0, expired: 0,
      races: 0, sessionExpired: 0, badLoginSignature: 0,
      inflightPermits: 0, peakConcurrentPermits: 0,
      requests: []
    };
  }
  _pushChallenge(channel, wallet, message, expiresAt) {
    const key = channel + '|' + wallet;
    const list = this.challengeHistory.get(key) || [];
    for (const c of list) c.superseded = true;       // 新挑战使旧挑战失效(与生产一致)
    const rec = { message, expiresAt, used: false, superseded: false };
    list.push(rec);
    while (list.length > 6) list.shift();
    this.challengeHistory.set(key, list);
    return rec;
  }
  base(channel) { return this.url + (channel === 'fstar' ? '/api/fstar-permit' : '/api/entry-permit'); }
  _newCaptcha(channel, wallet, room) {
    const idc = 'cap_' + (++this.seq) + '_' + crypto.randomBytes(4).toString('hex');
    const answer = (this.captcha && this.captcha.answer) || 'ABCD';
    const c = { id: idc, channel, wallet, room, answer, used: false, imageDataUrl: 'data:image/png;base64,' + CAPTCHA_PNG_B64, prompt: '请输入图片中的字符' };
    this.captchas.set(idc, c);
    return c;
  }
  _session(token) {
    if (!token) return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    if (s.expiresAt <= Date.now()) { this.sessions.delete(token); this.stats.expired++; return null; }
    return s;
  }
  async listen() {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', async () => {
        if (this.nginx403Left > 0) {
          this.nginx403Left--;
          this.stats.nginx403 = (this.stats.nginx403 || 0) + 1;
          this.stats.requests.push({ method: req.method, path: req.url, nginx403: true });
          res.writeHead(403, { 'Content-Type': 'text/html' });
          res.end('<html><head><title>403 Forbidden</title></head><body><center><h1>403 Forbidden</h1></center><hr><center>nginx</center></body></html>');
          return;
        }
        let out;
        const isPermit = /\/permit$/.test(String(req.url || '').split('?')[0]);
        if (isPermit) {
          this.stats.inflightPermits++;
          this.stats.peakConcurrentPermits = Math.max(this.stats.peakConcurrentPermits, this.stats.inflightPermits);
        }
        try { out = await this._route(req, raw); }
        catch (e) { out = { status: 500, body: { error: 'INTERNAL', message: String(e && e.message || e) } }; }
        finally { if (isPermit) this.stats.inflightPermits = Math.max(0, this.stats.inflightPermits - 1); }
        try {
          res.writeHead(out.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out.body));
        } catch (e) { }
      });
    });
    await new Promise(r => this.server.listen(0, '127.0.0.1', r));
    this.url = 'http://127.0.0.1:' + this.server.address().port;
    return this;
  }
  async close() {
    try { this.server && this.server.closeAllConnections && this.server.closeAllConnections(); } catch (e) { }
    if (this.server) await new Promise(r => { const t = setTimeout(r, 1500); try { this.server.close(() => { clearTimeout(t); r(); }); } catch (e) { clearTimeout(t); r(); } });
    this.server = null;
  }
  async _route(req, raw) {
    const json = (status, body) => ({ status, body });
    const u = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/api\/(entry-permit|fstar-permit)(\/[a-z/]+)?$/.exec(u.pathname);
    const rec = { method: req.method, path: u.pathname, headers: Object.assign({}, req.headers), body: null };
    this.stats.requests.push(rec);
    if (!m) return json(404, { error: 'not_found', message: 'not found' });
    const channel = m[1] === 'fstar-permit' ? 'fstar' : 'v9';
    const action = m[2] || '';
    if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED', message: 'POST only' });
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch (e) { return json(400, { error: 'BAD_REQUEST', message: '请求体不是 JSON' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'BAD_REQUEST', message: '请求体必须是对象' });
    rec.body = body;
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const walletOf = (w) => String(w || '').toLowerCase();

    if (action === '/challenge') {
      const wallet = String(body.wallet || '');
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return json(400, { error: 'BAD_WALLET', message: '钱包地址无效' });
      this.stats.challenges++;
      const nonce = crypto.randomBytes(8).toString('hex');
      const message = channel === 'fstar'
        ? `FStar 入场许可登录\n钱包：${wallet}\nNonce：${nonce}\n只验证钱包登录，不授权代币、不发起交易。`
        : `FTS V9.1 许可登录\n钱包：${wallet}\nNonce：${nonce}\n只验证钱包登录，不授权代币、不发起交易。`;
      const expiresAt = nowMs + 5 * 60 * 1000;
      this._pushChallenge(channel, walletOf(wallet), message, expiresAt);
      return json(200, { wallet, message, expiresAt });
    }

    if (action === '/session') {
      const wallet = walletOf(body.wallet);
      if (!/^0x[0-9a-f]{40}$/.test(wallet)) return json(400, { error: 'BAD_WALLET', message: '钱包地址无效' });
      // 并发登录覆盖: 另一个浏览器/页面抢先请求了 /challenge → 本次提交的旧签名失效(生产实测 BAD_LOGIN_SIGNATURE)
      if (this.raceLeft > 0) {
        this.raceLeft--;
        this.stats.races++;
        const nonce = crypto.randomBytes(8).toString('hex');
        const raceMsg = channel === 'fstar'
          ? `FStar 入场许可登录\n钱包：${body.wallet}\nNonce：${nonce}\n只验证钱包登录，不授权代币、不发起交易。`
          : `FTS V9.1 许可登录\n钱包：${body.wallet}\nNonce：${nonce}\n只验证钱包登录，不授权代币、不发起交易。`;
        this._pushChallenge(channel, wallet, raceMsg, nowMs + 5 * 60 * 1000);   // 旧挑战被标记 superseded
      }
      const sig = String(body.signature || '');
      const list = this.challengeHistory.get(channel + '|' + wallet) || [];
      let matched = null;
      for (let i = list.length - 1; i >= 0; i--) {
        let rec = null;
        try { rec = verifyMessage(list[i].message, sig); } catch (e) { rec = null; }
        if (rec && lc(rec) === wallet) { matched = list[i]; break; }
      }
      if (!matched) return json(401, { error: 'INVALID_SIGNATURE', message: '签名校验失败' });
      if (matched.used) return json(401, { error: 'CHALLENGE_EXPIRED', message: '登录挑战已过期' });
      if (matched.superseded) { this.stats.badLoginSignature++; return json(401, { error: 'BAD_LOGIN_SIGNATURE', message: '登录签名对应的挑战已被新的登录覆盖' }); }
      if (nowMs > matched.expiresAt) return json(401, { error: 'CHALLENGE_EXPIRED', message: '登录挑战已过期' });
      matched.used = true;   // 一次性挑战：重放同一个签名 → CHALLENGE_EXPIRED（与真实生产探测一致）
      this.stats.sessions++;
      const token = 'tok_' + crypto.randomBytes(16).toString('hex');
      // V9 返回毫秒；FStar 返回秒（验证引擎的 expiresAt 归一化）
      const expiresAt = channel === 'fstar' ? nowSec + 86400 : nowMs + 86400 * 1000;
      this.sessions.set(token, { channel, wallet, expiresAt: channel === 'fstar' ? expiresAt * 1000 : expiresAt });
      return json(200, { token, expiresAt });
    }

    // 以下所有接口都需要 Bearer 会话
    const auth = String(req.headers['authorization'] || '');
    const token = (/^Bearer\s+(.+)$/i.exec(auth) || [])[1] || null;
    const sess = this._session(token);
    if (!sess || sess.channel !== channel) return json(401, { error: 'SESSION_EXPIRED', message: '登录已过期，请重新连接钱包' });

    if (action === '/captcha/refresh') {
      if (channel === 'fstar') {
        // 官方 FStar 前端刷新验证码时带 {room}；V9 传 {}
        const rm = Number(body.room);
        if (body.room === undefined || body.room === null || !Number.isInteger(rm) || rm < 0 || rm > 255) {
          return json(400, { error: 'BAD_REQUEST', message: 'FStar 刷新验证码需要 {room}' });
        }
      }
      this.stats.refreshes++;
      const c = this._newCaptcha(channel, sess.wallet, Number(body.room ?? -1));
      return json(200, { captchaId: c.id, imageDataUrl: c.imageDataUrl, prompt: c.prompt, expiresAt: nowMs + 5 * 60 * 1000 });
    }

    if (action === '/permit') {
      if (this.permitDelayMs > 0) await new Promise(r => setTimeout(r, this.permitDelayMs));
      if (this.expireOnPermitLeft > 0) {
        this.expireOnPermitLeft--; this.stats.sessionExpired++;
        this.sessions.delete(token);
        return json(401, { error: 'SESSION_EXPIRED', message: '登录已过期，请重新连接钱包' });
      }
      const room = Number(body.room);
      if (!Number.isInteger(room) || room < 0 || room > 255) return json(400, { error: 'BAD_ROOM', message: '房间无效' });
      const cfg = channel === 'fstar' ? this.world.fstarRooms[room] : this.world.rooms[room];
      if (!cfg) return json(400, { error: 'BAD_ROOM', message: '房间无效' });
      const round = channel === 'fstar' ? (this.world.fstarCurrentRound[room] || 0) : (this.world.currentRound[room] || 0);
      const rd = round > 0 ? (channel === 'fstar' ? this.world.fstarRound(room, round) : this.world.round(room, round)) : null;
      if (!rd) return json(404, { error: 'not_found', message: '当前没有开放轮次' });
      if (this.rejectWallets.has(sess.wallet)) { this.stats.walletRejected = (this.stats.walletRejected || 0) + 1; return json(403, { error: 'WALLET_REJECTED', message: '钱包已被限制(合成夹具, 非 fatris 已验证错误码)' }); }

      // 验证码闸门（可选）：mode=always 每次都要；mode=after 在签发 N 张后开始要求
      const needCaptcha = this.captcha && (this.captcha.mode === 'always' || (this.captcha.mode === 'after' && this.stats.permits >= Number(this.captcha.after || 0)));
      if (needCaptcha) {
        const hasAnswer = body.captchaId !== undefined && body.captchaAnswer !== undefined;
        if (!hasAnswer) {
          const c = this._newCaptcha(channel, sess.wallet, room);
          this.stats.captchaRequired++;
          return json(403, { error: 'CAPTCHA_REQUIRED', message: '请完成验证码', details: { captchaId: c.id, imageDataUrl: c.imageDataUrl, prompt: c.prompt } });
        }
        const cap = this.captchas.get(String(body.captchaId));
        if (!cap || cap.channel !== channel || cap.used) {
          const c = this._newCaptcha(channel, sess.wallet, room);
          this.stats.captchaRequired++;
          return json(403, { error: 'CAPTCHA_REQUIRED', message: '验证码已失效，请重新作答', details: { captchaId: c.id, imageDataUrl: c.imageDataUrl, prompt: c.prompt } });
        }
        cap.used = true;
        if (String(body.captchaAnswer).trim().toUpperCase() !== String(cap.answer).toUpperCase()) {
          this.stats.captchaFailed++;
          const c = this._newCaptcha(channel, sess.wallet, room);
          return json(403, { error: 'CAPTCHA_FAILED', message: '验证码错误', details: { captchaId: c.id, imageDataUrl: c.imageDataUrl, prompt: c.prompt } });
        }
      }

      const signer = channel === 'fstar' ? this.world.fstarPermitSigner : this.world.permitSigner;
      const ikey = `${channel}|${sess.wallet}|${room}|${round}`;
      let rec = this.world.issuedPermits.get(ikey);
      const live = rec && BigInt(rec.permit.expiry) > BigInt(nowSec + 2) && !this.world.usedPermits.has(permitKey(channel, rec.permit));
      if (!live) {
        const nonce = rec ? Number(rec.permit.nonce) + 1 : 0;   // 上一张已用/已过期 → 换新 nonce
        const permit = {
          player: getAddress(sess.wallet),
          room,
          round: String(round),
          expiry: String(nowSec + 120),
          nonce: String(nonce)
        };
        const signature = await signer.signMessage(getBytes(permitDigest(channel, permit)));
        rec = { permit, signature };
        this.world.issuedPermits.set(ikey, rec);
      }
      this.stats.permits++;
      return json(200, { permit: rec.permit, signature: rec.signature, signer: signer.address });
    }

    return json(404, { error: 'not_found', message: 'not found' });
  }
}

// ---------- 模拟官网站点(用于推荐关系绑定 API / 网页探测等场景) ----------
// GET /api/game-stats/bindings/user/<addr> → { bound:true, referrer } 或 { bound:false }
class MockSite {
  constructor({ pages = {}, bindings = {} } = {}) {
    this.pages = Object.assign({}, pages);
    this.bindings = new Map(Object.entries(bindings).map(([k, v]) => [lc(k), v]));
    this.server = null;
    this.url = null;
    this.stats = { requests: [] };
  }
  setBinding(addr, referrer) { this.bindings.set(lc(addr), referrer); }
  async listen() {
    this.server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      this.stats.requests.push({ method: req.method, path: u.pathname });
      const m = /^\/api\/game-stats\/bindings\/user\/(0x[0-9a-fA-F]{40})$/.exec(u.pathname);
      if (m) {
        const ref = this.bindings.get(lc(m[1]));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ref ? { bound: true, referrer: ref } : { bound: false }));
        return;
      }
      const p = this.pages[u.pathname];
      if (p !== undefined) {
        res.writeHead(200, { 'Content-Type': /\.js$/.test(u.pathname) ? 'application/javascript' : 'text/html; charset=utf-8' });
        res.end(typeof p === 'function' ? p(req) : p);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    await new Promise(r => this.server.listen(0, '127.0.0.1', r));
    this.url = 'http://127.0.0.1:' + this.server.address().port;
    return this;
  }
  async close() {
    try { this.server && this.server.closeAllConnections && this.server.closeAllConnections(); } catch (e) { }
    if (this.server) await new Promise(r => { const t = setTimeout(r, 1500); try { this.server.close(() => { clearTimeout(t); r(); }); } catch (e) { clearTimeout(t); r(); } });
    this.server = null;
  }
}

// ---------- RPC 分发 ----------
function makeDispatcher(world, node) {
  return async function dispatch(req) {
    const { method, params = [] } = req;
    node.stats.requests++;
    // 故障注入
    if (node.profile === 'http429') {
      // HTTP 层 429: ethers v6 会内部静默重试, 引擎侧表现为 TIMEOUT -> 走 isNetworkErr 冷却路径
      return { __http: 429, error: { code: -32005, message: 'Too Many Requests: rate limit exceeded' } };
    }
    if (node.profile === 'rpcRateLimit') {
      // JSON-RPC 层限流(HTTP 200 + error): ethers 抛 SERVER_ERROR -> 命中引擎 isRateLimited 专用路径
      return { error: { code: -32005, message: 'Too Many Requests: rate limit exceeded' } };
    }
    if (node.profile === 'blackhole') {
      await new Promise(r => setTimeout(r, 30000));
    }
    const err = (code, message, data) => ({ error: { code, message, ...(data ? { data } : {}) } });
    switch (method) {
      case 'eth_chainId': return { result: '0x38' };
      case 'net_version': return { result: '56' };
      case 'eth_syncing': return { result: false };
      case 'eth_blockNumber': return { result: hex(node.profile === 'staleState' ? Math.max(0, world.height - 5) : world.height) };
      case 'eth_gasPrice': return { result: hex(parseUnits('1', 'gwei')) };
      case 'eth_maxPriorityFeePerGas': return { result: hex(parseUnits('0.5', 'gwei')) };
      case 'eth_getBlockByNumber': {
        // v1.12.0: staleState 节点 —— 块高/读取整体滞后 5 个块(模拟“状态读取滞后/陈旧”的静默失败)
        const curH = node.profile === 'staleState' ? Math.max(0, world.height - 5) : world.height;
        const num = params[0] === 'latest' || params[0] === 'pending' ? curH : parseInt(params[0], 16);
        if (num > curH) return { result: null };
        return {
          result: {
            hash: id('blk' + num), parentHash: id('blk' + (num - 1)), number: hex(num),
            timestamp: hex(world.timestamp), gasLimit: hex(140000000n), gasUsed: hex(70000000n),
            miner: ADDR.ZERO, extraData: '0x', logsBloom: '0x' + '00'.repeat(256),
            baseFeePerGas: null, transactions: [], sha3Uncles: '0x' + '00'.repeat(32),
            stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32), transactionsRoot: '0x' + '00'.repeat(32),
            difficulty: '0x2', totalDifficulty: '0x2', size: '0x100', nonce: '0x0000000000000000', mixHash: '0x' + '00'.repeat(32), uncles: []
          }
        };
      }
      case 'eth_getBalance': return { result: hex(world.acct(params[0]).bnb) };
      case 'eth_getTransactionCount': {
        const a = world.acct(params[0]);
        const tag = params[1] || 'latest';
        return { result: hex(tag === 'pending' ? a.nonce + a.unmined.size : a.nonce) };
      }
      case 'eth_getCode': return { result: CODE[lc(params[0])] || '0x' };
      case 'eth_getStorageAt': return { result: '0x' + '00'.repeat(32) };
      case 'eth_call': {
        node.stats.inflight++; node.stats.peakInflight = Math.max(node.stats.peakInflight, node.stats.inflight);
        try {
          world.stats.calls++;
          const { to, data, from, value } = params[0] || {};
          // 半残节点: 块高/USDT 能读，队列合约 eth_call 明确拒绝(v1.8.5 事故复现)
          if (node.profile === 'queueCallUnsupported' && lc(to || '') === lc(ADDR.QUEUE)) {
            return err(-32601, 'The method eth_call is not supported.');
          }
          if (node.failCalls.has(lc(to) + ':' + (data || '').slice(0, 10))) {
            return err(-32603, node.failCalls.get(lc(to) + ':' + (data || '').slice(0, 10)));
          }
          if (node.profile === 'staleState' && lc(to || '') === lc(ADDR.QUEUE) && String(data || '').startsWith(EXPECTED_ROUND_SEL)) {
            const room = Number(BigInt('0x' + String(data).slice(10, 74)));
            const cur = Number(world.currentRound[room]) || 0;
            return { result: coder.encode(['uint256'], [BigInt(Math.max(0, cur - 1))]) };
          }
          const sim = world.simulate(to, data || '0x', from || ADDR.ZERO, value ? BigInt(value) : 0n, false);
          if (!sim.ok) return sim.data ? err(3, 'execution reverted: ' + sim.reason, sim.data) : err(3, 'execution reverted: ' + sim.reason);
          return { result: sim.result };
        } finally { node.stats.inflight--; }
      }
      case 'eth_estimateGas': {
        world.stats.estimate++;
        const { to, data, from, value } = params[0] || {};
        if (node.profile === 'queueCallUnsupported' && lc(to || '') === lc(ADDR.QUEUE)) {
          return err(-32601, 'The method eth_call is not supported.');
        }
        const sim = world.simulate(to, data || '0x', from || ADDR.ZERO, value ? BigInt(value) : 0n, false);
        if (!sim.ok) return sim.data ? err(3, 'execution reverted: ' + sim.reason, sim.data) : err(3, 'execution reverted: ' + sim.reason);
        return { result: hex(300000) };
      }
      case 'eth_sendRawTransaction': {
        node.stats.inflight++; node.stats.peakInflight = Math.max(node.stats.peakInflight, node.stats.inflight);
        try {
          if (node.dropSends) return err(-32000, 'transaction underpriced');
          // v1.12.0 静默失败夹具: silentDrop = 返回看似正常的 txHash 但根本不广播(链上无回执, nonce 不推进)
          if (node.profile === 'silentDrop') { node.stats.silentDropped = (node.stats.silentDropped || 0) + 1; try { return { result: Transaction.from(params[0]).hash }; } catch (e) { return err(-32000, 'invalid raw tx: ' + e.message); } }
          const hash = world.sendRaw(params[0], node.stats);
          return { result: hash };
        } catch (e) {
          if (e.code === 'NONCE_EXPIRED') return err(-32000, 'nonce too low: ' + e.message);
          return e.data ? err(3, 'execution reverted: ' + e.reason || e.message, e.data) : err(-32000, e.message);
        } finally { node.stats.inflight--; }
      }
      case 'eth_getTransactionReceipt': {
        // v1.12.0 静默失败夹具: silentHiddenReceipt = 交易已真实上链但本节点查不到回执(tx.wait 超时;
        // 必须换节点按 txHash 核验, 绝不能重发)
        if (node.profile === 'silentHiddenReceipt') return { result: null };
        const r = world.receipt(params[0]);
        return { result: r || null };
      }
      case 'eth_getTransactionByHash': {
        if (node.profile === 'silentHiddenReceipt') return { result: null };
        const t = world.txs.get(params[0]);
        if (!t || !t.receipt) return { result: null };
        return { result: { hash: params[0], blockNumber: t.receipt.blockNumber, blockHash: t.receipt.blockHash, from: t.receipt.from, to: t.receipt.to, gas: hex(300000), gasPrice: hex(parseUnits('0.05', 'gwei')), input: '0x', nonce: '0x0', transactionIndex: '0x0', value: '0x0', type: '0x0', v: '0x0', r: '0x1', s: '0x2' } };
      }
      case 'eth_getLogs': return { result: [] };
      case 'eth_feeHistory': return { result: { oldestBlock: hex(world.height), baseFeePerGas: [null, null], gasUsedRatio: [0.5], reward: [['0x12a05f200', '0x12a05f200']] } };
      case 'eth_subscribe': return { result: node.__subId || (node.__subId = id('sub' + Math.random())) };
      case 'eth_unsubscribe': return { result: true };
      default: return err(-32601, 'The method ' + method + ' does not exist/is not available');
    }
  };
}

// ---------- 节点(HTTP + 可选 WS) ----------
class MockNode {
  constructor(world, { name = 'n1', profile = 'ok', ws = false } = {}) {
    this.world = world;
    this.name = name;
    this.profile = profile;      // ok | queueCallUnsupported | http429 | blackhole
    this.dropSends = false;
    this.failCalls = new Map();  // 'to:selector' -> message
    this.stats = { requests: 0, inflight: 0, peakInflight: 0 };
    this.ws = ws;
    this.httpServer = null;
    this.wsServer = null;
    this.url = null;
    this.wsUrl = null;
    this.dispatch = makeDispatcher(world, this);
  }
  setProfile(p) { this.profile = p; }
  async listen() {
    this.httpServer = http.createServer(async (req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', async () => {
        let payload;
        try { payload = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end('{}'); }
        const one = async (r) => {
          const out = await this.dispatch(r);
          if (out.__http) {
            return { __http: out.__http, body: { jsonrpc: '2.0', id: r.id, error: out.error } };
          }
          return { body: { jsonrpc: '2.0', id: r.id, ...(out.error ? { error: out.error } : { result: out.result === undefined ? null : out.result }) } };
        };
        if (Array.isArray(payload)) {
          const outs = await Promise.all(payload.map(one));
          const bad = outs.find(o => o.__http);
          res.writeHead(bad ? bad.__http : 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(outs.map(o => o.body)));
        } else {
          const o = await one(payload);
          res.writeHead(o.__http || 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(o.body));
        }
      });
    });
    await new Promise(r => this.httpServer.listen(0, '127.0.0.1', r));
    const port = this.httpServer.address().port;
    this.url = 'http://127.0.0.1:' + port;
    if (this.ws) {
      await this.startWs(0);
    }
    return this;
  }
  // 启动(或重启) WS 服务; restartWs 用原端口重建，模拟"WS 闪断后恢复"
  async startWs(port) {
    this.wsServer = new WebSocketServer({ port, host: '127.0.0.1' });
    await new Promise(r => this.wsServer.once('listening', r));
    this.wsPort = this.wsServer.address().port;
    this.wsUrl = 'ws://127.0.0.1:' + this.wsPort;
    const worldSubs = this.world.wsSubs;
    this.wsServer.on('connection', (sock) => {
      let pusher = null;
      sock.on('message', async (buf) => {
        let msg; try { msg = JSON.parse(String(buf)); } catch (e) { return; }
        const handle = async (r) => {
          if (r.method === 'eth_subscribe' && (r.params || []).includes('newHeads')) {
            const subId = id('sub' + Math.random() + r.id);
            pusher = (blk) => { try { sock.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: subId, result: blk } })); } catch (e) { } };
            worldSubs.add(pusher);
            return { jsonrpc: '2.0', id: r.id, result: subId };
          }
          const out = await this.dispatch(r);
          return { jsonrpc: '2.0', id: r.id, ...(out.error ? { error: out.error } : { result: out.result === undefined ? null : out.result }) };
        };
        const resp = Array.isArray(msg) ? await Promise.all(msg.map(handle)) : await handle(msg);
        try { sock.send(JSON.stringify(resp)); } catch (e) { }
      });
      sock.on('close', () => { if (pusher) worldSubs.delete(pusher); });
    });
  }
  async restartWs() {
    if (this.wsServer) {
      for (const s of this.wsServer.clients) { try { s.terminate(); } catch (e) { } }
      await new Promise(r => this.wsServer.close(r));
    }
    await this.startWs(this.wsPort);
  }
  async close() {
    try { this.httpServer && this.httpServer.closeAllConnections && this.httpServer.closeAllConnections(); } catch (e) { }
    if (this.wsServer) {
      for (const s of this.wsServer.clients) { try { s.terminate(); } catch (e) { } }
      await new Promise(r => { this.wsServer.close(r); });
    }
    if (this.httpServer) await new Promise(r => { this.httpServer.close(r); });
  }
}

// ---------- v1.12.0: 模拟 HTTP 代理（多代理调度/封禁归因 e2e 用） ----------
// mode: forward(正向转发, 绝对 URI 请求) | nginx403(nginx 裸 403 HTML) | app403(应用层 JSON 403) | blackhole(永不响应)
class MockProxy {
  constructor({ name = 'proxy', mode = 'forward', exitIp = '10.0.0.1', rotateNoChange = false, rotateToMode = 'forward', ipCheckHost = 'ip-check.local', latencyMs = 0 } = {}) {
    this.name = name;
    this.mode = mode;
    this.latencyMs = Math.max(0, Number(latencyMs) || 0);   // v1.14.0: CONNECT 隧道延迟仿真(体检延迟排序)
    this.stats = { requests: 0, forwarded: 0, blocked: 0, ipChecks: 0, rotations: 0, lastRotatedAt: 0 };
    this.exitIp = exitIp;                 // v1.14.0: 模拟代理出口 IP(同代理换 IP 验证用)
    this.rotateNoChange = rotateNoChange; // true: /__rotate 返回 200 但不换 IP(测试"换 IP 未生效"分支)
    this.rotateToMode = rotateToMode;     // 换 IP 成功后代理恢复可转发
    this.ipCheckHost = ipCheckHost;       // 经代理访问该主机的请求由代理本地返回 {"ip": exitIp}
    this.server = null;
    this.url = null;
    this.stats = { requests: 0, forwarded: 0, blocked: 0, ipChecks: 0, rotations: 0, lastRotatedAt: 0 };
  }
  setMode(m) { this.mode = m; }
  setExitIp(ip) { this.exitIp = ip; }
  rotate() {
    this.stats.rotations++;
    this.stats.lastRotatedAt = Date.now();
    if (!this.rotateNoChange) {
      this.exitIp = '10.0.0.' + (1 + ((Number(String(this.exitIp).split('.').pop()) || 1) % 250));
      if (this.rotateToMode) this.mode = this.rotateToMode;
    }
    return this.exitIp;
  }
  _control(req, res) {
    const rawUrl = String(req.url || '');
    if (/^https?:\/\//i.test(rawUrl)) {
      let abs = null;
      try { abs = new URL(rawUrl); } catch (e) { }
      if (abs && abs.hostname === this.ipCheckHost) {
        if (this.mode === 'blackhole') return true;   // 黑洞代理不响应任何请求
        this.stats.ipChecks++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ip: this.exitIp }));
        return true;
      }
      return false;
    }
    let u = null;
    try { u = new URL(rawUrl, 'http://127.0.0.1'); } catch (e) { }
    if (u && u.pathname === '/__rotate') {
      const ip = this.rotate();
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK ' + ip);
      return true;
    }
    if (u && u.pathname === '/__set-ip') {
      if (u.searchParams.get('ip')) this.exitIp = u.searchParams.get('ip');
      if (u.searchParams.get('mode')) this.mode = u.searchParams.get('mode');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(this.exitIp);
      return true;
    }
    if (u && u.pathname === '/__state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mode: this.mode, exitIp: this.exitIp, stats: this.stats }));
      return true;
    }
    return false;
  }
  async listen() {
    this.server = http.createServer((req, res) => {
      this.stats.requests++;
      if (this._control(req, res)) return;
      if (this.mode === 'nginx403') {
        this.stats.blocked++;
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>403 Forbidden</title></head><body><center><h1>403 Forbidden</h1></center><hr><center>nginx</center></body></html>');
        return;
      }
      if (this.mode === 'app403') {
        this.stats.blocked++;
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'ACCESS_DENIED', message: '应用层拒绝(测试夹具)' }));
        return;
      }
      if (this.mode === 'blackhole') return;
      let target;
      try { target = new URL(req.url); } catch (e) { res.writeHead(400); res.end('bad request'); return; }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const headers = Object.assign({}, req.headers);
        delete headers['proxy-connection'];
        const up = http.request({ host: target.hostname, port: target.port || 80, method: req.method, path: target.pathname + target.search, headers }, (ur) => {
          this.stats.forwarded++;
          res.writeHead(ur.statusCode || 502, ur.headers);
          ur.pipe(res);
        });
        up.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('bad gateway'); });
        up.end(body);
      });
    });
    // v1.13.0: CONNECT 隧道 —— 受管浏览器的本地中继与代理体检(probeProxyTunnel)走 CONNECT；各 mode 行为与普通请求一致
    this.sockets = new Set();
    this.server.on('connect', (req, clientSocket, head) => {
      this.stats.requests++;
      this.sockets.add(clientSocket);
      clientSocket.on('close', () => this.sockets.delete(clientSocket));
      clientSocket.on('error', () => { try { clientSocket.destroy(); } catch (e) { } });
      if (this.mode === 'nginx403') {
        this.stats.blocked++;
        try { clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); } catch (e) { }
        return;
      }
      if (this.mode === 'app403') {
        this.stats.blocked++;
        try { clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); } catch (e) { }
        return;
      }
      if (this.mode === 'blackhole') return;   // 永不响应
      const m = /^([^:]+):(\d+)$/.exec(String(req.url || ''));
      if (!m) { try { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { } return; }
      const startConnect = () => {
        if (clientSocket.destroyed) return;
        const up = net.connect(Number(m[2]), m[1], () => {
          this.stats.forwarded++;
          this.sockets.add(up);
          up.on('close', () => this.sockets.delete(up));
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length) up.write(head);
          up.pipe(clientSocket);
          clientSocket.pipe(up);
        });
        up.on('error', () => { try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e) { } });
      };
      if (this.latencyMs > 0) setTimeout(startConnect, this.latencyMs); else startConnect();
    });
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = 'http://127.0.0.1:' + this.server.address().port;
    return this;
  }
  async close() {
    for (const s of this.sockets || []) { try { s.destroy(); } catch (e) { } }
    try { this.server && this.server.closeAllConnections && this.server.closeAllConnections(); } catch (e) { }
    if (this.server) await new Promise((r) => { const t = setTimeout(r, 1500); try { this.server.close(() => { clearTimeout(t); r(); }); } catch (e) { clearTimeout(t); r(); } });
    this.server = null;
  }
}

// 动态注入合约代码(网页同步场景: 让"新地址"也能通过 getCode 校验)
function injectCode(addr, code) { CODE[lc(addr)] = code || '0x608060'; }

// ---------- v1.14.0: 本机出口 IP 探测服务(直连/VPN 换 IP 验证用) ----------
class MockIpCheck {
  constructor({ ip = '203.0.113.10' } = {}) {
    this.ip = ip;
    this.server = null;
    this.url = null;
    this.stats = { probes: 0, rotations: 0 };
  }
  setIp(ip) { this.ip = ip; }
  async listen() {
    this.server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/__rotate') {
        this.stats.rotations++;
        const last = Number(String(this.ip).split('.').pop()) || 10;
        this.ip = '198.51.100.' + (last % 250 + 1);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ip: this.ip }));
        return;
      }
      if (u.pathname === '/__set') {
        this.ip = u.searchParams.get('ip') || this.ip;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ip: this.ip }));
        return;
      }
      this.stats.probes++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: this.ip }));
    });
    await new Promise(r => this.server.listen(0, '127.0.0.1', r));
    this.url = 'http://127.0.0.1:' + this.server.address().port;
    return this;
  }
  async close() {
    try { this.server && this.server.closeAllConnections && this.server.closeAllConnections(); } catch (e) { }
    if (this.server) await new Promise(r => { const t = setTimeout(r, 1500); try { this.server.close(() => { clearTimeout(t); r(); }); } catch (e) { clearTimeout(t); r(); } });
    this.server = null;
  }
}

module.exports = {
  World, MockNode, MockPermitApi, MockSite, MockProxy, MockIpCheck, ADDR, IF, coder, revertData, lc, hex, injectCode, CODE,
  permitDigest, permitKey, dayKeyCn
};
