'use strict';
/**
 * FTS 多账号自动打金 - 加固版核心引擎（版本与发行包 VERSION 一致）
 * 模式: run(默认) | dry-run(只预演不上链) | selftest(只读体检, 不发任何交易)
 */

// ---------------- 依赖检查 ----------------
// 必须在 require('ethers') 之前替换全局 WebSocket：
// Node 22+ 内置的 WebSocket 只有 addEventListener，没有 .on()，而 ethers 在
// 模块加载时就把 getGlobal().WebSocket 存成了常量(_WebSocket)，之后再改全局已经无效。
try {
  const __ws = require('ws');
  const __WS = __ws.WebSocket || __ws;
  if (__WS && __WS.prototype && typeof __WS.prototype.on === 'function') globalThis.WebSocket = __WS;
} catch (e) { /* 没装 ws: 后面会退回 HTTP 轮询 */ }

let ethers;
try {
  ethers = require('ethers');
} catch (e) {
  console.error('\x1b[31m[FATAL] 缺少 ethers 依赖: ' + e.message + '\x1b[0m');
  console.error('\x1b[33m修复: cd ' + __dirname + ' && npm install ethers@6\x1b[0m');
  process.exit(20);
}

const fs = require('fs');
const path = require('path');
const { execFile, exec } = require('child_process');
// v1.9.0: V9/FStar 许可与受管浏览器引擎。构建产物把 src/v9.js 内嵌在同一次注入中并先执行；
// 源码直接运行时则从同目录 require。缺失时核心仍可做只读体检，但会拒绝真实入场。
const V9ENGINE = globalThis.__FTSV9 || (() => {
  try { return require('./v9.js'); } catch (e) { return null; }
})();

const MODE = process.argv[2] || 'run';
const DRY_RUN = MODE === 'dry-run';
const SELFTEST = MODE === 'selftest';
// v1.7.1: 引擎日志版本与发行包版本统一，不再出现两套互不相同的版本号。
// 外壳脚本把 VERSION 文件的内容通过 FTS_APP_VERSION 注入；单独运行 core.js 时回落到 1.14.0。
const APP_VERSION = process.env.FTS_APP_VERSION || '1.14.0';
const VERSION = APP_VERSION;
// 提示文案里的启动命令: Windows 上应显示 .ps1 的写法
const LAUNCH = process.env.FTS_LAUNCHER === 'ps1'
  ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1'
  : (process.env.FTS_LAUNCHER === 'bash'
    ? 'bash autofts.sh'
    : (process.platform === 'win32' ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1' : 'bash autofts.sh'));

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const WALLETS_FILE = path.join(ROOT, 'wallets.json');
const CONFIG_FILE = path.join(ROOT, 'config.json');

const num = (v, d) => (v === undefined || v === null || v === '' ? d : Number(v));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------- 配置 ----------------
// config.json 容错: 手改配置写错(比如把数组写成字符串、JSON 语法错误)时
// 不能让整个引擎崩掉，而是报错提示并用默认值继续跑
let userCfg = {};
let cfgProblems = [];
try {
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) userCfg = parsed;
    else cfgProblems.push('config.json 顶层必须是对象，已忽略');
  } catch (e) {
    cfgProblems.push(`config.json 不是合法 JSON: ${e.message} (已使用全部默认配置)`);
  }
} catch (e) { /* 没有 config.json 是正常的 */ }

// 类型安全读取：类型不对就用默认值，绝不抛异常
function cfgArr(v, dflt, name) {
  if (v === undefined || v === null) return dflt;
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
  cfgProblems.push(`config.json 的 ${name} 应该是数组或逗号分隔字符串，当前是 ${typeof v}，已用默认值 ${JSON.stringify(dflt)}`);
  return dflt;
}
function cfgNum(v, dflt, name) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  cfgProblems.push(`config.json 的 ${name} 应该是数字，当前是 "${v}"，已用默认值 ${dflt}`);
  return dflt;
}
function cfgStr(v, dflt, name) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'string') return v;
  cfgProblems.push(`config.json 的 ${name} 应该是字符串，当前是 ${typeof v}，已用默认值`);
  return dflt;
}
function cfgBool(v, dflt, name) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'n', 'off'].includes(s)) return false;
  }
  cfgProblems.push(`config.json 的 ${name} 应为布尔(true/false)，当前值无法识别，已用默认值 ${dflt}`);
  return dflt;
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

// v1.11.0: 站点入口统一从 GAME_URL（主域名或域名下任意网页）推导；
// 子币门户、市场页、许可 API 默认都跟随同一域名，不再需要用户逐个设置。
function siteOriginOf(raw, fallback = 'https://fatris.fans') {
  try { return new URL(String(raw)).origin; } catch (e) { return fallback; }
}
const SITE_ORIGIN = siteOriginOf(process.env.FTS_GAME_URL || userCfg.GAME_URL || 'https://fatris.fans/dapp/game');
const SITE_IS_DEFAULT_ORIGIN = SITE_ORIGIN === 'https://fatris.fans';
const DEFAULT_SITE_URL = (pathname, official) => SITE_IS_DEFAULT_ORIGIN ? official : SITE_ORIGIN + pathname;

const CFG = {
  // v1.9.0: 官网主队列已切到 V9；旧 V8 地址 0xe2E7... 仍可只读，但不再是入场默认。
  // 如果旧 config.json 显式存了旧 QUEUE_ADDR，不会自动覆盖（迁移时请删除该字段或改成 V9 地址）。
  // v1.11.0: SITE_DISCOVERY=true 时会从 GAME_URL 所在站点的 bundle 自动探测最新地址（见 discoverSiteConfig）。
  QUEUE_ADDR: process.env.FTS_QUEUE_ADDR || cfgStr(userCfg.QUEUE_ADDR, '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E', 'QUEUE_ADDR'),
  RISK_CONTROL_ADDR: process.env.FTS_RISK_CONTROL_ADDR || cfgStr(userCfg.RISK_CONTROL_ADDR, '0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb', 'RISK_CONTROL_ADDR'),
  ENTRY_VERIFIER_ADDR: process.env.FTS_ENTRY_VERIFIER_ADDR || cfgStr(userCfg.ENTRY_VERIFIER_ADDR, '0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942', 'ENTRY_VERIFIER_ADDR'),
  PERMIT_API_BASE: (process.env.FTS_PERMIT_API_BASE || cfgStr(userCfg.PERMIT_API_BASE, DEFAULT_SITE_URL('/api/entry-permit', 'https://fatris.fans/api/entry-permit'), 'PERMIT_API_BASE')).replace(/\/+$/, ''),
  USDT_ADDR: process.env.FTS_USDT_ADDR || cfgStr(userCfg.USDT_ADDR, '0x55d398326f99059fF775485246999027B3197955', 'USDT_ADDR'),
  // FTS 母币（V9 中奖兑换报价 / FStar 门票用）；与 FSTAR_FTS_ADDR 指向同一个官方代币
  FTS_TOKEN_ADDR: process.env.FTS_TOKEN_ADDR || cfgStr(userCfg.FTS_TOKEN_ADDR, '0xe27023ef180541ce8dce4f507c7914b1f59fd96c', 'FTS_TOKEN_ADDR'),
  // 老系统队列: 老额度 >= 阈值后在这里 formLP 组矿机，固定 100U(与额度多少无关)
  MINER_QUEUE_ADDR: process.env.FTS_MINER_QUEUE || cfgStr(userCfg.MINER_QUEUE_ADDR, '0x94DbcCFC460FA428755F0392ff282B83696B277d', 'MINER_QUEUE_ADDR'),
  // 矿机金库(新版 v8 / 老版)，用于领取矿机每日释放的 FTS
  MINING_VAULT_ADDR: process.env.FTS_MINING_VAULT || cfgStr(userCfg.MINING_VAULT_ADDR, '0xeC388916991332C71548E9911A73802f0F459EC5', 'MINING_VAULT_ADDR'),
  LEGACY_MINING_ADDR: process.env.FTS_LEGACY_MINING || cfgStr(userCfg.LEGACY_MINING_ADDR, '0xa710e7e87efc10dc4d9d22dc6446c66f0897d868', 'LEGACY_MINING_ADDR'),
  CHAIN_ID: cfgNum(process.env.FTS_CHAIN_ID ?? userCfg.CHAIN_ID, 56, 'CHAIN_ID'),
  // v1.13.0 官网对齐: 房间编号随官方运营安排变化 —— 2026-12-23 起 V9 主房是 Room 3 (10U·200席·4中奖)，
  // Room 1 (50U) 在 15:00/20:00 晚场开放，Room 0/2 停用。ROOMS_AUTO=true(默认) 时启动后会读取链上
  // roomCount() 并把 0..roomCount-1 全部纳入(官网大厅就是按 roomCount 逐个房间展示)，不再写死房间号。
  // ROOMS 仍可作为额外/回退清单；ROOMS_AUTO=false 时严格只用 ROOMS。
  ROOMS_AUTO: cfgBool(process.env.FTS_ROOMS_AUTO ?? userCfg.ROOMS_AUTO, true, 'ROOMS_AUTO'),
  ROOMS: (process.env.FTS_ROOMS
    ? process.env.FTS_ROOMS.split(',').map(s => Number(s.trim())).filter(n => !isNaN(n))
    : cfgArr(userCfg.ROOMS, [0, 1, 2, 3], 'ROOMS').map(Number).filter(n => !isNaN(n))),
  ROOM_COUNT_MAX: 16,
  HTTP_POOL: process.env.FTS_HTTP_POOL
    ? process.env.FTS_HTTP_POOL.split(',').map(s => s.trim()).filter(Boolean)
    : cfgArr(userCfg.HTTP_POOL, [
      // 2026-11-29 真实链全量基准测试(test/real/bench.js) + 100 账号压测后定稿,
      // 15 节点(9 官方 + 6 公共)。入池标准: ①三项加严探测(getBlockNumber + USDT
      // decimals + 队列 roomCount eth_call); ②并发 4~20 压测 p95 稳定零错误;
      // ③4 路并发脆弱筛查; ④revert data 完整性(不剥离 revert data)。
      // 官方 dataseed 系全部并发 20 无拐点(p95 200~350ms)。
      'https://bsc-dataseed3.bnbchain.org',      // c20 平台期 p95~215ms
      'https://bsc-dataseed4.bnbchain.org',      // c20 平台期 p95~215ms
      'https://bsc-dataseed.bnbchain.org',       // c20 平台期 p95~220ms(偶发尖刺)
      'https://bsc-dataseed1.bnbchain.org',      // c20 平台期 p95~210ms
      'https://bsc-dataseed2.bnbchain.org',      // c20 平台期 p95~220ms
      'https://bsc-dataseed2.defibit.io',        // c14 全过 p95~1.15s
      'https://bsc-dataseed3.defibit.io',        // c8 全过 p95~1.4s
      'https://bsc-dataseed3.ninicoin.io',       // c14 全过 p95~1.1s
      'https://bsc-dataseed2.ninicoin.io',       // c8 全过 p95~1.2s
      'https://bsc-rpc.publicnode.com',          // 无429 p95 230~900ms 波动
      'https://bsc.publicnode.com',              // 无429 p95 250~900ms 波动
      'https://rpc-bsc.48.club',                 // 拐点16 -> 慢档12 安全
      'https://bsc-mainnet.public.blastapi.io',  // c20 平台期 p95~400ms
      'https://bsc.rpc.blxrbdn.com',             // c20 内稳定 p95~400ms
      'https://56.rpc.thirdweb.com'              // 拐点14 -> 慢档12 安全(批量请求会 413, 已全局禁用合批)
      // 实测剔除(2026-11-29 基准测试 + 100 账号真实链压测):
      // bsc.blockrazor.xyz: 串行最快(180ms)但负载下会把 revert 的 data 剥掉
      //   ("missing revert data" 50/420 次), 破坏领取终态/瞬态分类 -> 一票否决;
      //   持续风暴下另有高错误率(e16~e43/60)。启动探测已加"revert data 完整性筛查"。
      // bsc.drpc.org(HTTP): 串行正常, 但并发>=2 时 100% 返回 "400 Bad Request"(c4/c8 全灭)。
      //   启动探测已加"并发脆弱筛查"(4 路并发)自动拦这类节点; WSS 正常, 保留在 WSS_POOL。
      // bsc.rpc.sentio.xyz: 连接失败(AggregateError), 多网络复测不通。
      // bsc.meowrpc.com: 读 USDT 能过但读队列合约报 "The method eth_call is not supported."。
      // bsc-dataseed1.defibit.io / bsc-dataseed1.ninicoin.io: getBlockNumber 即超时。
      // 1rpc.io/bnb: eth_call 14.6s 远超探测阈值; rpc.ankr.com/bsc、bscrpc.com(401)、
      // tenderly 系(404)、bsc-pokt.nodies.app(403)、omniatech/gateway.fm/llamarpc(超时或DNS)均不可用。
      // pocket.network 高并发频繁 429, 维持剔除。
    ], 'HTTP_POOL').map(s => String(s).trim()).filter(Boolean),
  WSS_POOL: process.env.FTS_WSS_POOL
    ? process.env.FTS_WSS_POOL.split(',').map(s => s.trim()).filter(Boolean)
    : cfgArr(userCfg.WSS_POOL, [
      // 2026-11-29 复测: 以下 3 个 WSS 握手 + eth_subscribe(newHeads) 全部正常。
      // drpc 的 WSS 正常(HTTP 并发脆弱不影响 WS), 保留。
      // meowrpc/blastapi(403)/blockrazor(非ws)/48.club(400) 的 WSS 仍不可用，维持移除。
      'wss://bsc-rpc.publicnode.com',
      'wss://bsc.publicnode.com',
      'wss://bsc.drpc.org'
    ], 'WSS_POOL').map(s => String(s).trim()).filter(Boolean),

  // v1.14.0 (1.txt #7): 不再人为收窄抢位区间。默认 [0, 220)：官方房间最大 200 席，
  // 只要还没满员就尽早入场(成功率最高)；需要"卡后段"的用户仍可在 config.json/向导自行设置区间。
  SNIPE_MIN_COUNT: cfgNum(process.env.FTS_MIN_COUNT ?? userCfg.SNIPE_MIN_COUNT, 0, 'SNIPE_MIN_COUNT'),
  SNIPE_MAX_COUNT: cfgNum(process.env.FTS_MAX_COUNT ?? userCfg.SNIPE_MAX_COUNT, 220, 'SNIPE_MAX_COUNT'),
  SNIPE_DELAY_MS: cfgNum(process.env.FTS_DELAY_MS ?? userCfg.SNIPE_DELAY_MS, 0, 'SNIPE_DELAY_MS'),
  CLAIM_INTERVAL_MS: cfgNum(process.env.FTS_CLAIM_MS ?? userCfg.CLAIM_INTERVAL_MS, 20000, 'CLAIM_INTERVAL_MS'),
  CLAIM_LOOKBACK: cfgNum(process.env.FTS_CLAIM_LOOKBACK ?? userCfg.CLAIM_LOOKBACK, 20, 'CLAIM_LOOKBACK'),
  POLL_INTERVAL_MS: cfgNum(process.env.FTS_POLL_MS ?? userCfg.POLL_INTERVAL_MS, 1500, 'POLL_INTERVAL_MS'),
  WS_STALE_MS: cfgNum(process.env.FTS_WS_STALE_MS ?? userCfg.WS_STALE_MS, 45000, 'WS_STALE_MS'),
  RPC_TIMEOUT_MS: cfgNum(process.env.FTS_RPC_TIMEOUT_MS, 12000, 'RPC_TIMEOUT_MS'),
  // 节点探测专用超时: 比正式 RPC 短，坏节点快速淘汰，不让 rotate/pickBest 卡 12 秒
  PROBE_TIMEOUT_MS: cfgNum(process.env.FTS_PROBE_TIMEOUT_MS ?? userCfg.PROBE_TIMEOUT_MS, 5000, 'PROBE_TIMEOUT_MS'),
  MAX_RPC_RETRY: cfgNum(process.env.FTS_RPC_RETRY, 3, 'MAX_RPC_RETRY'),
  TX_WAIT_MS: cfgNum(process.env.FTS_TX_WAIT_MS, 90000, 'TX_WAIT_MS'),
  GAS_MULT: cfgNum(process.env.FTS_GAS_MULT ?? userCfg.GAS_MULT, 1.25, 'GAS_MULT'),
  // 下限要低于默认的固定价(0.05)，否则 capGwei 会把 0.05 悄悄顶到下限
  GAS_MIN_GWEI: cfgNum(process.env.FTS_GAS_MIN_GWEI ?? userCfg.GAS_MIN_GWEI, 0.01, 'GAS_MIN_GWEI'),
  GAS_MAX_GWEI: cfgNum(process.env.FTS_GAS_MAX_GWEI ?? userCfg.GAS_MAX_GWEI, 10, 'GAS_MAX_GWEI'),
  // 手续费默认"固定 0.05 gwei"。
  // 约定: config.json 里 GAS_GWEI 缺省 = 用默认 0.05；显式写 null = 自动模式(按链上价上浮)
  GAS_FIXED_GWEI: (() => {
    const raw = process.env.FTS_GAS_GWEI ?? userCfg.GAS_GWEI;
    if (raw === null) return null;                                   // 显式 null -> 自动
    if (raw === undefined || raw === '') return 0.05;                // 未配置 -> 默认固定 0.05
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0.05;
    if (n <= 0) {
      // 0 gas 在 BSC 上根本不会被打包，别让用户以为设置生效了
      cfgProblems.push(`GAS_GWEI(${raw}) 必须大于 0，已按默认 0.05 gwei 处理`);
      return 0.05;
    }
    return n;
  })(),
  GAS_LIMIT_CAP: cfgNum(process.env.FTS_GAS_CAP, 800000, 'GAS_LIMIT_CAP'),
  // gasLimit 预估余量(%): 正常交易按 gasUsed 收费不受影响，但 revert 会烧掉整个 gasLimit。
  // 105% 足够覆盖轻微状态变化，避免原 125% 在 revert 时多烧 20%。
  GAS_LIMIT_BUFFER: cfgNum(process.env.FTS_GAS_BUFFER ?? userCfg.GAS_LIMIT_BUFFER, 105, 'GAS_LIMIT_BUFFER'),
  // 交易类型: auto=运行时探测链是否支持 EIP-1559 / 0=强制 Legacy / 2=强制 1559
  TX_TYPE: String(process.env.FTS_TX_TYPE || userCfg.TX_TYPE || 'auto').toLowerCase(),
  PRIORITY_MAX_GWEI: cfgNum(process.env.FTS_PRIORITY_GWEI ?? userCfg.PRIORITY_MAX_GWEI, 1.5, 'PRIORITY_MAX_GWEI'),
  // v1.11.0 授权模式（默认 infinite）:
  //   infinite = 有无限授权就给无限(MaxUint256)，一次授权长期可用；若代币/合约拒绝无限，自动回落 webpage 行为
  //   webpage  = 跟随官网页面: V9 授权恰好 1 场票价；FStar 授权官网默认档位(10 场票价)
  //   rounds / usd = 旧版有限额度（兼容保留，受 APPROVE_MAX_ROUNDS / APPROVE_MAX_USD 上限约束）
  APPROVE_MODE: String(process.env.FTS_APPROVE_MODE || userCfg.APPROVE_MODE || 'infinite').toLowerCase(),
  APPROVE_USD: process.env.FTS_APPROVE_USD !== undefined || userCfg.APPROVE_USD !== undefined
    ? cfgNum(process.env.FTS_APPROVE_USD ?? userCfg.APPROVE_USD, 0, 'APPROVE_USD')
    : null,                                   // null = 自动按票价 × APPROVE_ROUNDS
  APPROVE_ROUNDS: cfgNum(process.env.FTS_APPROVE_ROUNDS ?? userCfg.APPROVE_ROUNDS, 1, 'APPROVE_ROUNDS'),
  APPROVE_MAX_ROUNDS: cfgNum(process.env.FTS_APPROVE_MAX_ROUNDS ?? userCfg.APPROVE_MAX_ROUNDS, 3, 'APPROVE_MAX_ROUNDS'),
  APPROVE_MAX_USD: cfgNum(process.env.FTS_APPROVE_MAX_USD ?? userCfg.APPROVE_MAX_USD, 100, 'APPROVE_MAX_USD'),
  // FStar 官网默认授权档位是 10 场（选项: 1 场 / 10 场推荐 / 40 场 / 长期免授）；回落 webpage 时按官网默认 10 场
  FSTAR_APPROVE_WEB_ROUNDS: cfgNum(process.env.FTS_FSTAR_APPROVE_WEB_ROUNDS ?? userCfg.FSTAR_APPROVE_WEB_ROUNDS, 10, 'FSTAR_APPROVE_WEB_ROUNDS'),
  // 每日场次限制(v1.11.0 语义): 数值 0 就是 0 场(不允许入场)；"不限"必须用开关关闭限制(ENABLED=false)。
  // 兼容旧配置: ENABLED 未显式设置时，旧版 DAILY_ENTRY_LIMIT>0 → 启用；旧版 0/缺省 → 关闭(不限)。
  DAILY_ENTRY_LIMIT_ENABLED: (() => {
    const raw = process.env.FTS_DAILY_ENTRY_LIMIT_ENABLED ?? userCfg.DAILY_ENTRY_LIMIT_ENABLED;
    if (raw !== undefined && raw !== null && raw !== '') return cfgBool(raw, false, 'DAILY_ENTRY_LIMIT_ENABLED');
    const legacy = Number(process.env.FTS_DAILY_ENTRY_LIMIT ?? userCfg.DAILY_ENTRY_LIMIT ?? 0);
    return legacy > 0;
  })(),
  DAILY_ENTRY_LIMIT: cfgNum(process.env.FTS_DAILY_ENTRY_LIMIT ?? userCfg.DAILY_ENTRY_LIMIT, 0, 'DAILY_ENTRY_LIMIT'),
  // 中奖后是否自动领取矿机额度(claimWin)。中奖与否由 Chainlink VRF 随机决定，脚本无法干预。
  CLAIM_WIN: (() => {
    const raw = process.env.FTS_CLAIM_WIN ?? userCfg.CLAIM_WIN;
    if (raw === undefined || raw === null || raw === '') return true;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // ---- 组矿机(老系统固定 100U 接口 formLP) ----
  MINER_ENABLED: (() => {
    const raw = process.env.FTS_MINER_ENABLED ?? userCfg.MINER_ENABLED;
    if (raw === undefined || raw === null || raw === '') return false;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  MINER_USD: cfgNum(process.env.FTS_MINER_USD ?? userCfg.MINER_USD, 100, 'MINER_USD'),
  // 组矿机模式: old=只用老额度(固定 MINER_USD)、new=只用新版额度(按额度实额支付)、both=两者都组
  MINER_MODE: String(process.env.FTS_MINER_MODE || userCfg.MINER_MODE || 'old').toLowerCase(),
  MINER_ROOM: cfgNum(process.env.FTS_MINER_ROOM ?? userCfg.MINER_ROOM, 0, 'MINER_ROOM'),
  MINER_CHECK_MS: cfgNum(process.env.FTS_MINER_CHECK_MS ?? userCfg.MINER_CHECK_MS, 60000, 'MINER_CHECK_MS'),
  // ---- 矿机产出自动领取 ----
  // 原则: 一旦 pending > 0 就立刻领，绝不等释放完/攒到最后一块(避免中途规则变更或遗忘)。
  MINING_CLAIM: (() => {
    const raw = process.env.FTS_MINING_CLAIM ?? userCfg.MINING_CLAIM;
    if (raw === undefined || raw === null || raw === '') return true;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  MINING_CLAIM_MS: cfgNum(process.env.FTS_MINING_CLAIM_MS ?? userCfg.MINING_CLAIM_MS, 45000, 'MINING_CLAIM_MS'),
  // ---- 运行期自动更新 ----
  // v1.7.1: 启动即检测一次，之后每 UPDATE_CHECK_MS 查一次；只在"空闲窗口"替换+重启。
  // 超过 UPDATE_MAX_DEFER_MS 仍等不到空闲窗口时，只提示用户手动更新，绝不强制打断抢单。
  UPDATE_CHECK_MS: cfgNum(process.env.FTS_UPDATE_CHECK_MS ?? userCfg.UPDATE_CHECK_MS, 1200000, 'UPDATE_CHECK_MS'),
  UPDATE_IDLE_MARGIN: cfgNum(process.env.FTS_UPDATE_IDLE_MARGIN ?? userCfg.UPDATE_IDLE_MARGIN, 15, 'UPDATE_IDLE_MARGIN'),
  // 推迟上限只用于告警，不再作为"跳过忙碌判断"的理由
  UPDATE_MAX_DEFER_MS: cfgNum(process.env.FTS_UPDATE_MAX_DEFER_MS ?? userCfg.UPDATE_MAX_DEFER_MS, 7200000, 'UPDATE_MAX_DEFER_MS'),
  // 发现新版后重试"空闲窗口"的间隔；限流时由 update.js 退避，避免每 10 秒打一次 API
  UPDATE_RETRY_MS: cfgNum(process.env.FTS_UPDATE_RETRY_MS ?? userCfg.UPDATE_RETRY_MS, 60000, 'UPDATE_RETRY_MS'),
  MIN_BNB_GAS: cfgNum(process.env.FTS_MIN_BNB ?? userCfg.MIN_BNB_GAS, 0.005, 'MIN_BNB_GAS'),
  // nonce 断档自愈: 发现"有在途交易但 latest 长期不动"就补一笔自转填坑
  GAP_CHECK_MS: cfgNum(process.env.FTS_GAP_CHECK_MS, 20000, 'GAP_CHECK_MS'),
  GAP_STUCK_MS: cfgNum(process.env.FTS_GAP_STUCK_MS, 45000, 'GAP_STUCK_MS'),
  // 并发与限流: 多节点分层，每个节点独立闸门(见 NODE_TIER_CONCURRENCY)。
  // RPC_MAX_CONCURRENT 作为"单节点闸门上限"的默认兜底与全局总闸的参考值。
  // 实测(2026-11-27, 每节点120请求): 官方节点并发16是延迟拐点、14最优(p95 158-314ms)；
  // 公共节点(publicnode/blastapi/48club)并发14拐点、12更稳。取拐点前一位，不取50%。
  RPC_MAX_CONCURRENT: cfgNum(process.env.FTS_RPC_CONCURRENCY ?? userCfg.RPC_MAX_CONCURRENT, 12, 'RPC_MAX_CONCURRENT'),
  RPC_MIN_SPACING_MS: cfgNum(process.env.FTS_RPC_SPACING_MS, 40, 'RPC_MIN_SPACING_MS'),
  ACCOUNT_STAGGER_MS: cfgNum(process.env.FTS_ACCOUNT_STAGGER_MS, 120, 'ACCOUNT_STAGGER_MS'),
  // 多节点分层: 每个节点一个独立闸门，账号平摊到节点，节点闸门满/冷却时溢出到下一个节点。
  // 闸门值按节点档位: bnbchain 官方(快)14, 其他公共节点(慢)12, 均取实测拐点前一位。
  // 可用 config.json 的 NODE_TIER_CONCURRENCY 覆盖，格式 {"fast":14,"slow":12}。
  NODE_TIER_CONCURRENCY: (() => {
    const raw = userCfg.NODE_TIER_CONCURRENCY;
    const d = { fast: 14, slow: 12 };
    if (!raw || typeof raw !== 'object') return d;
    const f = Number(raw.fast), s = Number(raw.slow);
    return {
      fast: Number.isFinite(f) && f >= 1 && f <= 16 ? Math.floor(f) : d.fast,
      slow: Number.isFinite(s) && s >= 1 && s <= 16 ? Math.floor(s) : d.slow
    };
  })(),
  // 节点分层开关(默认开)。关掉时退回单节点全局闸门模式。
  NODE_POOL_ENABLED: (() => {
    const raw = process.env.FTS_NODE_POOL ?? userCfg.NODE_POOL_ENABLED;
    if (raw === undefined || raw === null || raw === '') return true;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // 游戏网址: 主域名或域名下任意网页都可以（如 https://fatris.fans/ 或 .../dapp/game 或 .../fstar/）。
  // 市场页、子币门户、子母币合约与入场许可 API 都从它自动探测（v1.11.0: SITE_DISCOVERY）。
  GAME_URL: cfgStr(process.env.FTS_GAME_URL ?? userCfg.GAME_URL, DEFAULT_SITE_URL('/dapp/game', 'https://fatris.fans/dapp/game'), 'GAME_URL'),
  MARKET_URL: cfgStr(process.env.FTS_MARKET_URL ?? userCfg.MARKET_URL, DEFAULT_SITE_URL('/dapp/market', 'https://fatris.fans/dapp/market'), 'MARKET_URL'),
  // v1.11.0: 默认开启站点自动探测：启动/--probe 时从 GAME_URL 推导同域的子母币合约、市场合约与许可 API。
  // 探测失败或链上校验不过时回落到内置/配置值，不会阻断运行。设 false 则只用固定配置。
  SITE_DISCOVERY: cfgBool(process.env.FTS_SITE_DISCOVERY ?? userCfg.SITE_DISCOVERY, true, 'SITE_DISCOVERY'),
  // v1.7.1: 网页合约自动同步默认关闭。上游页面被污染时曾可把任意地址写回 config.json
  // 并被当成 USDT approve 的 spender，因此改为"默认只用 config.json 里的固定地址"。
  WEB_AUTO_SYNC: (() => {
    const raw = process.env.FTS_WEB_SYNC ?? userCfg.WEB_AUTO_SYNC;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  // 资金相关字段(授权 spender / USDT / 老队列 / 市场)默认禁止网页写回；需用户显式打开。
  WEB_SYNC_ALLOW_FUNDS_KEYS: (() => {
    const raw = process.env.FTS_WEB_SYNC_ALLOW_FUNDS ?? userCfg.WEB_SYNC_ALLOW_FUNDS_KEYS;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  // 启动排水: 等上一轮未确认交易落地，避免重启后 nonce 回退
  STARTUP_DRAIN_MS: cfgNum(process.env.FTS_DRAIN_MS, 30000, 'STARTUP_DRAIN_MS'),
  // ---- FTS 自动买卖(两个独立开关，默认都关；阈值不设默认值，必须由用户显式配置) ----
  // 买单: 监控市场挂单，单价 <= 阈值时吃单；累计花费有上限。
  TRADE_BUY_ENABLED: (() => {
    const raw = process.env.FTS_TRADE_BUY ?? userCfg.TRADE_BUY_ENABLED;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  TRADE_BUY_MAX_PRICE: (() => { const v = process.env.FTS_BUY_MAX_PRICE ?? userCfg.TRADE_BUY_MAX_PRICE; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  TRADE_BUY_MAX_TOTAL: (() => { const v = process.env.FTS_BUY_MAX_TOTAL ?? userCfg.TRADE_BUY_MAX_TOTAL; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  TRADE_BUY_SCAN_N: cfgNum(process.env.FTS_BUY_SCAN_N ?? userCfg.TRADE_BUY_SCAN_N, 200, 'TRADE_BUY_SCAN_N'),
  TRADE_CHECK_MS: cfgNum(process.env.FTS_TRADE_CHECK_MS ?? userCfg.TRADE_CHECK_MS, 15000, 'TRADE_CHECK_MS'),
  // 卖单: 读 FTS 真实价格(DEX池储备，不读市场挂单价)，达到卖出条件时挂单。
  TRADE_SELL_ENABLED: (() => {
    const raw = process.env.FTS_TRADE_SELL ?? userCfg.TRADE_SELL_ENABLED;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  // 卖出触发价模式: fixed=价格>=固定值; spotMinus=价格>=真实价-差值(即挂单价=真实价-差值)
  TRADE_SELL_MODE: String(process.env.FTS_SELL_MODE ?? userCfg.TRADE_SELL_MODE ?? 'fixed').toLowerCase(),
  TRADE_SELL_PRICE: (() => { const v = process.env.FTS_SELL_PRICE ?? userCfg.TRADE_SELL_PRICE; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  TRADE_SELL_AMOUNT: (() => { const v = process.env.FTS_SELL_AMOUNT ?? userCfg.TRADE_SELL_AMOUNT; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  // v1.7.1: 卖单不再无限制重复挂单 —— 已有活跃挂单不重复挂、两次挂单有冷却、累计有上限。
  TRADE_SELL_COOLDOWN_MS: cfgNum(process.env.FTS_SELL_COOLDOWN_MS ?? userCfg.TRADE_SELL_COOLDOWN_MS, 300000, 'TRADE_SELL_COOLDOWN_MS'),
  TRADE_SELL_MAX_ORDERS: cfgNum(process.env.FTS_SELL_MAX_ORDERS ?? userCfg.TRADE_SELL_MAX_ORDERS, 1, 'TRADE_SELL_MAX_ORDERS'),
  // 买单每日累计花费落盘，重启不再清零（"今日已花费"日志才与事实相符）
  TRADE_STATE_FILE: cfgStr(process.env.FTS_TRADE_STATE_FILE ?? userCfg.TRADE_STATE_FILE, 'trade-state.json', 'TRADE_STATE_FILE'),
  // 市场合约地址。v1.8.6: 默认值对齐官网 MarketPage 的 VITE_MARKET_ESCROW，
  // 并已链上核验 fts()/usdt()/pair() 返回值与官网 VITE_P2_TOKEN/USDT/PAIR 完全一致、
  // orders(uint256) 六字段 getter 可读(nextOrderId=750 实测)。留空可禁用买卖模块。
  MARKET_ADDR: cfgStr(process.env.FTS_MARKET_ADDR ?? userCfg.MARKET_ADDR, '0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075', 'MARKET_ADDR'),
  // ---- 灵活资金决策(多账号互相匀 gas / 凑 USDT) ----
  // 总开关，默认关闭：关闭时所有资金判断维持"单账号独立、不足即跳过"的原行为，零开销。
  FLEX_ENABLED: (() => {
    const raw = process.env.FTS_FLEX ?? userCfg.FLEX_DECISION;
    if (raw === undefined || raw === null || raw === '') return false;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // 匀开 gas: 某账号 BNB 不足以发交易时，从 BNB 富余的账号转入差额(真实链上转账)。默认关。
  FLEX_GAS_POOLING: (() => {
    const raw = process.env.FTS_FLEX_GAS ?? userCfg.FLEX_GAS_POOLING;
    if (raw === undefined || raw === null || raw === '') {
      // 未单独配置时跟随总开关(界面打开"灵活决策"即启用匀 gas)
      const f = process.env.FTS_FLEX ?? userCfg.FLEX_DECISION;
      if (f === undefined || f === null || f === '') return false;
      return !(f === false || f === 0 || f === '0' || f === 'false' || f === 'off');
    }
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // 凑 USDT: 各账号 USDT 单独都不够、但合计够一次入场时，从富余账号转入差额。默认关。
  FLEX_FUND_AGGREGATION: (() => {
    const raw = process.env.FTS_FLEX_FUND ?? userCfg.FLEX_FUND_AGGREGATION;
    if (raw === undefined || raw === null || raw === '') {
      // 未单独配置时跟随总开关(界面打开"灵活决策"即启用凑 USDT)
      const f = process.env.FTS_FLEX ?? userCfg.FLEX_DECISION;
      if (f === undefined || f === null || f === '') return false;
      return !(f === false || f === 0 || f === '0' || f === 'false' || f === 'off');
    }
    return !(raw === false || raw === 0 || raw === 'false' || raw === 'off');
  })(),
  // donor 账号转入后自身至少保留的 USDT / BNB / FTS，避免把富余账号抽干
  FLEX_DONOR_KEEP_USDT: cfgNum(process.env.FTS_FLEX_KEEP_USDT ?? userCfg.FLEX_DONOR_KEEP_USDT, 20, 'FLEX_DONOR_KEEP_USDT'),
  FLEX_DONOR_KEEP_BNB: cfgNum(process.env.FTS_FLEX_KEEP_BNB ?? userCfg.FLEX_DONOR_KEEP_BNB, 0.01, 'FLEX_DONOR_KEEP_BNB'),
  FLEX_DONOR_KEEP_FTS: cfgNum(process.env.FTS_FLEX_KEEP_FTS ?? userCfg.FLEX_DONOR_KEEP_FTS, 0, 'FLEX_DONOR_KEEP_FTS'),

  // ---- v1.9.0: 受管浏览器自动化（全部由同一份系统脚本管理，不再需要另装 Playwright/CLI） ----
  BROWSER_AUTO: cfgBool(process.env.FTS_BROWSER_AUTO ?? userCfg.BROWSER_AUTO, true, 'BROWSER_AUTO'),
  BROWSER_AUTO_INSTALL: cfgBool(process.env.FTS_BROWSER_AUTO_INSTALL ?? userCfg.BROWSER_AUTO_INSTALL, true, 'BROWSER_AUTO_INSTALL'),
  BROWSER_HEADLESS: cfgBool(process.env.FTS_BROWSER_HEADLESS ?? userCfg.BROWSER_HEADLESS, true, 'BROWSER_HEADLESS'),
  BROWSER_PATH: cfgStr(process.env.FTS_BROWSER_PATH ?? userCfg.BROWSER_PATH, '', 'BROWSER_PATH'),
  BROWSER_PROXY: cfgStr(process.env.FTS_BROWSER_PROXY ?? userCfg.BROWSER_PROXY, '', 'BROWSER_PROXY'),
  BROWSER_ENV_VARY: cfgBool(process.env.FTS_BROWSER_ENV_VARY ?? userCfg.BROWSER_ENV_VARY, true, 'BROWSER_ENV_VARY'),
  BROWSER_STAGGER_MS: cfgNum(process.env.FTS_BROWSER_STAGGER_MS ?? userCfg.BROWSER_STAGGER_MS, 1200, 'BROWSER_STAGGER_MS'),
  BROWSER_PAGE_TIMEOUT_MS: cfgNum(process.env.FTS_BROWSER_PAGE_TIMEOUT_MS ?? userCfg.BROWSER_PAGE_TIMEOUT_MS, 20000, 'BROWSER_PAGE_TIMEOUT_MS'),
  BROWSER_LAUNCH_TIMEOUT_MS: cfgNum(process.env.FTS_BROWSER_LAUNCH_TIMEOUT_MS ?? userCfg.BROWSER_LAUNCH_TIMEOUT_MS, 45000, 'BROWSER_LAUNCH_TIMEOUT_MS'),
  EXTENSION_MODE: String(process.env.FTS_EXTENSION_MODE ?? userCfg.EXTENSION_MODE ?? 'auto').toLowerCase(),
  EXTENSION_DIR: cfgStr(process.env.FTS_EXTENSION_DIR ?? userCfg.EXTENSION_DIR, '', 'EXTENSION_DIR'),
  // ---- 验证码自动识别（v1.11.0: 设置里只有一个开关 CAPTCHA_AUTO_SOLVE；求解器由脚本自动安装与调用） ----
  // 开启: 遇到官方 CAPTCHA_REQUIRED 时自动安装/调用 OCR 求解器(ddddocr 优先, tesseract.js 兜底)，有界重试(见 CAPTCHA_MAX_ATTEMPTS/PAUSE_MS/BACKOFF_MS)。
  // 关闭: 不识别，遇到验证码直接暂停该账号(有界，不绕过官方校验)。
  CAPTCHA_AUTO_SOLVE: (() => {
    const raw = process.env.FTS_CAPTCHA_AUTO_SOLVE ?? userCfg.CAPTCHA_AUTO_SOLVE;
    if (raw !== undefined && raw !== null && raw !== '') return cfgBool(raw, true, 'CAPTCHA_AUTO_SOLVE');
    // 兼容旧配置: CAPTCHA_MODE=disabled 视为关闭；其余旧模式(manual/local-command/external)统一迁移为自动识别
    return String(userCfg.CAPTCHA_MODE || '').toLowerCase() !== 'disabled';
  })(),
  CAPTCHA_MAX_ATTEMPTS: cfgNum(process.env.FTS_CAPTCHA_MAX_ATTEMPTS ?? userCfg.CAPTCHA_MAX_ATTEMPTS, 3, 'CAPTCHA_MAX_ATTEMPTS'),
  CAPTCHA_PAUSE_MS: cfgNum(process.env.FTS_CAPTCHA_PAUSE_MS ?? userCfg.CAPTCHA_PAUSE_MS, 300000, 'CAPTCHA_PAUSE_MS'),
  CAPTCHA_BACKOFF_MS: cfgNum(process.env.FTS_CAPTCHA_BACKOFF_MS ?? userCfg.CAPTCHA_BACKOFF_MS, 1500, 'CAPTCHA_BACKOFF_MS'),

  // ---- v1.9.0: 子币 FStar（FTS STAR 星辰计划，2026-12-16 已上线） ----
  // 与 V9 共用浏览器/环境/错峰/验证码/抢位区间/领取/灵活资金；子币门户、合约与许可 API 从 GAME_URL 自动探测(v1.11.0)。
  FSTAR_ENABLED: cfgBool(process.env.FTS_FSTAR_ENABLED ?? userCfg.FSTAR_ENABLED, true, 'FSTAR_ENABLED'),
  FSTAR_ROOMS: (process.env.FTS_FSTAR_ROOMS
    ? process.env.FTS_FSTAR_ROOMS.split(',').map(s => Number(s.trim()))
    : cfgArr(userCfg.FSTAR_ROOMS, [0, 1, 2], 'FSTAR_ROOMS').map(Number)).filter((n, i, a) => Number.isInteger(n) && n >= 0 && n <= 5 && a.indexOf(n) === i),
  // v1.13.0 官网对齐: FStar 官方前端(fstar-index-TpKWa63A / BH9G9hzL, 2026-12-25 更新)的 VITE_LOTTERY_QUEUE
  // 已切到新队列 0xDAaC64BCa20392279530D0f484185ea4E720a744；旧队列 0x2DC7... 变成 VITE_LEGACY_LOTTERY_QUEUES
  // (链上 room 0-2 已 enabled=false、expectedRound 停在旧数字、roundsRemainingToday=0 → 旧地址完全打不了)。
  FSTAR_QUEUE_ADDR: process.env.FTS_FSTAR_QUEUE_ADDR || cfgStr(userCfg.FSTAR_QUEUE_ADDR, '0xDAaC64BCa20392279530D0f484185ea4E720a744', 'FSTAR_QUEUE_ADDR'),
  FSTAR_FTS_ADDR: process.env.FTS_FSTAR_FTS_ADDR || cfgStr(userCfg.FSTAR_FTS_ADDR, '0xe27023ef180541ce8dce4f507c7914b1f59fd96c', 'FSTAR_FTS_ADDR'),
  FSTAR_TOKEN_ADDR: process.env.FTS_FSTAR_TOKEN_ADDR || cfgStr(userCfg.FSTAR_TOKEN_ADDR, '0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71', 'FSTAR_TOKEN_ADDR'),
  FSTAR_RISK_CONTROL_ADDR: process.env.FTS_FSTAR_RISK_CONTROL_ADDR || cfgStr(userCfg.FSTAR_RISK_CONTROL_ADDR, '0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090', 'FSTAR_RISK_CONTROL_ADDR'),
  FSTAR_ENTRY_VERIFIER_ADDR: process.env.FTS_FSTAR_ENTRY_VERIFIER_ADDR || cfgStr(userCfg.FSTAR_ENTRY_VERIFIER_ADDR, '0x8f20Ad9877E696e6637e64C9c6EE02768472307D', 'FSTAR_ENTRY_VERIFIER_ADDR'),
  FSTAR_API_BASE: (process.env.FTS_FSTAR_API_BASE || cfgStr(userCfg.FSTAR_API_BASE, DEFAULT_SITE_URL('/api/fstar-permit', 'https://fatris.fans/api/fstar-permit'), 'FSTAR_API_BASE')).replace(/\/+$/, ''),
  FSTAR_GAME_URL: process.env.FTS_FSTAR_GAME_URL || cfgStr(userCfg.FSTAR_GAME_URL, DEFAULT_SITE_URL('/fstar/', 'https://fatris.fans/fstar/'), 'FSTAR_GAME_URL'),
  // 每日场次限制(与 V9 同一套新语义): ENABLED=false 才是"不限"；ENABLED=true 时数值 0 就是 0 场
  FSTAR_DAILY_ENTRY_LIMIT_ENABLED: (() => {
    const raw = process.env.FTS_FSTAR_DAILY_ENTRY_LIMIT_ENABLED ?? userCfg.FSTAR_DAILY_ENTRY_LIMIT_ENABLED;
    if (raw !== undefined && raw !== null && raw !== '') return cfgBool(raw, false, 'FSTAR_DAILY_ENTRY_LIMIT_ENABLED');
    const legacy = Number(process.env.FTS_FSTAR_DAILY_ENTRY_LIMIT ?? userCfg.FSTAR_DAILY_ENTRY_LIMIT ?? 0);
    return legacy > 0;
  })(),
  FSTAR_DAILY_ENTRY_LIMIT: cfgNum(process.env.FTS_FSTAR_DAILY_ENTRY_LIMIT ?? userCfg.FSTAR_DAILY_ENTRY_LIMIT, 0, 'FSTAR_DAILY_ENTRY_LIMIT'),
  // 中奖 claimWin 的最小输出滑点(与官网默认一致 300 bps = 3%)
  CLAIM_WIN_SLIPPAGE_BPS: cfgNum(process.env.FTS_CLAIM_WIN_SLIPPAGE_BPS ?? userCfg.CLAIM_WIN_SLIPPAGE_BPS, 300, 'CLAIM_WIN_SLIPPAGE_BPS'),

  // ================= v1.12.0: 多代理调度 / 封禁归因 / 静默失败 / 归集 / Gas =================
  // PROXY_POOL: 元素可为 "http://user:pass@host:port" 或 { url, type:'residential'|'datacenter', region:'sg', rpcNodes:[...] }。
  // 未配置(默认 []) = 直连单出口，行为与旧版完全一致（不启动代理调度）。
  PROXY_POOL: (() => {
    const raw = process.env.FTS_PROXY_POOL;
    if (raw !== undefined && raw !== '') return String(raw).split(',').map(s => s.trim()).filter(Boolean);
    const v = userCfg.PROXY_POOL;
    if (v === undefined || v === null) return [];
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') {
      try { const p = JSON.parse(v); if (Array.isArray(p)) return p; } catch (e) { }
      return v.split(',').map(s => s.trim()).filter(Boolean);
    }
    cfgProblems.push('config.json 的 PROXY_POOL 应该是数组或逗号分隔字符串，已忽略');
    return [];
  })(),
  PROXY_CAPACITY_C: cfgNum(process.env.FTS_PROXY_CAPACITY_C ?? userCfg.PROXY_CAPACITY_C, 6, 'PROXY_CAPACITY_C'),
  PROXY_WINDOW_MS: cfgNum(process.env.FTS_PROXY_WINDOW_MS ?? userCfg.PROXY_WINDOW_MS, 600000, 'PROXY_WINDOW_MS'),
  PROXY_COOLDOWN_MS: cfgNum(process.env.FTS_PROXY_COOLDOWN_MS ?? userCfg.PROXY_COOLDOWN_MS, 300000, 'PROXY_COOLDOWN_MS'),
  PROXY_BAN_COOLDOWN_MS: cfgNum(process.env.FTS_PROXY_BAN_COOLDOWN_MS ?? userCfg.PROXY_BAN_COOLDOWN_MS, 3600000, 'PROXY_BAN_COOLDOWN_MS'),
  PROXY_STRICT: cfgBool(process.env.FTS_PROXY_STRICT ?? userCfg.PROXY_STRICT, false, 'PROXY_STRICT'),
  // v1.13.0: 默认【不】回退直连。旧默认 true 会在代理失败时悄悄改用本机公网 IP 发许可 —— 浏览器/Node 全部
  // 挤在同一个出口 IP 上，等于多代理形同虚设，还会把本机 IP 也拖进风控(连锁封号)。需要回退请显式设 true。
  PROXY_FALLBACK_DIRECT: cfgBool(process.env.FTS_PROXY_FALLBACK_DIRECT ?? userCfg.PROXY_FALLBACK_DIRECT, false, 'PROXY_FALLBACK_DIRECT'),
  // v1.13.0: 启动时经每个代理做一次 TCP 隧道健康检查(CONNECT 到许可 API 同源主机:端口)，失败只冷却不封禁
  PROXY_HEALTHCHECK: cfgBool(process.env.FTS_PROXY_HEALTHCHECK ?? userCfg.PROXY_HEALTHCHECK, true, 'PROXY_HEALTHCHECK'),
  PROXY_HEALTH_TIMEOUT_MS: cfgNum(process.env.FTS_PROXY_HEALTH_TIMEOUT_MS ?? userCfg.PROXY_HEALTH_TIMEOUT_MS, 8000, 'PROXY_HEALTH_TIMEOUT_MS'),
  // 钱包→代理 粘性绑定持久化(重启后同一钱包仍走同一出口；只存代理 id，不含凭证)
  PROXY_BINDINGS_FILE: cfgStr(process.env.FTS_PROXY_BINDINGS_FILE ?? userCfg.PROXY_BINDINGS_FILE, 'proxy-bindings.json', 'PROXY_BINDINGS_FILE'),
  PROXY_ATTRIBUTION: cfgBool(process.env.FTS_PROXY_ATTRIBUTION ?? userCfg.PROXY_ATTRIBUTION, true, 'PROXY_ATTRIBUTION'),
  PROXY_BAN_MIN_WALLETS: cfgNum(process.env.FTS_PROXY_BAN_MIN_WALLETS ?? userCfg.PROXY_BAN_MIN_WALLETS, 2, 'PROXY_BAN_MIN_WALLETS'),
  PROXY_WALLET_BAN_PROXIES: cfgNum(process.env.FTS_PROXY_WALLET_BAN_PROXIES ?? userCfg.PROXY_WALLET_BAN_PROXIES, 2, 'PROXY_WALLET_BAN_PROXIES'),
  PROXY_ATTRIBUTION_WINDOW_MS: cfgNum(process.env.FTS_PROXY_ATTRIBUTION_WINDOW_MS ?? userCfg.PROXY_ATTRIBUTION_WINDOW_MS, 900000, 'PROXY_ATTRIBUTION_WINDOW_MS'),
  RPC_REGION_MAP: (userCfg.RPC_REGION_MAP && typeof userCfg.RPC_REGION_MAP === 'object' && !Array.isArray(userCfg.RPC_REGION_MAP)) ? userCfg.RPC_REGION_MAP : {},
  CAPACITY_POLICY: String(process.env.FTS_CAPACITY_POLICY || userCfg.CAPACITY_POLICY || 'warn').toLowerCase(),
  CAPACITY_WINDOW_DEMAND: cfgNum(process.env.FTS_CAPACITY_WINDOW_DEMAND ?? userCfg.CAPACITY_WINDOW_DEMAND, 0, 'CAPACITY_WINDOW_DEMAND'),
  CAPACITY_ACK: cfgBool(process.env.FTS_CAPACITY_ACK ?? userCfg.CAPACITY_ACK, false, 'CAPACITY_ACK'),
  // ---- 新钱包自动创建 + 最小运营资金 ----
  // v1.13.0 (2.txt): 列表账号(用户添加)只出资、严禁直接入场；游戏钱包由脚本按【可用代理数】自动生成并添加数量 = 代理数 × GAME_WALLETS_PER_PROXY(默认 1)
  WALLET_AUTO_CREATE: cfgBool(process.env.FTS_WALLET_AUTO_CREATE ?? userCfg.WALLET_AUTO_CREATE, true, 'WALLET_AUTO_CREATE'),
  WALLET_PARENT_ACCOUNT: cfgStr(process.env.FTS_WALLET_PARENT_ACCOUNT ?? userCfg.WALLET_PARENT_ACCOUNT, '', 'WALLET_PARENT_ACCOUNT'),
  WALLET_AUTO_FUND: cfgBool(process.env.FTS_WALLET_AUTO_FUND ?? userCfg.WALLET_AUTO_FUND, true, 'WALLET_AUTO_FUND'),
  WALLET_FUND_BNB: cfgNum(process.env.FTS_WALLET_FUND_BNB ?? userCfg.WALLET_FUND_BNB, 0.005, 'WALLET_FUND_BNB'),
  WALLET_FUND_USDT: cfgNum(process.env.FTS_WALLET_FUND_USDT ?? userCfg.WALLET_FUND_USDT, 10, 'WALLET_FUND_USDT'),
  WALLET_FUND_FTS: cfgNum(process.env.FTS_WALLET_FUND_FTS ?? userCfg.WALLET_FUND_FTS, 0, 'WALLET_FUND_FTS'),
  // 按代理数自动生成游戏钱包(启动时补齐到 可用代理数 × GAME_WALLETS_PER_PROXY，且不超过 可用代理数 × 每代理容量 C)
  WALLET_PROVISION: cfgBool(process.env.FTS_WALLET_PROVISION ?? userCfg.WALLET_PROVISION, true, 'WALLET_PROVISION'),
  GAME_WALLETS_PER_PROXY: Math.max(1, Math.floor(cfgNum(process.env.FTS_GAME_WALLETS_PER_PROXY ?? userCfg.GAME_WALLETS_PER_PROXY, 1, 'GAME_WALLETS_PER_PROXY'))),
  // 游戏钱包缺 USDT/FTS/BNB 时由所属资金账户(列表账号)按需补足(而不是动用其它游戏钱包)
  GAME_WALLET_TOPUP: cfgBool(process.env.FTS_GAME_WALLET_TOPUP ?? userCfg.GAME_WALLET_TOPUP, true, 'GAME_WALLET_TOPUP'),
  // 日终归集后，次日到点由资金账户重新注资(BNB gas + USDT 门票)，游戏钱包重新进入调度
  GAME_WALLET_DAILY_REACTIVATE: cfgBool(process.env.FTS_GAME_WALLET_DAILY_REACTIVATE ?? userCfg.GAME_WALLET_DAILY_REACTIVATE, true, 'GAME_WALLET_DAILY_REACTIVATE'),
  GAME_WALLET_FUND_TIME: cfgStr(process.env.FTS_GAME_WALLET_FUND_TIME ?? userCfg.GAME_WALLET_FUND_TIME, '08:50', 'GAME_WALLET_FUND_TIME'),
  // ---- 日终资金归集 ----
  // v1.13.0: 默认开启 —— 脚本生成的游戏钱包每天打完(默认 23:55 UTC+8)把全部代币+剩余 BNB 转回列表账户(或各自的出资账户)
  SWEEP_ENABLED: cfgBool(process.env.FTS_SWEEP_ENABLED ?? userCfg.SWEEP_ENABLED, true, 'SWEEP_ENABLED'),
  SWEEP_ACCOUNT: cfgStr(process.env.FTS_SWEEP_ACCOUNT ?? userCfg.SWEEP_ACCOUNT, '', 'SWEEP_ACCOUNT'),
  SWEEP_WHITELIST: (() => {
    const v = process.env.FTS_SWEEP_WHITELIST !== undefined ? process.env.FTS_SWEEP_WHITELIST : userCfg.SWEEP_WHITELIST;
    if (v === undefined || v === null || v === '') return [];
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
    return [];
  })(),
  SWEEP_TOKENS: cfgArr(process.env.FTS_SWEEP_TOKENS ? String(process.env.FTS_SWEEP_TOKENS).split(',') : userCfg.SWEEP_TOKENS, ['USDT', 'FTS', 'FSTAR'], 'SWEEP_TOKENS').map(s => String(s).trim()).filter(Boolean),
  SWEEP_DUST: (userCfg.SWEEP_DUST && typeof userCfg.SWEEP_DUST === 'object' && !Array.isArray(userCfg.SWEEP_DUST)) ? userCfg.SWEEP_DUST : {},
  SWEEP_GAS_RESERVE_PCT: cfgNum(process.env.FTS_SWEEP_GAS_RESERVE_PCT ?? userCfg.SWEEP_GAS_RESERVE_PCT, 130, 'SWEEP_GAS_RESERVE_PCT'),
  SWEEP_TIME: cfgStr(process.env.FTS_SWEEP_TIME ?? userCfg.SWEEP_TIME, '23:55', 'SWEEP_TIME'),
  SWEEP_CHECK_MS: cfgNum(process.env.FTS_SWEEP_CHECK_MS ?? userCfg.SWEEP_CHECK_MS, 30000, 'SWEEP_CHECK_MS'),
  // ---- 节点静默失败检测 ----
  SILENT_FAIL_DETECT: cfgBool(process.env.FTS_SILENT_FAIL_DETECT ?? userCfg.SILENT_FAIL_DETECT, true, 'SILENT_FAIL_DETECT'),
  SILENT_FAIL_THRESHOLD: cfgNum(process.env.FTS_SILENT_FAIL_THRESHOLD ?? userCfg.SILENT_FAIL_THRESHOLD, 2, 'SILENT_FAIL_THRESHOLD'),
  SILENT_FAIL_COOLDOWN_MS: cfgNum(process.env.FTS_SILENT_FAIL_COOLDOWN_MS ?? userCfg.SILENT_FAIL_COOLDOWN_MS, 60000, 'SILENT_FAIL_COOLDOWN_MS'),
  // ---- Gas 节省 / 统计 ----
  // GAS_ACCELERATE 默认 false: 重试(attempt>1)不加价；开启后仅在重试时加价 30% 且仍受 GAS_MAX_GWEI 上限约束。
  GAS_ACCELERATE: cfgBool(process.env.FTS_GAS_ACCELERATE ?? userCfg.GAS_ACCELERATE, false, 'GAS_ACCELERATE'),
  GAS_DAILY_ALERT_WEI: (() => {
    const v = process.env.FTS_GAS_DAILY_ALERT_WEI ?? userCfg.GAS_DAILY_ALERT_WEI;
    if (v === undefined || v === null || v === '') {
      const b = Number(process.env.FTS_GAS_DAILY_ALERT_BNB ?? userCfg.GAS_DAILY_ALERT_BNB ?? 0);
      return Number.isFinite(b) && b > 0 ? ethers.parseEther(String(b)) : 0n;
    }
    try { return BigInt(v); } catch (e) { return 0n; }
  })(),
  GAS_SPIKE_FACTOR: cfgNum(process.env.FTS_GAS_SPIKE_FACTOR ?? userCfg.GAS_SPIKE_FACTOR, 5, 'GAS_SPIKE_FACTOR'),
  GAS_STATS_FILE: cfgStr(process.env.FTS_GAS_STATS_FILE ?? userCfg.GAS_STATS_FILE, 'gas-stats.json', 'GAS_STATS_FILE'),

  // ================= v1.14.0 (1.txt) =================
  // ---- #3 官方每日限制标记(只标记当天，次日 UTC+8 00:00 自动取消) ----
  WALLET_DAILY_LIMIT_MARK: cfgBool(process.env.FTS_WALLET_DAILY_LIMIT_MARK ?? userCfg.WALLET_DAILY_LIMIT_MARK, true, 'WALLET_DAILY_LIMIT_MARK'),
  // >0 时用固定 TTL 代替"次日 00:00 UTC+8"(仅测试/特殊场景)；默认 0 = 次日零点取消
  WALLET_DAILY_LIMIT_TTL_MS: cfgNum(process.env.FTS_WALLET_DAILY_LIMIT_TTL_MS ?? userCfg.WALLET_DAILY_LIMIT_TTL_MS, 0, 'WALLET_DAILY_LIMIT_TTL_MS'),
  // ---- #3 储备 1000 个钱包账号(暂时用不到 → ENABLED=false / STATUS=reserve，不调用、不注资；仅在在岗钱包被封/删除时按需启用) ----
  WALLET_RESERVE_COUNT: cfgNum(process.env.FTS_WALLET_RESERVE_COUNT ?? userCfg.WALLET_RESERVE_COUNT, 1000, 'WALLET_RESERVE_COUNT'),
  WALLET_RESERVE_REFILL: cfgBool(process.env.FTS_WALLET_RESERVE_REFILL ?? userCfg.WALLET_RESERVE_REFILL, true, 'WALLET_RESERVE_REFILL'),
  // ---- #3 安全删除: 仅当生成的钱包无任何矿机 + 所有币清零 + 已无法参加游戏 ----
  WALLET_AUTO_DELETE: cfgBool(process.env.FTS_WALLET_AUTO_DELETE ?? userCfg.WALLET_AUTO_DELETE, true, 'WALLET_AUTO_DELETE'),
  WALLET_CLEANUP_MS: cfgNum(process.env.FTS_WALLET_CLEANUP_MS ?? userCfg.WALLET_CLEANUP_MS, 600000, 'WALLET_CLEANUP_MS'),
  WALLET_CLEANUP_INITIAL_DELAY_MS: cfgNum(process.env.FTS_WALLET_CLEANUP_INITIAL_DELAY_MS ?? userCfg.WALLET_CLEANUP_INITIAL_DELAY_MS, 60000, 'WALLET_CLEANUP_INITIAL_DELAY_MS'),
  // ---- #4 归集/注资 时间记录 + 隔日空闲补转出 + 转入/转出互斥 ----
  SWEEP_IDLE_RETRY: cfgBool(process.env.FTS_SWEEP_IDLE_RETRY ?? userCfg.SWEEP_IDLE_RETRY, true, 'SWEEP_IDLE_RETRY'),
  SWEEP_RETRY_MS: cfgNum(process.env.FTS_SWEEP_RETRY_MS ?? userCfg.SWEEP_RETRY_MS, 60000, 'SWEEP_RETRY_MS'),
  TRANSFER_BUSY_TIMEOUT_MS: cfgNum(process.env.FTS_TRANSFER_BUSY_TIMEOUT_MS ?? userCfg.TRANSFER_BUSY_TIMEOUT_MS, 120000, 'TRANSFER_BUSY_TIMEOUT_MS'),
  // ---- #5 IP 被封 → 立即换 IP (同代理换 / 切换代理 / VPN 重拨) ----
  IP_ROTATE_ENABLED: cfgBool(process.env.FTS_IP_ROTATE_ENABLED ?? userCfg.IP_ROTATE_ENABLED, true, 'IP_ROTATE_ENABLED'),
  IP_ROTATE_MODE: String(process.env.FTS_IP_ROTATE_MODE || userCfg.IP_ROTATE_MODE || 'auto').toLowerCase(),
  IP_ROTATE_CHECK_URL: cfgStr(process.env.FTS_IP_ROTATE_CHECK_URL ?? userCfg.IP_ROTATE_CHECK_URL, 'https://api.ipify.org?format=json', 'IP_ROTATE_CHECK_URL'),
  IP_ROTATE_TIMEOUT_MS: cfgNum(process.env.FTS_IP_ROTATE_TIMEOUT_MS ?? userCfg.IP_ROTATE_TIMEOUT_MS, 8000, 'IP_ROTATE_TIMEOUT_MS'),
  IP_ROTATE_DELAY_MS: cfgNum(process.env.FTS_IP_ROTATE_DELAY_MS ?? userCfg.IP_ROTATE_DELAY_MS, 1500, 'IP_ROTATE_DELAY_MS'),
  IP_ROTATE_MIN_INTERVAL_MS: cfgNum(process.env.FTS_IP_ROTATE_MIN_INTERVAL_MS ?? userCfg.IP_ROTATE_MIN_INTERVAL_MS, 30000, 'IP_ROTATE_MIN_INTERVAL_MS'),
  IP_ROTATE_MAX_ATTEMPTS: cfgNum(process.env.FTS_IP_ROTATE_MAX_ATTEMPTS ?? userCfg.IP_ROTATE_MAX_ATTEMPTS, 2, 'IP_ROTATE_MAX_ATTEMPTS'),
  IP_ROTATE_VERIFY: cfgBool(process.env.FTS_IP_ROTATE_VERIFY ?? userCfg.IP_ROTATE_VERIFY, true, 'IP_ROTATE_VERIFY'),
  VPN_ROTATE_COMMAND: cfgStr(process.env.FTS_VPN_ROTATE_COMMAND ?? userCfg.VPN_ROTATE_COMMAND, '', 'VPN_ROTATE_COMMAND'),
  VPN_ROTATE_TIMEOUT_MS: cfgNum(process.env.FTS_VPN_ROTATE_TIMEOUT_MS ?? userCfg.VPN_ROTATE_TIMEOUT_MS, 30000, 'VPN_ROTATE_TIMEOUT_MS'),
  // ---- #6 矿机 (V9 母币 + FStar 子币) 扫描 / 保护 / 提前撤仓 ----
  V9_POSITION_VAULT_ADDR: process.env.FTS_V9_POSITION_VAULT || cfgStr(userCfg.V9_POSITION_VAULT_ADDR, '0x5eA94E38D6ea83AC95871990052Edb91126c50bc', 'V9_POSITION_VAULT_ADDR'),
  V9_GAME_LOCK_V7_ADDR: process.env.FTS_V9_GAME_LOCK || cfgStr(userCfg.V9_GAME_LOCK_V7_ADDR, '0x2bb05FAD64c64d827051Cdf863E5f3cFeB8aA4d3', 'V9_GAME_LOCK_V7_ADDR'),
  V9_LEGACY_GAME_LOCK_V7_ADDR: process.env.FTS_V9_LEGACY_GAME_LOCK || cfgStr(userCfg.V9_LEGACY_GAME_LOCK_V7_ADDR, '0x8f25C66c047E76b3567B917dA0Dad5B6a512073B', 'V9_LEGACY_GAME_LOCK_V7_ADDR'),
  FSTAR_POSITION_VAULT_ADDR: process.env.FTS_FSTAR_POSITION_VAULT || cfgStr(userCfg.FSTAR_POSITION_VAULT_ADDR, '0x747988547359E82e1D4F4c1800625f52F1bFa999', 'FSTAR_POSITION_VAULT_ADDR'),
  FSTAR_MINING_VAULT_ADDR: process.env.FTS_FSTAR_MINING_VAULT || cfgStr(userCfg.FSTAR_MINING_VAULT_ADDR, '0x1690449c616d6cB66dbcA558553551d020572A4b', 'FSTAR_MINING_VAULT_ADDR'),
  V9_PAIR_ADDR: process.env.FTS_V9_PAIR || cfgStr(userCfg.V9_PAIR_ADDR, '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3', 'V9_PAIR_ADDR'),
  FSTAR_PAIR_ADDR: process.env.FTS_FSTAR_PAIR || cfgStr(userCfg.FSTAR_PAIR_ADDR, '0x15aec9d0803be8205585B072E2cE5026730753D8', 'FSTAR_PAIR_ADDR'),
  MINER_TRACK: cfgBool(process.env.FTS_MINER_TRACK ?? userCfg.MINER_TRACK, true, 'MINER_TRACK'),
  MINER_SCAN_MS: cfgNum(process.env.FTS_MINER_SCAN_MS ?? userCfg.MINER_SCAN_MS, 900000, 'MINER_SCAN_MS'),
  MINER_SCAN_CONCURRENCY: cfgNum(process.env.FTS_MINER_SCAN_CONCURRENCY ?? userCfg.MINER_SCAN_CONCURRENCY, 4, 'MINER_SCAN_CONCURRENCY'),
  MINER_RELEASE_DAYS: cfgNum(process.env.FTS_MINER_RELEASE_DAYS ?? userCfg.MINER_RELEASE_DAYS, 100, 'MINER_RELEASE_DAYS'),
  MINER_WITHDRAW_SLIPPAGE_BPS: cfgNum(process.env.FTS_MINER_WITHDRAW_SLIPPAGE_BPS ?? userCfg.MINER_WITHDRAW_SLIPPAGE_BPS, 200, 'MINER_WITHDRAW_SLIPPAGE_BPS')
};

// ---------------- 配置自检 ----------------
// 启动时把有问题的配置一次性说清楚，而不是运行中崩掉或静默失效
function validateCfg() {
  const p = [];
  if (CFG.SNIPE_MIN_COUNT >= CFG.SNIPE_MAX_COUNT) {
    p.push(`抢单人数下限(${CFG.SNIPE_MIN_COUNT}) >= 上限(${CFG.SNIPE_MAX_COUNT})，条件永远不成立 -> 永远不会入场。已自动放宽为 [${CFG.SNIPE_MIN_COUNT}, ${CFG.SNIPE_MIN_COUNT + 1})`);
    CFG.SNIPE_MAX_COUNT = CFG.SNIPE_MIN_COUNT + 1;
  }
  if (CFG.SNIPE_MIN_COUNT < 0) { p.push('抢单人数下限为负数，已改为 0'); CFG.SNIPE_MIN_COUNT = 0; }
  // 人数是整数，30.5 这种值没有意义(还会让向导显示"30.5 ~ 60.5 人")
  if (!Number.isInteger(CFG.SNIPE_MIN_COUNT)) { p.push(`抢单人数下限(${CFG.SNIPE_MIN_COUNT}) 必须是整数，已取整为 ${Math.floor(CFG.SNIPE_MIN_COUNT)}`); CFG.SNIPE_MIN_COUNT = Math.floor(CFG.SNIPE_MIN_COUNT); }
  if (!Number.isInteger(CFG.SNIPE_MAX_COUNT)) { p.push(`抢单人数上限(${CFG.SNIPE_MAX_COUNT}) 必须是整数，已取整为 ${Math.ceil(CFG.SNIPE_MAX_COUNT)}`); CFG.SNIPE_MAX_COUNT = Math.ceil(CFG.SNIPE_MAX_COUNT); }
  if (!CFG.ROOMS.length) { p.push('ROOMS 为空，已恢复为 [0,1,2,3]'); CFG.ROOMS = [0, 1, 2, 3]; }
  // 注意: 用 (CFG.ROOM_COUNT_MAX || 16) 而不是直接 CFG.ROOM_COUNT_MAX —— 单测桩/老配置注入的 CFG 可能没有该字段
  const roomMax = Math.max(1, Math.floor(Number(CFG.ROOM_COUNT_MAX) || 16));
  CFG.ROOMS = [...new Set(CFG.ROOMS.filter(n => Number.isInteger(n) && n >= 0 && n < roomMax))].sort((a, b) => a - b);
  if (!CFG.ROOMS.length) { p.push('ROOMS 没有合法房间号(需 0~15)，已恢复为 [0,1,2,3]'); CFG.ROOMS = [0, 1, 2, 3]; }
  if (!CFG.HTTP_POOL.length) { p.push('HTTP_POOL 为空，已恢复为默认 BSC 节点'); CFG.HTTP_POOL = ['https://bsc-mainnet.public.blastapi.io', 'https://bsc-rpc.publicnode.com']; }
  if (CFG.CLAIM_LOOKBACK < 1) { p.push('CLAIM_LOOKBACK 必须 >=1，已改为 1'); CFG.CLAIM_LOOKBACK = 1; }
  if (CFG.GAS_MIN_GWEI > CFG.GAS_MAX_GWEI) { p.push(`GAS_MIN_GWEI(${CFG.GAS_MIN_GWEI}) > GAS_MAX_GWEI(${CFG.GAS_MAX_GWEI})，已对调`); [CFG.GAS_MIN_GWEI, CFG.GAS_MAX_GWEI] = [CFG.GAS_MAX_GWEI, CFG.GAS_MIN_GWEI]; }
  // 固定 gas 高于上限时，capGwei 会把它悄悄压下来，用户会以为设置没生效
  if (CFG.GAS_FIXED_GWEI && CFG.GAS_FIXED_GWEI > CFG.GAS_MAX_GWEI) {
    p.push(`固定 gas(${CFG.GAS_FIXED_GWEI} gwei) 高于上限(${CFG.GAS_MAX_GWEI} gwei)，已把上限提到 ${CFG.GAS_FIXED_GWEI}`);
    CFG.GAS_MAX_GWEI = CFG.GAS_FIXED_GWEI;
  }
  // 低于下限同理(默认 0.05 gwei 必须能原样发出去，不能被顶到 1 gwei)
  if (CFG.GAS_FIXED_GWEI && CFG.GAS_FIXED_GWEI < CFG.GAS_MIN_GWEI) {
    p.push(`固定 gas(${CFG.GAS_FIXED_GWEI} gwei) 低于下限(${CFG.GAS_MIN_GWEI} gwei)，已把下限降到 ${CFG.GAS_FIXED_GWEI}`);
    CFG.GAS_MIN_GWEI = CFG.GAS_FIXED_GWEI;
  }
  // 领返利间隔太短 = 不停地打节点，很快就会吃 429，反而漏领。
  // 0 / 几百毫秒这种值多半是手改配置时算错了单位(把秒当毫秒写)。
  if (CFG.CLAIM_INTERVAL_MS < 5000) {
    p.push(`CLAIM_INTERVAL_MS(${CFG.CLAIM_INTERVAL_MS}ms) 过小，已按 5000ms 处理(否则会疯狂请求节点触发限流)`);
    CFG.CLAIM_INTERVAL_MS = 5000;
  }
  if (!['auto', '0', '2'].includes(CFG.TX_TYPE)) { p.push(`TX_TYPE 只能是 auto/0/2，当前 "${CFG.TX_TYPE}"，已改为 auto`); CFG.TX_TYPE = 'auto'; }
  // v1.11.0 授权模式: infinite(默认) / webpage / rounds / usd
  // 缺字段时静默补默认值(与 APPROVE_MAX_ROUNDS 同一约定)，只有显式配错才提示
  if (CFG.APPROVE_MODE === undefined) CFG.APPROVE_MODE = 'infinite';
  else if (!['infinite', 'webpage', 'rounds', 'usd'].includes(CFG.APPROVE_MODE)) {
    p.push(`APPROVE_MODE 只能是 infinite/webpage/rounds/usd，当前 "${CFG.APPROVE_MODE}"，已改为 infinite`);
    CFG.APPROVE_MODE = 'infinite';
  }
  if (!Number.isFinite(CFG.FSTAR_APPROVE_WEB_ROUNDS) || CFG.FSTAR_APPROVE_WEB_ROUNDS < 1) CFG.FSTAR_APPROVE_WEB_ROUNDS = 10;
  CFG.FSTAR_APPROVE_WEB_ROUNDS = Math.min(100, Math.floor(CFG.FSTAR_APPROVE_WEB_ROUNDS));
  if (CFG.APPROVE_ROUNDS < 1) { p.push('APPROVE_ROUNDS 必须 >=1，已改为 1'); CFG.APPROVE_ROUNDS = 1; }
  // v1.7.1 授权上限: 缺字段时静默补默认值(CFG 构造已有兜底)，只有显式配错才提示。
  // 老配置升级、以及只注入部分字段的单测桩都不会被无意义告警刷屏。
  if (CFG.APPROVE_MAX_ROUNDS === undefined) CFG.APPROVE_MAX_ROUNDS = 3;
  else if (!Number.isFinite(CFG.APPROVE_MAX_ROUNDS) || CFG.APPROVE_MAX_ROUNDS < 1) {
    p.push('APPROVE_MAX_ROUNDS 无效，已改为 3'); CFG.APPROVE_MAX_ROUNDS = 3;
  }
  CFG.APPROVE_MAX_ROUNDS = Math.min(20, Math.floor(CFG.APPROVE_MAX_ROUNDS));
  if (CFG.APPROVE_MAX_USD === undefined) CFG.APPROVE_MAX_USD = 100;
  else if (!Number.isFinite(CFG.APPROVE_MAX_USD) || CFG.APPROVE_MAX_USD <= 0 || CFG.APPROVE_MAX_USD >= 1e21) {
    p.push('APPROVE_MAX_USD 无效，已改为 100'); CFG.APPROVE_MAX_USD = 100;
  }
  // cfgNum 只校验"是不是有限数字"，1.5 能过关，但后面 BigInt(1.5) 会抛 RangeError，
  // 结果是这个账号每次要授权时都炸在这里，且日志被节流后基本看不到
  if (!Number.isInteger(CFG.APPROVE_ROUNDS)) {
    const fixed = Math.max(1, Math.floor(CFG.APPROVE_ROUNDS));
    p.push(`APPROVE_ROUNDS(${CFG.APPROVE_ROUNDS}) 必须是整数，已改为 ${fixed}`);
    CFG.APPROVE_ROUNDS = fixed;
  }
  if (CFG.APPROVE_USD !== null) {
    // 负数: parseUnits 能过，但 approve(uint256) 编码时会炸
    if (!(CFG.APPROVE_USD >= 0)) {
      p.push(`APPROVE_USD(${CFG.APPROVE_USD}) 不能为负，已改回自动(一轮票价)`);
      CFG.APPROVE_USD = null;
    } else if (CFG.APPROVE_USD >= 1e21) {
      // 1e21 及以上 String() 会变成 "1e+21" 这种科学计数法，parseUnits 直接不认。
      // 注意不要用"字符串里有没有 e"来判断: String(0.0000001) 是 "1e-7"，会误伤小数。
      // 而 1e21-1 在 Number 精度下就等于 1e21，所以 >= 1e21 已经覆盖了边界。
      p.push(`APPROVE_USD(${CFG.APPROVE_USD}) 过大(会被转成科学计数法而无法解析)，已改回自动(一轮票价)`);
      CFG.APPROVE_USD = null;
    }
  }
  if (CFG.GAP_STUCK_MS < 15000) { p.push('GAP_STUCK_MS 太小(容易误判)，已改为 15000'); CFG.GAP_STUCK_MS = 15000; }
  if (CFG.MINER_USD <= 0) { p.push(`MINER_USD(${CFG.MINER_USD}) 必须大于 0，已改为 100`); CFG.MINER_USD = 100; }
  if (CFG.MINER_USD >= 1e21) { p.push('MINER_USD 过大，已改为 100'); CFG.MINER_USD = 100; }
  if (!Number.isInteger(CFG.MINER_ROOM) || CFG.MINER_ROOM < 0 || CFG.MINER_ROOM > 255) { p.push(`MINER_ROOM(${CFG.MINER_ROOM}) 必须是 0~255 的整数，已改为 0`); CFG.MINER_ROOM = 0; }
  if (CFG.MINER_CHECK_MS < 10000) { p.push('MINER_CHECK_MS 太小，已改为 10000'); CFG.MINER_CHECK_MS = 10000; }
  if (!['old', 'new', 'both'].includes(CFG.MINER_MODE)) {
    p.push(`MINER_MODE 只能是 old/new/both，当前 "${CFG.MINER_MODE}"，已改为 old`);
    CFG.MINER_MODE = 'old';
  }
  if (CFG.MINING_CLAIM_MS < 15000) { p.push('MINING_CLAIM_MS 太小，已改为 15000'); CFG.MINING_CLAIM_MS = 15000; }
  if (CFG.UPDATE_CHECK_MS < 60000) { p.push('UPDATE_CHECK_MS 太小，已改为 60000'); CFG.UPDATE_CHECK_MS = 60000; }
  if (CFG.UPDATE_IDLE_MARGIN < 0) { p.push('UPDATE_IDLE_MARGIN 不能为负，已改为 15'); CFG.UPDATE_IDLE_MARGIN = 15; }
  if (CFG.UPDATE_MAX_DEFER_MS < 600000) { p.push('UPDATE_MAX_DEFER_MS 太小，已改为 600000'); CFG.UPDATE_MAX_DEFER_MS = 600000; }
  if (CFG.UPDATE_RETRY_MS === undefined) CFG.UPDATE_RETRY_MS = 60000;
  else if (!Number.isFinite(CFG.UPDATE_RETRY_MS) || CFG.UPDATE_RETRY_MS < 10000) {
    p.push('UPDATE_RETRY_MS 太小(会刷 GitHub API)，已改为 60000'); CFG.UPDATE_RETRY_MS = 60000;
  }
  if (CFG.TRADE_SELL_COOLDOWN_MS === undefined) CFG.TRADE_SELL_COOLDOWN_MS = 300000;
  else if (!Number.isFinite(CFG.TRADE_SELL_COOLDOWN_MS) || CFG.TRADE_SELL_COOLDOWN_MS < 1000) {
    p.push('TRADE_SELL_COOLDOWN_MS 无效，已改为 300000'); CFG.TRADE_SELL_COOLDOWN_MS = 300000;
  }
  if (CFG.TRADE_SELL_MAX_ORDERS === undefined) CFG.TRADE_SELL_MAX_ORDERS = 1;
  else if (!Number.isInteger(CFG.TRADE_SELL_MAX_ORDERS) || CFG.TRADE_SELL_MAX_ORDERS < 1) {
    p.push('TRADE_SELL_MAX_ORDERS 必须 >=1，已改为 1'); CFG.TRADE_SELL_MAX_ORDERS = 1;
  }
  // 并发闸门: 代码默认 12；8 是早期实测的稳定最优点，也是单测注入的边界用例。
  // 硬上限 16=延迟恶化拐点，超过只能是自找 429/高延迟。
  if (!Number.isInteger(CFG.RPC_MAX_CONCURRENT) || CFG.RPC_MAX_CONCURRENT < 1 || CFG.RPC_MAX_CONCURRENT > 16) {
    const fixed = Number.isFinite(CFG.RPC_MAX_CONCURRENT)
      ? Math.min(16, Math.max(1, Math.floor(CFG.RPC_MAX_CONCURRENT))) : 8;
    p.push(`RPC_MAX_CONCURRENT(${CFG.RPC_MAX_CONCURRENT}) 超出 1~16 范围(16 是实测延迟拐点)，已改为 ${fixed}`);
    CFG.RPC_MAX_CONCURRENT = fixed;
  } else if (CFG.RPC_MAX_CONCURRENT > 12) {
    // 软提醒: 不强制改(用私有节点的人可能需要)，但明确告知公共节点风险
    p.push(`RPC_MAX_CONCURRENT(${CFG.RPC_MAX_CONCURRENT}) 偏高: 公共节点实测 >12 延迟明显恶化，建议 <=8；私有节点可忽略`);
  }
  // 请求间隔: 0/极小值会让闸门形同虚设，公共节点分分钟 429。默认 60ms，下限 20ms(实测 20ms 时延迟已开始抬头)
  if (!Number.isFinite(CFG.RPC_MIN_SPACING_MS) || CFG.RPC_MIN_SPACING_MS < 20) {
    const fixed = Number.isFinite(CFG.RPC_MIN_SPACING_MS) ? 20 : 60;
    p.push(`RPC_MIN_SPACING_MS(${CFG.RPC_MIN_SPACING_MS}) 过小(<20ms 易触发公共节点限流)，已改为 ${fixed}`);
    CFG.RPC_MIN_SPACING_MS = fixed;
  }
  // 账号错峰: 0 会让所有账号同一瞬间打向节点，抵消闸门作用。下限 50ms
  if (!Number.isFinite(CFG.ACCOUNT_STAGGER_MS) || CFG.ACCOUNT_STAGGER_MS < 50) {
    const fixed = Number.isFinite(CFG.ACCOUNT_STAGGER_MS) ? 50 : 120;
    p.push(`ACCOUNT_STAGGER_MS(${CFG.ACCOUNT_STAGGER_MS}) 过小(<50ms 账号会同时打节点)，已改为 ${fixed}`);
    CFG.ACCOUNT_STAGGER_MS = fixed;
  }
  // ---- v1.9.0 浏览器 / 验证码 / FStar 设置边界 ----
  if (CFG.EXTENSION_MODE === undefined) CFG.EXTENSION_MODE = 'auto';
  else if (!['auto', 'on', 'off'].includes(CFG.EXTENSION_MODE)) {
    p.push(`EXTENSION_MODE 只能是 auto/on/off，当前 "${CFG.EXTENSION_MODE}"，已改为 auto`);
    CFG.EXTENSION_MODE = 'auto';
  }
  // v1.11.0: 验证码只有一个开关(自动识别)；求解器由脚本自动安装/调用
  if (CFG.CAPTCHA_AUTO_SOLVE === undefined) CFG.CAPTCHA_AUTO_SOLVE = true;
  if (CFG.CAPTCHA_MAX_ATTEMPTS === undefined) CFG.CAPTCHA_MAX_ATTEMPTS = 3;
  else if (!Number.isInteger(CFG.CAPTCHA_MAX_ATTEMPTS) || CFG.CAPTCHA_MAX_ATTEMPTS < 1 || CFG.CAPTCHA_MAX_ATTEMPTS > 10) {
    const fixed = Number.isFinite(CFG.CAPTCHA_MAX_ATTEMPTS) ? Math.min(10, Math.max(1, Math.floor(CFG.CAPTCHA_MAX_ATTEMPTS))) : 3;
    p.push(`CAPTCHA_MAX_ATTEMPTS(${CFG.CAPTCHA_MAX_ATTEMPTS}) 应为 1~10 的整数，已改为 ${fixed}`);
    CFG.CAPTCHA_MAX_ATTEMPTS = fixed;
  }
  if (CFG.CAPTCHA_PAUSE_MS === undefined) CFG.CAPTCHA_PAUSE_MS = 300000;
  else if (!Number.isFinite(CFG.CAPTCHA_PAUSE_MS) || CFG.CAPTCHA_PAUSE_MS < 1000) {
    p.push(`CAPTCHA_PAUSE_MS(${CFG.CAPTCHA_PAUSE_MS}) 过小，已改为 300000`);
    CFG.CAPTCHA_PAUSE_MS = 300000;
  }
  if (CFG.BROWSER_STAGGER_MS === undefined) CFG.BROWSER_STAGGER_MS = 1200;
  else if (!Number.isFinite(CFG.BROWSER_STAGGER_MS) || CFG.BROWSER_STAGGER_MS < 0) {
    p.push(`BROWSER_STAGGER_MS(${CFG.BROWSER_STAGGER_MS}) 无效，已改为 1200`);
    CFG.BROWSER_STAGGER_MS = 1200;
  } else if (CFG.BROWSER_STAGGER_MS > 30000) {
    p.push('BROWSER_STAGGER_MS 超过 30000，已截到 30000');
    CFG.BROWSER_STAGGER_MS = 30000;
  }
  if (CFG.FSTAR_ENABLED === undefined) CFG.FSTAR_ENABLED = false;
  if (!Array.isArray(CFG.FSTAR_ROOMS)) CFG.FSTAR_ROOMS = [];
  if (CFG.FSTAR_ENABLED && !CFG.FSTAR_ROOMS.length) {
    p.push('FSTAR_ROOMS 为空，已恢复为 [0,1,2]');
    CFG.FSTAR_ROOMS = [0, 1, 2];
  }
  if (CFG.FSTAR_DAILY_ENTRY_LIMIT === undefined) CFG.FSTAR_DAILY_ENTRY_LIMIT = 0;
  else if (!Number.isInteger(CFG.FSTAR_DAILY_ENTRY_LIMIT) || CFG.FSTAR_DAILY_ENTRY_LIMIT < 0) {
    const fixed = Number.isFinite(CFG.FSTAR_DAILY_ENTRY_LIMIT) ? Math.max(0, Math.floor(CFG.FSTAR_DAILY_ENTRY_LIMIT)) : 0;
    p.push(`FSTAR_DAILY_ENTRY_LIMIT(${CFG.FSTAR_DAILY_ENTRY_LIMIT}) 应为非负整数，已改为 ${fixed}`);
    CFG.FSTAR_DAILY_ENTRY_LIMIT = fixed;
  }
  // v1.11.0 每日场次: ENABLED=false 才是不限；ENABLED=true 时数值 0 合法(就是 0 场)
  if (CFG.DAILY_ENTRY_LIMIT_ENABLED === undefined) CFG.DAILY_ENTRY_LIMIT_ENABLED = false;
  if (CFG.DAILY_ENTRY_LIMIT === undefined) CFG.DAILY_ENTRY_LIMIT = 0;
  else if (!Number.isInteger(CFG.DAILY_ENTRY_LIMIT) || CFG.DAILY_ENTRY_LIMIT < 0) {
    const fixed = Number.isFinite(CFG.DAILY_ENTRY_LIMIT) ? Math.max(0, Math.floor(CFG.DAILY_ENTRY_LIMIT)) : 0;
    p.push(`DAILY_ENTRY_LIMIT(${CFG.DAILY_ENTRY_LIMIT}) 应为非负整数，已改为 ${fixed}`);
    CFG.DAILY_ENTRY_LIMIT = fixed;
  }
  if (CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED === undefined) CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED = false;
  if (CFG.CLAIM_WIN_SLIPPAGE_BPS === undefined) CFG.CLAIM_WIN_SLIPPAGE_BPS = 300;
  else if (!Number.isFinite(CFG.CLAIM_WIN_SLIPPAGE_BPS) || CFG.CLAIM_WIN_SLIPPAGE_BPS < 0 || CFG.CLAIM_WIN_SLIPPAGE_BPS > 5000) {
    p.push(`CLAIM_WIN_SLIPPAGE_BPS(${CFG.CLAIM_WIN_SLIPPAGE_BPS}) 超出 0~5000，已改为 300`);
    CFG.CLAIM_WIN_SLIPPAGE_BPS = 300;
  }
  // ---- v1.12.0 多代理 / 容量 / 归集 / 静默失败 / Gas 边界 ----
  if (!Number.isFinite(CFG.PROXY_CAPACITY_C) || CFG.PROXY_CAPACITY_C < 1 || CFG.PROXY_CAPACITY_C > 100) {
    p.push(`PROXY_CAPACITY_C(${CFG.PROXY_CAPACITY_C}) 应为 1~100 的整数，已改为 6`);
    CFG.PROXY_CAPACITY_C = 6;
  }
  CFG.PROXY_CAPACITY_C = Math.floor(CFG.PROXY_CAPACITY_C);
  const __durDefaults = { PROXY_WINDOW_MS: 600000, PROXY_COOLDOWN_MS: 300000, PROXY_BAN_COOLDOWN_MS: 3600000, PROXY_ATTRIBUTION_WINDOW_MS: 900000 };
  for (const k of Object.keys(__durDefaults)) {
    if (!Number.isFinite(CFG[k]) || CFG[k] < 1000) { p.push(`${k}(${CFG[k]}) 无效(<1000ms)，已改为 ${__durDefaults[k]}`); CFG[k] = __durDefaults[k]; }
  }
  if (!['warn', 'throttle', 'block'].includes(CFG.CAPACITY_POLICY)) { p.push(`CAPACITY_POLICY 只能是 warn/throttle/block，当前 "${CFG.CAPACITY_POLICY}"，已改为 warn`); CFG.CAPACITY_POLICY = 'warn'; }
  if (!(Number(CFG.CAPACITY_WINDOW_DEMAND) >= 0)) CFG.CAPACITY_WINDOW_DEMAND = 0;
  if (!Number.isFinite(CFG.PROXY_BAN_MIN_WALLETS) || CFG.PROXY_BAN_MIN_WALLETS < 2) CFG.PROXY_BAN_MIN_WALLETS = 2;
  if (!Number.isFinite(CFG.PROXY_WALLET_BAN_PROXIES) || CFG.PROXY_WALLET_BAN_PROXIES < 2) CFG.PROXY_WALLET_BAN_PROXIES = 2;
  if (!Number.isFinite(CFG.SILENT_FAIL_THRESHOLD) || CFG.SILENT_FAIL_THRESHOLD < 1) CFG.SILENT_FAIL_THRESHOLD = 2;
  CFG.SILENT_FAIL_THRESHOLD = Math.floor(CFG.SILENT_FAIL_THRESHOLD);
  if (!Number.isFinite(CFG.SILENT_FAIL_COOLDOWN_MS) || CFG.SILENT_FAIL_COOLDOWN_MS < 1000) CFG.SILENT_FAIL_COOLDOWN_MS = 60000;
  if (!Number.isFinite(CFG.SWEEP_GAS_RESERVE_PCT) || CFG.SWEEP_GAS_RESERVE_PCT < 100 || CFG.SWEEP_GAS_RESERVE_PCT > 300) { p.push(`SWEEP_GAS_RESERVE_PCT(${CFG.SWEEP_GAS_RESERVE_PCT}) 应为 100~300，已改为 130`); CFG.SWEEP_GAS_RESERVE_PCT = 130; }
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(CFG.SWEEP_TIME || ''))) { p.push(`SWEEP_TIME(${CFG.SWEEP_TIME}) 应为 HH:MM(UTC+8)，已改为 23:55`); CFG.SWEEP_TIME = '23:55'; }
  CFG.SWEEP_TIME = String(CFG.SWEEP_TIME).padStart(5, '0');
  if (CFG.GAME_WALLET_FUND_TIME === undefined || CFG.GAME_WALLET_FUND_TIME === null) CFG.GAME_WALLET_FUND_TIME = '08:50';
  else if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(CFG.GAME_WALLET_FUND_TIME))) { p.push(`GAME_WALLET_FUND_TIME(${CFG.GAME_WALLET_FUND_TIME}) 应为 HH:MM(UTC+8)，已改为 08:50`); CFG.GAME_WALLET_FUND_TIME = '08:50'; }
  CFG.GAME_WALLET_FUND_TIME = String(CFG.GAME_WALLET_FUND_TIME).padStart(5, '0');
  if (!Number.isFinite(CFG.GAME_WALLETS_PER_PROXY) || CFG.GAME_WALLETS_PER_PROXY < 1) CFG.GAME_WALLETS_PER_PROXY = 1;
  CFG.GAME_WALLETS_PER_PROXY = Math.min(50, Math.floor(CFG.GAME_WALLETS_PER_PROXY));
  if (!Number.isFinite(CFG.WALLET_FUND_FTS) || CFG.WALLET_FUND_FTS < 0) CFG.WALLET_FUND_FTS = 0;
  if (!Number.isFinite(CFG.PROXY_HEALTH_TIMEOUT_MS) || CFG.PROXY_HEALTH_TIMEOUT_MS < 500) CFG.PROXY_HEALTH_TIMEOUT_MS = 8000;
  if (!Number.isFinite(CFG.SWEEP_CHECK_MS) || CFG.SWEEP_CHECK_MS < 1000) CFG.SWEEP_CHECK_MS = 30000;
  if (!Number.isFinite(CFG.WALLET_FUND_BNB) || CFG.WALLET_FUND_BNB < 0) CFG.WALLET_FUND_BNB = 0.005;
  if (!Number.isFinite(CFG.WALLET_FUND_USDT) || CFG.WALLET_FUND_USDT < 0) CFG.WALLET_FUND_USDT = 10;
  if (!Number.isFinite(CFG.GAS_SPIKE_FACTOR) || CFG.GAS_SPIKE_FACTOR < 1.5) CFG.GAS_SPIKE_FACTOR = 5;
  // ---- v1.14.0 (1.txt) 边界 ----
  if (!Number.isFinite(CFG.WALLET_RESERVE_COUNT) || CFG.WALLET_RESERVE_COUNT < 0) CFG.WALLET_RESERVE_COUNT = 0;
  CFG.WALLET_RESERVE_COUNT = Math.min(5000, Math.floor(CFG.WALLET_RESERVE_COUNT));
  if (!Number.isFinite(CFG.WALLET_DAILY_LIMIT_TTL_MS) || CFG.WALLET_DAILY_LIMIT_TTL_MS < 0) CFG.WALLET_DAILY_LIMIT_TTL_MS = 0;
  if (!Number.isFinite(CFG.WALLET_CLEANUP_MS) || CFG.WALLET_CLEANUP_MS < 5000) CFG.WALLET_CLEANUP_MS = 60000;
  if (!Number.isFinite(CFG.WALLET_CLEANUP_INITIAL_DELAY_MS) || CFG.WALLET_CLEANUP_INITIAL_DELAY_MS < 0) CFG.WALLET_CLEANUP_INITIAL_DELAY_MS = 60000;
  if (!Number.isFinite(CFG.SWEEP_RETRY_MS) || CFG.SWEEP_RETRY_MS < 1000) CFG.SWEEP_RETRY_MS = 60000;
  if (!Number.isFinite(CFG.TRANSFER_BUSY_TIMEOUT_MS) || CFG.TRANSFER_BUSY_TIMEOUT_MS < 5000) CFG.TRANSFER_BUSY_TIMEOUT_MS = 120000;
  if (!['auto', 'same', 'switch', 'vpn'].includes(CFG.IP_ROTATE_MODE)) { p.push(`IP_ROTATE_MODE 只能是 auto/same/switch/vpn，当前 "${CFG.IP_ROTATE_MODE}"，已改为 auto`); CFG.IP_ROTATE_MODE = 'auto'; }
  if (!Number.isFinite(CFG.IP_ROTATE_TIMEOUT_MS) || CFG.IP_ROTATE_TIMEOUT_MS < 500) CFG.IP_ROTATE_TIMEOUT_MS = 8000;
  if (!Number.isFinite(CFG.IP_ROTATE_DELAY_MS) || CFG.IP_ROTATE_DELAY_MS < 0) CFG.IP_ROTATE_DELAY_MS = 1500;
  if (!Number.isFinite(CFG.IP_ROTATE_MIN_INTERVAL_MS) || CFG.IP_ROTATE_MIN_INTERVAL_MS < 0) CFG.IP_ROTATE_MIN_INTERVAL_MS = 30000;
  if (!Number.isFinite(CFG.IP_ROTATE_MAX_ATTEMPTS) || CFG.IP_ROTATE_MAX_ATTEMPTS < 1) CFG.IP_ROTATE_MAX_ATTEMPTS = 2;
  CFG.IP_ROTATE_MAX_ATTEMPTS = Math.min(10, Math.floor(CFG.IP_ROTATE_MAX_ATTEMPTS));
  if (!Number.isFinite(CFG.VPN_ROTATE_TIMEOUT_MS) || CFG.VPN_ROTATE_TIMEOUT_MS < 1000) CFG.VPN_ROTATE_TIMEOUT_MS = 30000;
  if (!Number.isFinite(CFG.MINER_SCAN_MS) || CFG.MINER_SCAN_MS < 10000) CFG.MINER_SCAN_MS = 900000;
  if (!Number.isFinite(CFG.MINER_SCAN_CONCURRENCY) || CFG.MINER_SCAN_CONCURRENCY < 1) CFG.MINER_SCAN_CONCURRENCY = 4;
  CFG.MINER_SCAN_CONCURRENCY = Math.min(32, Math.floor(CFG.MINER_SCAN_CONCURRENCY));
  if (!Number.isFinite(CFG.MINER_RELEASE_DAYS) || CFG.MINER_RELEASE_DAYS < 1) CFG.MINER_RELEASE_DAYS = 100;
  if (!Number.isFinite(CFG.MINER_WITHDRAW_SLIPPAGE_BPS) || CFG.MINER_WITHDRAW_SLIPPAGE_BPS < 0 || CFG.MINER_WITHDRAW_SLIPPAGE_BPS > 5000) CFG.MINER_WITHDRAW_SLIPPAGE_BPS = 200;
  for (const k of ['V9_POSITION_VAULT_ADDR', 'V9_GAME_LOCK_V7_ADDR', 'V9_LEGACY_GAME_LOCK_V7_ADDR', 'FSTAR_POSITION_VAULT_ADDR', 'FSTAR_MINING_VAULT_ADDR', 'V9_PAIR_ADDR', 'FSTAR_PAIR_ADDR']) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(String(CFG[k] || ''))) { p.push(`${k} 地址格式无效，已忽略该矿机/交易对数据源`); }
  }
  return p.concat(cfgProblems);
}

// ---------------- 日志 ----------------
// v1.8.0: 单日 fts-*.log 原先没有大小上限（外壳只对 console-*.log 做了滚动），
// 长期挂机可能写满磁盘。按 FTS_LOG_MAX_MB 切到带序号的新文件；用「切新文件」
// 而不是 rename，避开 stream.end() 异步与同名重建的竞态。业务逻辑零改动。
let logStream = null;
let logStreamBytes = 0;
let logSeq = 0;
const LOG_MAX_BYTES = Math.max(1, Number(process.env.FTS_LOG_MAX_MB) || 20) * 1024 * 1024;
function logFilePath() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return path.join(LOG_DIR, 'fts-' + day + (logSeq ? '.' + logSeq : '') + '.log');
}
function openLogStream() {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const f = logFilePath();
    logStream = fs.createWriteStream(f, { flags: 'a' });
    try { logStreamBytes = fs.statSync(f).size; } catch (e) { logStreamBytes = 0; }
    logStream.write(`\n===== 启动 v${VERSION} mode=${MODE} ${new Date().toLocaleString()} =====\n`);
  } catch (e) { /* 日志不可用时仅控制台 */ }
}
openLogStream();

const C = { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', b: '\x1b[36m', d: '\x1b[0m' };
const tss = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const short = a => (a || 'SYS').slice(0, 8);

function log(level, addr, msg, color) {
  const line = `[${tss()}] [${level}] [${short(addr)}] ${msg}`;
  console.log((color || '') + line + C.d);
  try {
    if (logStreamBytes > LOG_MAX_BYTES) {
      try { logStream && logStream.end(); } catch (e) { }
      logSeq++;
      openLogStream();
    }
    logStream.write(line + '\n');
    logStreamBytes += Buffer.byteLength(line + '\n');
  } catch (e) { }
}
// 同一原因的报错做节流，避免每个块刷屏（默认 60s 内只报一次）
// v1.8.0: errSeen 原先是唯一没有上限的 Map —— 归一化只替换十进制数字，
// tx.hash / 长十六进制串会不断产生新 key，长期挂机内存单调增长。现在加容量
// 上限 + TTL 淘汰，并把长十六进制串整体归一化。只影响日志节流，不影响业务判定。
const errSeen = new Map();
const ERR_SEEN_MAX = 2000;
const ERR_SEEN_TTL_MS = 300000;
function normErrKey(m) {
  // 顺序很重要：先整体吃掉 tx.hash 这类长串，再归一化十进制数字，否则
  // hash 里的数字会先被切成一串 '#'，长串正则就再也匹配不上了。
  return String(m).replace(/0x[a-fA-F0-9]{16,}/gi, 'HEX').replace(/\d+(\.\d+)?/g, '#');
}
function pruneErrSeen(now) {
  if (errSeen.size <= ERR_SEEN_MAX) return;
  const cutoff = now - ERR_SEEN_TTL_MS;
  for (const [k, v] of errSeen) if (v < cutoff) errSeen.delete(k);
  let drop = errSeen.size - ERR_SEEN_MAX;
  if (drop > 0) for (const k of errSeen.keys()) { if (drop-- <= 0) break; errSeen.delete(k); }
}
function errOnce(addr, m, ms) {
  const gap = ms === undefined ? 60000 : ms;
  const key = (addr || '') + '|' + normErrKey(m);
  const now = Date.now();
  const last = errSeen.get(key) || 0;
  if (now - last < gap) return;
  errSeen.set(key, now);
  pruneErrSeen(now);
  err(addr, m);
}

const info = (a, m) => log('INFO', a, m);
const ok = (a, m) => log(' OK ', a, m, C.g);
const warn = (a, m) => log('WARN', a, m, C.y);
const err = (a, m) => log('ERR ', a, m, C.r);
const fatal = (a, m) => log('FATAL', a, m, C.r);

// 警告就是警告: 用黄色 WARN，不要打成红色 ERR 吓人
function warnOnce(addr, m, ms) {
  const gap = ms === undefined ? 60000 : ms;
  const key = 'W|' + (addr || '') + '|' + normErrKey(m);
  const now = Date.now();
  if (now - (errSeen.get(key) || 0) < gap) return;
  errSeen.set(key, now);
  pruneErrSeen(now);
  warn(addr, m);
}

// ---------------- 错误详情 ----------------
function decodeRevert(e) {
  try {
    const data = e.data || (e.info && e.info.error && e.info.error.data) || (e.error && e.error.data);
    if (typeof data === 'string' && data.startsWith('0x08c379a0')) {
      return ethers.AbiCoder.defaultAbiCoder().decode(['string'], '0x' + data.slice(10))[0];
    }
    if (typeof data === 'string' && data !== '0x') return 'raw=' + data.slice(0, 20) + '...';
  } catch (x) { }
  return null;
}
function formatError(e) {
  if (!e) return '未知错误';
  const parts = [];
  parts.push('code=' + (e.code || e.name || 'UNKNOWN'));
  const msg = e.shortMessage || e.reason || e.message || '';
  if (msg) parts.push('msg=' + String(msg).replace(/\n/g, ' ').slice(0, 300));
  const rv = decodeRevert(e);
  if (rv) parts.push('revert=' + rv);
  if (e.action) parts.push('action=' + e.action);
  if (e.transaction && e.transaction.to) parts.push('to=' + e.transaction.to);
  if (e.info && e.info.error && e.info.error.message) parts.push('rpc=' + String(e.info.error.message).slice(0, 200));
  return parts.join(' | ');
}
function rpcDetail(e) {
  if (!e) return '';
  const bits = [];
  const push = v => { if (v && typeof v === 'string' && bits.length < 10) bits.push(v); };
  push(e.shortMessage); push(e.reason); push(e.message);
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 3) return;
    if (o.message) push(o.message);
    if (o.code !== undefined) push(String(o.code));
    if (o.error) walk(o.error, depth + 1);
    if (o.info) walk(o.info, depth + 1);
  };
  walk(e.error, 0); walk(e.info, 0);
  return bits.join(' | ');
}
// "还没到能领的时候 / 暂时因资金或节点原因领不了"的 revert: 不能标记为已领取，
// 否则结算窗口一开、或资金/gas 补上后就永远错过 —— 这正是"钱后来够了却没再领"的根因。
function isTransientClaimRevert(e) {
  const t = (decodeRevert(e) || '') + ' ' + (e && (e.reason || e.shortMessage || e.message) || '') + ' ' + rpcDetail(e);
  return /not refunding|vrf pending|not drawn|please wait|try again|still open|not settled|not ended|not complete|round not|insufficient funds|insufficient balance|not enough|too early|not ready|window|gas too low|underpriced/i.test(t);
}
// 只有"明确是终态"的 revert 才允许永久标记为已领，避免把可恢复的失败误判为永久。
// 拿不准(空 reason / 未知 revert)一律不算终态 -> 不标记，留给下一轮重试。
function isTerminalClaimSkipReason(e) {
  const t = (decodeRevert(e) || '') + ' ' + (e && (e.reason || e.shortMessage || e.message) || '') + ' ' + rpcDetail(e);
  return /already claimed|already refunded|already paid|already received|not in round|not\s+(?:a\s+|the\s+)?winner|not eligible|no refund|nothing to claim|已经领|已领取|没有可领/i.test(t);
}
function isNetworkErr(e) {
  if (!e) return false;
  if (['NETWORK_ERROR', 'TIMEOUT', 'SERVER_ERROR'].includes(e.code)) return true;
  const s = rpcDetail(e);
  // v1.8.6: 429 必须带词边界。错误详情里嵌着交易 calldata/随机地址等十六进制串，
  // 裸 /429/ 会命中 "0x…a429b…" 这种纯巧合子串 —— 真实链压测实测: 业务 revert
  // (missing revert data) 因 from 地址恰好含 "429" 被误判成网络故障，触发无辜节点冷却。
  return /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|fetch failed|socket hang up|could not coalesce|\b429\b|too many requests|rate limit/i.test(s);
}
// console.log 写管道是异步的，直接 process.exit 可能在 flush 前退出、把最后几行截掉
// (重定向到文件时尤其明显)。这里等 stdout 排空再退，exitCode 先设好兜底。
function exitFlush(code) {
  process.exitCode = code;
  try { process.stdout.write('', () => process.exit(code)); }
  catch (e) { process.exit(code); }
}
// v1.8.0: Promise.race 不会取消落败分支 —— 超时定时器会一直挂到 ms 到点。
// 高频 RPC 下会累积大量「已完成但仍待触发」的 Timeout 句柄。finally 里显式
// clearTimeout；返回值、超时抛错时机、错误对象与原版完全一致。
function withTimeout(p, ms, label) {
  let timer = null;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(
      new Error('超时 ' + ms + 'ms: ' + (label || '')), { code: 'TIMEOUT' })), ms);
  });
  return Promise.race([p, timeout]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

// ---------------- ABI ----------------
const QUEUE_ABI = [
  'function currentRound(uint8 room) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function enterQueue(uint8 room, address referrer)',
  // v1.9.0: V9 入场必须使用官方许可；round 绑定当前链上 expectedRound(room)。
  // v1.10.0 修复: V9 的 enterQueueWithPermit 有 4 个参数(room, referrer, permit, signature)，
  // 与官网 bundle index-BPuZa_S7.js 的 ABI 和实际调用 args:[room,referrer,permitObj,sig] 一致；
  // 此前误用了 FStar 的 3 参数签名，ethers 编码 4 个实参会直接抛错，真实 V9 入场永远发不出去。
  // FStar 队列没有 referrer 参数，见下方 FSTAR_QUEUE_ABI。
  'function expectedRound(uint8 room) view returns (uint256)',
  'function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
  'function claimRefundOnly(uint8 room, uint256 roundIndex)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)',
  // v1.11.0: claimWin 最小输出(官网同款): winClaimFloorFts(room) 协议下限 / router().getAmountsOut(USDT→FTS) 报价
  'function winClaimFloorFts(uint8 room) view returns (uint256)',
  'function router() view returns (address)',
  'function formLP(uint8 room)',
  'function pendingQuotaUsd(address) view returns (uint256)',
  'function quotaMigrated(address) view returns (bool)',
  'function roomCount() view returns (uint8)',
  // v1.8.6: 补上链上实际存在的 referrerOfV2 —— 此前 ABI 缺失导致 resolveReferrer
  // 每次都抛 "not a function" 被静默吞掉，推荐人自动识别从未生效(README 承诺的功能)。
  // 已对照官网 bundle ABI 与链上 eth_call 双重核验(随机地址返回零地址，不 revert)。
  'function referrerOfV2(address) view returns (address)',
  'function allowance(address owner, address spender) view returns (uint256)' // 仅用于兼容性探测
];
// V9 全局风控熔断：true 时不得发起新的入场（官方允许领取/退款，脚本仍按官方规则处理）。
const V9_RISK_ABI = [
  'function circuitTripped() view returns (bool)'
];
// v1.9.0: 子币 FStar（FTS STAR 星辰计划，官方门户 /fstar/）独立队列 ABI。
// 取自 2026-12-19 官方 bundle index-B80kZMwM.js 的 ABI 声明（只列入场/只读所需）。
const FSTAR_QUEUE_ABI = [
  'function expectedRound(uint8 room) view returns (uint256)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketFts, uint256 maxCapacity, uint8 winnerCount, uint256 loserAirdropUsd, uint256 winQuotaFts, uint256 activateQuotaFts, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function getRoundInfo(uint8 room, uint256 roundId) view returns (uint8 state, uint256 entryCount, uint256 startTime, uint256 vrfRequestId, uint256 winnerClaimDeadline, address[] winners)',
  'function roundsRemainingToday(uint8 room) view returns (uint16)',
  'function effectiveDailyRoundLimit(uint8 room) view returns (uint16)',
  'function getUserRoundStatus(uint8 room, uint256 roundId, address user) view returns (bool joined, bool isWinner, bool refundClaimed, bool winClaimed)',
  'function enterQueueWithPermit(uint8 room, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function claimRefundOnly(uint8 room, uint256 roundId)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundId)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFstarBought)',
  'function roundCount(uint8 room) view returns (uint256)',
  // v1.13.0: 新 FStar 队列(2026-12-25 官方更新)新增波次排期(09:30/15:30/20:30)与超时/VRT 卡住自救接口
  'function roundScheduleEnforced(uint8 room) view returns (bool)',
  'function settleOrRefundTimeout(uint8 room)',
  'function refundStuckVrf(uint8 room)',
  // v1.11.0: 中奖 claimWin 最小输出(官网同款: buybackBps → router.getAmountsOut(FTS→FSTAR) 减滑点)
  'function buybackBps() view returns (uint256)',
  'function router() view returns (address)'
];
// DEX 路由(官网 claimWin 报价用): PancakeSwap V2 Router getAmountsOut
const ROUTER_ABI = [
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)'
];
// v1.11.0: FStar 官网推荐关系适配器(与 V9 队列 referrerOfV2 读同一份链上绑定关系)
const FSTAR_REFERRAL_ADAPTER_ADDR = '0x61773098E9aF2e1a979bF30eCf83dB2915BC48c6';
const REFERRAL_ADAPTER_ABI = [
  'function referrerOf(address user) view returns (address)',
  'function directCountOf(address user) view returns (uint256)'
];
const FSTAR_RISK_ABI = ['function circuitTripped() view returns (bool)'];
const FSTAR_ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  // v1.11.0: 灵活资金决策 FTS 凑单(tryFlexTopUp 从富余账号转 FTS 给缺门票的账号)需要 transfer
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)'
];
// 矿机金库: 新版(v8)按档位释放，pendingOf 为当前可领总额
const MINING_V8_ABI = [
  'function pendingOf(address) view returns (uint256)',
  'function trancheCount(address) view returns (uint256)',
  'function machineOf(address) view returns ((uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool done)[] list, bool isActive)',
  'function claim() returns (uint256)',
  'function claimTranche(uint256 index) returns (uint256)'
];
// 老版矿机金库
const MINING_LEGACY_ABI = [
  'function pendingReward(address) view returns (uint256)',
  'function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)',
  'function claim() returns (uint256)'
];
const USDT_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
];
// ---- v1.14.0 (1.txt #6): 矿机仓位/撤仓 ABI (2026-12-26 官网 bundle 核对) ----
// V9 新版仓位金库: 矿机以 LP 仓位表示，withdrawPosition 可提前撤仓(带滑点保护 minUsdt/minFts)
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
// FStar 子币仓位金库: 同样用 LP 仓位表示矿机，withdrawPosition 提前撤仓(minFtsOut/minFstarOut)
const FSTAR_POSITION_VAULT_ABI = [
  'function activePositionCount(address) view returns (uint256)',
  'function userPositionIds(address, uint256) view returns (uint256)',
  'function positions(uint256) view returns (uint256 id, address owner, uint256 room, uint256 lpAmount, uint256 initialFtsLeg, uint256 initialFstarLeg, uint256 totalQuotaUsd, uint256 releasedUsd, uint256 totalClaimedFstar, uint256 startDay, uint256 claimedDays, bool machineDone, bool lockActive)',
  'function pendingPositionReward(uint256) view returns (uint256 pendingUsd, uint256 estimatedFstar, uint256 claimableDaysCount)',
  'function claimPosition(uint256)',
  'function claimAllPositions()',
  'function withdrawPosition(uint256 id, uint256 minFtsOut, uint256 minFstarOut)'
];
// V9 老版游戏锁仓(母币矿机的旧形态)
const GAME_LOCK_V7_ABI = [
  'function gameLockOf(address) view returns (uint256 lpAmount, uint256 usdtLeg, uint256 ftsLeg, bool active)',
  'function withdrawGameLP()'
];
// FStar 矿机金库(可选数据源: 若地址有合约代码则尝试读取 active 机器)
const FSTAR_MINING_VAULT_ABI = [
  'function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)',
  'function pendingOf(address) view returns (uint256)'
];
// DEX Pair (撤仓 minOut 计算需要 totalSupply/reserves/token0/token1)
const MINER_PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function totalSupply() view returns (uint256)'
];
const MINING_V8_MACHINE_ABI = [
  'function machineOf(address) view returns ((uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool done)[] list, bool isActive)'
];

// ---------------- 并发闸门 ----------------
// 公共节点对并发很敏感(429)，全局限制同时在飞的请求数，并保证最小间隔
class Semaphore {
  constructor(max) { this.max = Math.max(1, max); this.n = 0; this.q = []; this.lastAt = 0; }
  async acquire() {
    if (this.n < this.max) {
      this.n++;
    } else {
      // 排队等待: release() 会把令牌"直接转交"给等待者(不减少 n)，
      // 所以这里绝不能再自增 —— 否则等待者恢复前新来的 acquire 会看到 n<max 插队，
      // 最终并发数被顶穿，超过 RPC_MAX_CONCURRENT。
      await new Promise(r => this.q.push(r));
    }
    const gap = CFG.RPC_MIN_SPACING_MS - (Date.now() - this.lastAt);
    if (gap > 0) await sleep(gap);
    this.lastAt = Date.now();
  }
  release() {
    const next = this.q.shift();
    if (next) { next(); return; }   // 令牌转交，n 保持不变
    this.n = Math.max(0, this.n - 1);
  }
  async run(fn) { await this.acquire(); try { return await fn(); } finally { this.release(); } }
}
const rpcGate = new Semaphore(CFG.RPC_MAX_CONCURRENT);

// ---------------- 多节点分层池 ----------------
// 每个节点一个独立闸门(按档位定阈值)，账号平摊到节点；节点闸门满/冷却时溢出到负载最低的健康节点。
// 这样 100 个账号的请求分散到 N 个节点并行，而不是全挤在单一节点/单一闸门。
function nodeTier(url) {
  // BSC 官方 dataseed 域名(bnbchain.org 及其两个官方社区镜像 defibit.io/ninicoin.io)
  // = 快档(闸门14)，其余公共节点 = 慢档(闸门12)
  return /(bnbchain\.org|defibit\.io|ninicoin\.io)/.test(url) ? 'fast' : 'slow';
}
// v1.8.6: 禁用 ethers 的请求批处理(batchMaxCount:1)。真实链 100 账号压测发现两类
// 批量专属故障: ①官方 dataseed 对批量 eth_call 直接限流(-32005 "method eth_call
// in batch triggered rate limit" -> BAD_DATA 风暴, 单次压测 140 次); ②thirdweb 对
// 批量请求体返回 413 Payload Too Large(70 次)。引擎自有"每节点闸门 + 40ms 最小间隔"
// 限流体系, 不依赖 ethers 合批; 关闭后每个请求独立走闸门, 节点负载可预测, 两类故障归零。
const PROVIDER_OPTS = { staticNetwork: true, batchMaxCount: 1 };
class NodeConn {
  constructor(url, max) {
    this.url = url;
    this.gate = new Semaphore(max);
    this.provider = new ethers.JsonRpcProvider(url, CFG.CHAIN_ID, PROVIDER_OPTS);
    this.cooldownUntil = 0;
    this.latency = 0;
    this.ok = true;
    this.inflight = 0;
    this.sent = 0;
    this.failed = 0;
  }
  get available() { return this.ok && this.cooldownUntil <= Date.now(); }
  get load() { return this.gate.n / this.gate.max; }
}
class NodePool {
  constructor(urls) {
    this.nodes = urls.map(u => new NodeConn(u, CFG.NODE_TIER_CONCURRENCY[nodeTier(u)]));
    this.enabled = CFG.NODE_POOL_ENABLED && this.nodes.length > 0;
  }
  // 选节点: 优先 preferred(账号专属节点)，其不可用/满则挑负载最低的健康节点
  pick(preferred) {
    if (preferred && preferred.available && preferred.load < 0.9) return preferred;
    // v1.8.0: 线性选 (load, latency) 最小者。原来每次 RPC 都 filter + slice + sort，
    // 产生两份临时数组并做 O(n log n) 排序；线性扫描结果完全一致，零临时分配。
    // 不改动节点池、并发闸门、冷却判定等任何逻辑。
    let best = null, bestLoad = Infinity, bestLat = Infinity, sawHealthy = false;
    for (const n of this.nodes) {
      if (!n.available) continue;
      sawHealthy = true;
      const l = n.load;
      if (l < bestLoad || (l === bestLoad && n.latency < bestLat)) {
        best = n; bestLoad = l; bestLat = n.latency;
      }
    }
    if (sawHealthy) return best;
    // 全部冷却：退回负载最低（与旧行为一致）
    let fallback = this.nodes[0];
    for (const n of this.nodes) {
      if (n.load < fallback.load || (n.load === fallback.load && n.latency < fallback.latency)) fallback = n;
    }
    return fallback;
  }
  // 在选中节点的闸门内执行 fn(provider, node)。核心: 把请求分散到各节点独立闸门。
  // fn 第二个参数是选中的节点对象，供 RpcManager 在 429/失败时精准冷却该节点。
  async run(fn, preferred) {
    if (!this.enabled) return rpcGate.run(() => fn(this.nodes[0].provider, this.nodes[0]));
    // 重试时重新选节点: 排队等待期间原节点可能已被 429 冷却，不能在 acquire 后还打它
    for (let attempt = 0; attempt < 4; attempt++) {
      const node = this.pick(preferred);
      await node.gate.acquire();
      // 关键: 拿到令牌后再确认节点仍可用。若排队期间被冷却，释放令牌重选，
      // 否则已被冷却的节点仍会收到请求，导致同一节点被反复 429(实测会连续冷却 10 次)
      if (!node.available && this.nodes.some(n => n.available)) {
        node.gate.release();
        preferred = null;
        continue;
      }
      node.inflight++;
      try {
        const r = await fn(node.provider, node);
        node.sent++;
        node.failed = 0;   // v1.8.6: 成功即清零连续失败计数(分级冷却依赖"连续"语义)
        return r;
      } finally {
        node.inflight--;
        node.gate.release();
      }
    }
    // 所有节点都在冷却: 兜底用负载最低的(总比卡死强)
    const node = this.pick(null);
    await node.gate.acquire();
    node.inflight++;
    try { return await fn(node.provider, node); }
    finally { node.inflight--; node.gate.release(); }
  }
  cooldown(node, ms) { if (node) { node.cooldownUntil = Date.now() + (ms || 30000); } }
  stats() { return this.nodes.map(n => `${n.url.replace('https://','')}:${n.gate.max}/${n.inflight}${n.available ? '' : '(冷却)'}`).join(' '); }
}
const nodePool = new NodePool(CFG.HTTP_POOL);

// ---------------- 429 / 限流识别 ----------------
function isRateLimited(e) {
  const s = (e.shortMessage || e.message || '') + (e.info && e.info.error && e.info.error.message || '');
  // v1.8.6: 429 加词边界(\b)，防止错误详情里的十六进制串(calldata/地址/哈希)巧合命中
  if (e.code === 'SERVER_ERROR' && /\b429\b|too many requests|rate limit|over rate|exceed/i.test(s)) return true;
  // v1.8.6: ethers v6 会把多数非标准 JSON-RPC 错误(含节点限流)包成
  // UNKNOWN_ERROR("could not coalesce error")或 BAD_DATA("missing response for request")，
  // 原始限流文案嵌在 message/嵌套 error 里(实测官方 dataseed 对批量 eth_call 返回
  // -32005 "method eth_call in batch triggered rate limit" 就是 BAD_DATA 形态)。
  // 不补这些形态，429 专用路径(30s 冷却+计数)永远不触发，全靠通用网络错误路径兜底。
  // 注意: 这里只认明确的限流文案，不认裸 "429"(可能误伤 revert 数据里的哈希/地址子串)，
  // 也不认 "exceed"(业务 revert "transfer amount exceeds balance" 会命中，绝不能当成限流)。
  if ((e.code === 'UNKNOWN_ERROR' || e.code === 'BAD_DATA') && /too many requests|rate limit/i.test(rpcDetail(e))) return true;
  return false;
}
// v1.8.5: 有些公共节点只允许 eth_blockNumber/eth_getBalance，读合约时返回
// "The method eth_call is not supported." —— 这是节点能力问题(不是业务 revert)，
// 必须冷却换节点，否则会一直打同一个废节点刷 CALL_EXCEPTION。
function isNodeCallUnsupported(e) {
  const s = rpcDetail(e) + ' ' + (e && e.info && e.info.error && e.info.error.message || '');
  return /eth_call is not supported|method .*not supported|method not allowed|not supported.*eth_call/i.test(s);
}
// 节点冷却表: 被限流的节点短时间内不再使用
const cooldown = new Map();
const cooldownLeft = url => Math.max(0, (cooldown.get(url) || 0) - Date.now());
function markCooldown(url, ms) { cooldown.set(url, Date.now() + ms); }

// ---------------- RPC 管理器 ----------------
class RpcManager {
  constructor(urls) {
    this.urls = urls.slice();
    this.index = 0;
    this.provider = null;
    this.failStreak = 0;
    this.listeners = [];
    this.stats429 = 0;
    this.rotating = null;   // 换节点去重: 并发的 rotate() 共用同一次探测结果
  }
  onRotate(fn) { this.listeners.push(fn); }
  makeProvider(url) {
    return new ethers.JsonRpcProvider(url, CFG.CHAIN_ID, PROVIDER_OPTS);
  }
  async probe(url) {
    const t0 = Date.now();
    try {
      const p = this.makeProvider(url);
      const h = await withTimeout(p.getBlockNumber(), CFG.PROBE_TIMEOUT_MS, 'getBlockNumber');
      // 有些公共节点允许 eth_blockNumber 但屏蔽 eth_call(会报 400 / "eth_call is not supported")，
      // 这种节点会导致预演和余额读取全挂，必须在这里筛掉。
      // v1.8.4: 探测用短超时(默认5s)，坏节点快速失败；正式调用仍用 RPC_TIMEOUT_MS(12s)。
      const ret = await withTimeout(p.call({ to: CFG.USDT_ADDR, data: '0x313ce567' }), CFG.PROBE_TIMEOUT_MS, 'eth_call');
      if (!ret || ret === '0x') throw new Error('eth_call 返回空');
      // v1.8.5: 再读一次队列合约的 roomCount()（selector 0xdf93a4e3，正常返回 4）。
      // 实测有节点(meowrpc)只读 USDT 能过、读队列却返回 "The method eth_call is not supported."，
      // 必须在探测阶段就筛掉这种半残节点。用 roomCount 而非 currentRound，后者在无轮次时会 revert。
      const qret = await withTimeout(p.call({ to: CFG.QUEUE_ADDR, data: '0xdf93a4e3' }), CFG.PROBE_TIMEOUT_MS, 'eth_call(queue)');
      if (!qret || qret === '0x') throw new Error('队列合约 eth_call 返回空');
      // v1.8.6: 并发脆弱筛查。实测 bsc.drpc.org 串行全过、并发>=2 却 100% 返回
      // "400 Bad Request" —— 三项串行探测拦不住这类节点，进池后会在多账号负载下
      // 持续报错刷冷却。这里发 4 路并发 getBlockNumber，失败 >=2 判为并发脆弱剔除。
      const burst = await Promise.allSettled(Array.from({ length: 4 }, () =>
        withTimeout(p.getBlockNumber(), CFG.PROBE_TIMEOUT_MS, 'burst')));
      const burstFail = burst.filter(r => r.status === 'rejected').length;
      if (burstFail >= 2) throw new Error(`并发脆弱: 4 路并发请求 ${burstFail} 路失败(串行正常, 高并发下不可用)`);
      // v1.8.6: revert data 完整性筛查。实测 blockrazor 在负载下会把合约 revert 的 data
      // 剥掉(变成 "missing revert data")——引擎靠 revert 文本区分"终态/瞬态"领取分类，
      // data 被剥会把"已领取"当网络故障无限重试(白烧请求)或把可领的误标永久跳过(漏领)。
      // 用一笔必然业务 revert 的调用(领取不存在的轮次 999999999)验证节点回传 data。
      try {
        await withTimeout(p.call({
          to: CFG.QUEUE_ADDR,
          // claimRefundAndAirdrop(0, 999999999): selector + uint8(0) + uint256(999999999)
          data: '0xd526ec6c' + '0'.repeat(64) + '0'.repeat(56) + '3b9ac9ff'
        }), CFG.PROBE_TIMEOUT_MS, 'revert-probe');
        // 竟然没 revert: 该节点对无效调用返回空成功，同样不可信
        throw new Error('revert 探测未按预期失败，节点返回不可信');
      } catch (e2) {
        if (/revert 探测未按预期失败/.test(e2.message)) throw e2;
        const hasData = !!(e2.data || (e2.info && e2.info.error && e2.info.error.data));
        const isRevert = e2.code === 'CALL_EXCEPTION' || /revert/i.test(String(e2.shortMessage || e2.message || ''));
        if (isRevert && !hasData) throw new Error('节点剥离 revert data(missing revert data)，会破坏领取终态/瞬态分类');
        if (!isRevert) throw e2;   // 其它异常(超时/网络)按原样抛出
      }
      return { url, latency: Date.now() - t0, height: h, ok: true };
    } catch (e) {
      return { url, ok: false, error: e };
    }
  }
  // v1.8.6: 把一轮探测结果同步进 nodePool(pickBest 与 _rotate 共用同一口径):
  // 探测通过的节点恢复可用并刷新延迟(解除启动期/故障期打的池层冷却)，
  // 探测失败的节点冷却 5 分钟。本轮没被探测的节点(如 rotate 第一轮跳过冷却节点)保持原状。
  // 修复: 旧实现只有 pickBest 做同步，运行期 rotate 换节点后，
  // 启动时被剔除的节点即使恢复也永远不会复活，坏节点也不进池层冷却。
  syncPool(rs) {
    if (!nodePool.enabled || !Array.isArray(rs) || !rs.length) return;
    let changed = false;
    for (const n of nodePool.nodes) {
      const r = rs.find(x => x.url === n.url);
      if (!r) continue;                        // 本轮未探测，不动
      if (r.ok) {
        if (!n.ok || n.cooldownUntil > Date.now()) changed = true;
        n.latency = r.latency; n.ok = true; n.cooldownUntil = 0;
      } else {
        if (n.ok) changed = true;
        n.ok = false; n.cooldownUntil = Date.now() + 300000;
      }
    }
    if (changed) nodePool.nodes.sort((a, b) => (a.latency || 99999) - (b.latency || 99999));
    return changed;
  }
  async pickBest() {
    const rs = await Promise.all(this.urls.map(u => this.probe(u)));
    const good = rs.filter(r => r.ok).sort((a, b) => a.latency - b.latency);
    if (!good.length) {
      const detail = rs.map(r => `${r.url} -> ${r.error ? (r.error.shortMessage || r.error.message) : 'x'}`).join('; ');
      throw new Error('所有 HTTP 节点不可用: ' + detail);
    }
    good.forEach(r => info('SYS', `节点可用: ${r.url} 延迟=${r.latency}ms 高度=${r.height}`));
    // 把探测结果同步到 nodePool: 不可用节点标记冷却，可用的记录延迟
    this.syncPool(rs);
    if (nodePool.enabled) {
      nodePool.nodes.sort((a, b) => (a.latency || 99999) - (b.latency || 99999));
      ok('SYS', `节点分层池已就绪: ${nodePool.nodes.filter(n => n.ok).length}/${nodePool.nodes.length} 个节点，每节点独立闸门(${CFG.NODE_TIER_CONCURRENCY.fast}/${CFG.NODE_TIER_CONCURRENCY.slow})`);
    }
    this.index = this.urls.indexOf(good[0].url);
    this.provider = this.makeProvider(good[0].url);
    ok('SYS', `主节点: ${good[0].url} (${good[0].latency}ms)`);
    return this.provider;
  }
  async rotate() {
    // 多账号/多循环可能同时触发换节点: 合并成一次探测，避免同一 URL 被并发打 4 次、日志刷屏
    if (this.rotating) return this.rotating;
    this.rotating = this._rotate()
      .catch(e => { warnOnce('SYS', '切换节点异常: ' + formatError(e), 60000); return false; })
      .finally(() => { this.rotating = null; });
    return this.rotating;
  }
  async _rotate() {
    const old = this.urls[this.index];
    // v1.8.4: 并行探测所有候选(原来串行逐个等，坏节点 12s 一个要等一串)。
    // 用 PROBE_TIMEOUT_MS 短超时，整体耗时 = 最慢的一个探测，而不是所有节点之和。
    // 第一轮排除冷却节点；全灭时第二轮放宽(忽略冷却)再试一次。
    for (let pass = 0; pass < 2; pass++) {
      const candidates = this.urls
        .map((u, idx) => ({ u, idx }))
        .filter(({ u }) => pass === 1 || cooldownLeft(u) <= 0);
      if (!candidates.length) continue;
      const rs = await Promise.all(candidates.map(async ({ u, idx }) => ({ ...(await this.probe(u)), idx })));
      for (const r of rs) {
        if (!r.ok) warnOnce('SYS', `备用节点不可用 ${r.url}: ${formatError(r.error)}`, 60000);
      }
      const good = rs.filter(r => r.ok).sort((a, b) => a.latency - b.latency);
      if (good.length) {
        const best = good[0];
        // v1.8.6: 同步池健康状态(恢复的节点复活、失败的节点冷却)，再切主节点并通知监听者
        this.syncPool(rs);
        this.index = best.idx;
        this.provider = this.makeProvider(best.url);
        this.failStreak = 0;
        warn('SYS', `已切换节点: ${old} -> ${best.url} (${best.latency}ms，${good.length} 个可用)`);
        for (const fn of this.listeners) { try { fn(this.provider); } catch (e) { } }
        return true;
      }
    }
    warn('SYS', '所有节点探测失败(或被限流冷却)，3 秒后重试');
    await sleep(3000);
    return false;
  }
  async rpc(fn, label, preferred) {
    let lastErr;
    let usedNode = null;
    for (let i = 0; i < CFG.MAX_RPC_RETRY; i++) {
      // 闸门只保护"发请求"这一瞬间；重试的退避/换节点必须在闸门外，
      // 否则一次慢/失败的重试会占住名额，把整个引擎堵死(实测会静默卡住)
      // 通过 nodePool 分发: fn 收到被选中节点的 provider 和 node 对象。
      try {
        const r = await nodePool.run((provider, node) => {
          usedNode = node;
          // 全局兜底超时: 没有它，一个卡死的 HTTP 请求会永久占住闸门名额，静默死锁
          return withTimeout(Promise.resolve(fn(provider, node)), CFG.RPC_TIMEOUT_MS, 'rpc');
        }, preferred);
        this.failStreak = 0;
        return r;
      } catch (e) {
        lastErr = e;
        this.failStreak++;
      }
      // ---- 以下重试逻辑都在闸门之外 ----
      if (isRateLimited(lastErr)) {
        this.stats429++;
        const backoff = 2000 * (i + 1);
        const badUrl = usedNode ? usedNode.url : this.urls[this.index];
        warn('SYS', `节点限流(429) 第 ${this.stats429} 次，冷却 ${badUrl} 30s 并切换到其它节点: ${formatError(lastErr).slice(0, 110)}`);
        nodePool.cooldown(usedNode, 30000);
        markCooldown(badUrl, 30000);
        await this.rotate();
        await sleep(backoff);
        continue;
      }
      const nodeBroken = isNodeCallUnsupported(lastErr) || isNetworkErr(lastErr);
      const transient = ['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'BAD_DATA'].includes(lastErr.code) || !lastErr.code || nodeBroken;
      if (transient) {
        if (usedNode) {
          usedNode.failed++;
          // v1.8.6: 分级冷却(100 账号真实链压测结论)。
          // 旧逻辑把网络类错误(TIMEOUT/重置)一次性冷却 5 分钟 —— 领取扫描首轮风暴
          // (100 账号 × 回看20轮 × 2次staticCall ≈ 数千次 eth_call)会让偶发变慢的健康节点
          // 被成批打入 5 分钟冷却，实测节点池从 15/16 掉到 4/16，剩余节点被压垮形成连锁。
          // 现在: 能力型故障(eth_call 不支持)是确定性的，维持 5 分钟；网络类抖动从 5s 起
          // 按连续失败次数指数升级(5s→10s→…→300s 封顶)，成功一次即清零。
          // 真死节点仍会被 rotate 探测失败 + syncPool 标记 300s 冷却，不会漏杀。
          const cool = isNodeCallUnsupported(lastErr)
            ? 300000
            : Math.min(300000, 5000 * Math.pow(2, Math.max(0, usedNode.failed - 1)));
          nodePool.cooldown(usedNode, cool);
        }
        if (nodeBroken || this.failStreak >= 2) {
          warnOnce('SYS', `节点不可用(${formatError(lastErr).slice(0, 70)})，冷却并切换: ${usedNode ? usedNode.url : ''}`, 60000);
          await this.rotate();
        }
        await sleep(400 * (i + 1));
        continue;
      }
      throw lastErr;
    }
    throw lastErr;
  }
  // 统一的"受闸门保护"的直连调用(用于不经过重试逻辑的场景)
  gated(fn) { return nodePool.enabled ? nodePool.run(fn) : rpcGate.run(fn); }
  // 账号专属节点: 按索引平摊到各节点(节点数=账号数时一对一，多账号则轮转平摊)
  nodeFor(index) { return nodePool.enabled ? nodePool.nodes[index % nodePool.nodes.length] : null; }
}

// ---------------- 全局状态 ----------------
const mgr = new RpcManager(CFG.HTTP_POOL);
const instances = [];

// ================= v1.12.0: 运维调度层（多代理池 / 归因 / 容量 / 静默失败 / 归集 / Gas） =================
// 说明: 这些能力由 V9 引擎包内的 ops 模块提供纯逻辑，这里只做与主引擎的接线。
//       未配置 PROXY_POOL 时 = 直连单出口，旧行为完全不变（旧回归场景全部走这条路径）。
const V9OPS = (V9ENGINE && V9ENGINE.ops) || null;
const OPS = {
  pool: null,          // ProxyPool
  affinity: null,      // AffinityScheduler
  attributor: null,    // BanAttributor
  silent: null,        // SilentFailureTracker
  gas: null,           // GasLedger
  admitted: null,      // Set<addr>  throttle 策略下放行的钱包
  appliedVerdicts: new Set(),
  alertLastAt: 0,
  alertLastMsg: '',
  rr: 0,
  pkByAddr: new Map(), // address(lower) -> privateKey（归集/新钱包用，绝不落日志）
  transferBusy: new Map(), // address(lower) -> {kind:'fund'|'sweep', at} 转入/转出互斥锁(v1.14.0)
  ipRotating: new Set(),   // 正在换 IP 的代理 id(v1.14.0)
  ipTracker: null,         // IpRotationTracker(v1.14.0)
  lastRotation: null,      // 最近一次换 IP 结果(审计/告警)
  cleanupRunning: false,
  minerScanRunning: false,
  reserveEnsuring: false,
  inited: false,
};

function opsAvailable() { return !!(V9OPS && typeof V9OPS.ProxyPool === 'function'); }

function loadGasStats() {
  try {
    const f = path.join(ROOT, CFG.GAS_STATS_FILE || 'gas-stats.json');
    if (fs.existsSync(f)) OPS.gas.load(JSON.parse(fs.readFileSync(f, 'utf8')));
  } catch (e) { /* 统计文件损坏不影响主流程 */ }
}
function saveGasStats() {
  try {
    const f = path.join(ROOT, CFG.GAS_STATS_FILE || 'gas-stats.json');
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(OPS.gas.toJSON()));
    fs.renameSync(tmp, f);
  } catch (e) { /* ignore */ }
}

function opsInit() {
  if (!opsAvailable() || OPS.inited) return;
  OPS.inited = true;
  OPS.silent = new V9OPS.SilentFailureTracker({ threshold: CFG.SILENT_FAIL_THRESHOLD, cooldownMs: CFG.SILENT_FAIL_COOLDOWN_MS });
  OPS.gas = new V9OPS.GasLedger();
  if (typeof V9OPS.IpRotationTracker === 'function') {
    OPS.ipTracker = new V9OPS.IpRotationTracker({ minIntervalMs: CFG.IP_ROTATE_MIN_INTERVAL_MS, maxAttempts: CFG.IP_ROTATE_MAX_ATTEMPTS });
  }
  loadGasStats();
  if (Array.isArray(CFG.PROXY_POOL) && CFG.PROXY_POOL.length) {
    OPS.pool = new V9OPS.ProxyPool({
      capacity: CFG.PROXY_CAPACITY_C, windowMs: CFG.PROXY_WINDOW_MS,
      cooldownMs: CFG.PROXY_COOLDOWN_MS, banCooldownMs: CFG.PROXY_BAN_COOLDOWN_MS,
    });
    for (const e of CFG.PROXY_POOL) {
      const before = OPS.pool.invalid.length;
      OPS.pool.add(e);
      if (OPS.pool.invalid.length > before) {
        const inv = OPS.pool.invalid[OPS.pool.invalid.length - 1];
        warn('SYS', `[代理池] 忽略无效代理 ${inv.label}: ${inv.error}`);
      }
    }
    if (OPS.pool.size) {
      const nodes = (nodePool.enabled ? nodePool.nodes : []).map(n => ({ url: n.url, latencyMs: n.latency || Infinity, region: CFG.RPC_REGION_MAP[n.url] || null }));
      if (!nodes.length) for (const u of CFG.HTTP_POOL) nodes.push({ url: u, latencyMs: Infinity, region: CFG.RPC_REGION_MAP[u] || null });
      OPS.affinity = new V9OPS.AffinityScheduler({ pool: OPS.pool, rpcNodes: nodes, regionRpcMap: CFG.RPC_REGION_MAP });
      const snap = OPS.pool.snapshot();
      const resi = snap.proxies.filter(p => p.type === 'residential').length, dc = snap.proxies.filter(p => p.type === 'datacenter').length;
      info('SYS', `[代理池] 已加载 ${snap.total} 个代理(住宅=${resi} 机房=${dc} 未知=${snap.total - resi - dc}); 每代理安全容量 C=${CFG.PROXY_CAPACITY_C}/${Math.round(CFG.PROXY_WINDOW_MS / 1000)}s; 冷却=${Math.round(CFG.PROXY_COOLDOWN_MS / 1000)}s; 封禁冷却=${Math.round(CFG.PROXY_BAN_COOLDOWN_MS / 1000)}s; 严格模式=${CFG.PROXY_STRICT ? '开' : '关'}; 封禁归因=${CFG.PROXY_ATTRIBUTION ? '开' : '关'}; 容量策略=${CFG.CAPACITY_POLICY}`);
    } else {
      warn('SYS', '[代理池] PROXY_POOL 中没有有效代理，按直连模式运行');
    }
    OPS.attributor = new V9OPS.BanAttributor({
      windowMs: CFG.PROXY_ATTRIBUTION_WINDOW_MS, minWalletsForIpBan: CFG.PROXY_BAN_MIN_WALLETS,
      minProxiesForWalletBan: CFG.PROXY_WALLET_BAN_PROXIES,
    });
    info('SYS', `[代理调度] 速度优化: 体检延迟写入代理池 + 亲和调度按最低延迟优先(同延迟再均衡钱包数) + 同区最快 RPC 节点(rpcFor) + 钱包→代理粘性绑定`);
  }
}

function proxyLabelOf(proxyId) {
  const p = OPS.pool && OPS.pool.get(proxyId);
  return p ? p.label : String(proxyId || '-');
}

// ================= v1.14.0 (1.txt): 每日限制标记 / 储备钱包 / 安全删除 / 转入转出互斥 / 换 IP / 矿机扫描与撤仓 =================
const V14_CST_MS = 8 * 3600 * 1000;
function nextCstMidnightMs(ms = Date.now()) {
  const n = Number(ms) || Date.now();
  const dayStart = Math.floor((n + V14_CST_MS) / 86400000) * 86400000 - V14_CST_MS;
  return dayStart + 86400000;
}
function isReserveWalletRecord(w) {
  if (V9OPS && typeof V9OPS.isReserveRecord === 'function') return V9OPS.isReserveRecord(w);
  const st = String((w && w.STATUS) || '').toLowerCase();
  if (!(w && (w.ROLE === 'game' || w.MANAGED === true || w.ORIGIN === 'auto-created' || w.ORIGIN === 'reserve'))) return false;
  return w.RESERVE === true || st === 'reserve' || (w.ENABLED === false && w.ORIGIN === 'reserve');
}
function parseDailyLimitedScopes(rec) {
  const out = new Set();
  for (const s of String((rec && rec.DAILY_LIMITED_SCOPE) || '').split(',')) {
    const v = s.trim().toLowerCase();
    if (v === 'v9' || v === 'fstar' || v === 'all') out.add(v);
  }
  return out;
}
/** 钱包当前是否处于"官方每日限制"标记中(只标记当天, 次日 UTC+8 00:00 自动取消)。 */
function isWalletDailyLimited(inst, scope = 'v9') {
  if (!inst || !inst.dailyLimited) return false;
  const dl = inst.dailyLimited;
  if (dl.until && Date.now() >= dl.until) return false;
  if (!dl.scopes || typeof dl.scopes.has !== 'function') return true;
  return dl.scopes.has('all') || dl.scopes.has(scope);
}
/**
 * 达到官方每日限制 → 把钱包标记为不可用(daily_limited)，只标记一天：
 * 记录 DAILY_LIMITED_DAY(UTC+8)/DAILY_LIMITED_UNTIL(次日 00:00 UTC+8)/原因/时间；
 * 不删除记录/私钥，次日由 clearExpiredDailyLimits 自动取消。
 */
function markWalletDailyLimited(inst, { scope = 'v9', reason = '', nowMs = Date.now() } = {}) {
  if (!CFG.WALLET_DAILY_LIMIT_MARK) return false;
  if (!inst || !inst.conf) return false;
  const now = Number(nowMs) || Date.now();
  const curStatus = String(inst.conf.STATUS || 'active').toLowerCase();
  if (curStatus === 'quarantined' || curStatus === 'reserve' || curStatus === 'deleted' || inst.quarantined || inst.retired) return false;
  if (isReserveWalletRecord(inst.conf)) return false;
  const keepScopes = inst.dailyLimited && inst.dailyLimited.until > now ? Array.from(inst.dailyLimited.scopes || []) : [];
  if (keepScopes.length && (keepScopes.includes('all') || keepScopes.includes(String(scope).toLowerCase()))) return false; // 已标记，不重复刷日志/写盘
  const ttlMs = Math.max(0, Number(CFG.WALLET_DAILY_LIMIT_TTL_MS) || 0);
  const prevStatus = (inst.conf.DAILY_LIMITED_PREV_STATUS && String(inst.conf.STATUS || '').toLowerCase() === 'daily_limited') ? inst.conf.DAILY_LIMITED_PREV_STATUS : (curStatus === 'daily_limited' ? 'active' : (inst.conf.STATUS || 'active'));
  const untilMs = ttlMs > 0 ? now + ttlMs : nextCstMidnightMs(now);
  const newScopes = new Set(keepScopes);
  const sc = String(scope || 'all').toLowerCase();
  if (sc === 'all') { newScopes.clear(); newScopes.add('all'); } else if (!newScopes.has('all')) newScopes.add(sc);
  const day = cstDayKey(now);
  const patch = {
    STATUS: 'daily_limited', DAILY_LIMITED: true,
    DAILY_LIMITED_SCOPE: Array.from(newScopes).join(','),
    DAILY_LIMITED_DAY: day,
    DAILY_LIMITED_UNTIL: new Date(untilMs).toISOString(),
    DAILY_LIMITED_REASON: String(reason || 'official-daily-limit').slice(0, 200),
    DAILY_LIMITED_AT: new Date(now).toISOString(),
    DAILY_LIMITED_PREV_STATUS: prevStatus || 'active',
  };
  Object.assign(inst.conf, patch);
  inst.dailyLimited = { scopes: newScopes, until: untilMs, day, reason: patch.DAILY_LIMITED_REASON };
  markWalletRecord(inst.address, patch);
  info(inst.address, `[每日限制] 达到官方每日限制(${patch.DAILY_LIMITED_SCOPE}) → 钱包标记为不可用 STATUS=daily_limited，仅标记一天(至 ${patch.DAILY_LIMITED_UNTIL} UTC+8 次日自动取消): ${patch.DAILY_LIMITED_REASON}`);
  return true;
}
/** 次日(UTC+8 00:00 后)自动取消到期的每日限制标记，恢复钱包可用。 */
function clearExpiredDailyLimits({ trigger = 'schedule', nowMs = Date.now() } = {}) {
  let r;
  try { r = readWalletsPlain(); } catch (e) { return { cleared: 0 }; }
  if (!r.exists) return { cleared: 0 };
  const all = r.plain.wallets || [];
  let cleared = 0;
  for (const rec of all) {
    if (!rec) continue;
    const st = String(rec.STATUS || '').toLowerCase();
    const marked = rec.DAILY_LIMITED === true || st === 'daily_limited' || !!rec.DAILY_LIMITED_UNTIL || !!rec.DAILY_LIMITED_DAY;
    if (!marked) continue;
    const untilMs = Date.parse(String(rec.DAILY_LIMITED_UNTIL || ''));
    let expired;
    if (Number.isFinite(untilMs)) expired = nowMs >= untilMs;
    else if (rec.DAILY_LIMITED_DAY) expired = String(rec.DAILY_LIMITED_DAY) !== cstDayKey(nowMs);
    else expired = false;
    if (!expired) continue;
    const prev = String(rec.DAILY_LIMITED_PREV_STATUS || '').toLowerCase();
    let restored = (prev && !['daily_limited', 'quarantined', 'reserve', 'deleted', 'retired'].includes(prev)) ? rec.DAILY_LIMITED_PREV_STATUS : 'active';
    if (st === 'swept' || st === 'empty') restored = rec.STATUS;
    if (st === 'quarantined') restored = 'quarantined';
    const oldAt = rec.DAILY_LIMITED_AT || null;
    const oldReason = rec.DAILY_LIMITED_REASON || null;
    rec.STATUS = restored;
    delete rec.DAILY_LIMITED; delete rec.DAILY_LIMITED_SCOPE; delete rec.DAILY_LIMITED_DAY;
    delete rec.DAILY_LIMITED_UNTIL; delete rec.DAILY_LIMITED_REASON; delete rec.DAILY_LIMITED_AT; delete rec.DAILY_LIMITED_PREV_STATUS;
    rec.DAILY_LIMIT_LAST_MARK_AT = oldAt;
    rec.DAILY_LIMIT_LAST_REASON = oldReason;
    rec.DAILY_LIMIT_CLEARED_AT = new Date(nowMs).toISOString();
    cleared++;
    const inst = instances.find(i => i && i.address && i.address.toLowerCase() === String(rec.ADDRESS || '').toLowerCase());
    if (inst) { inst.dailyLimited = null; if (inst.conf) { Object.assign(inst.conf, rec); } }
    const addrOut = /^0x[a-fA-F0-9]{40}$/.test(String(rec.ADDRESS || '')) ? rec.ADDRESS : String(rec.ADDRESS || '');
    info(addrOut, `[每日限制] 每日限制标记已到期(次日 UTC+8) → 自动取消，钱包恢复可用(STATUS=${restored}; 原因=${oldReason || '-'})`);
  }
  if (cleared) { try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warnOnce('SYS', '[每日限制] 写回 wallets.json 失败: ' + formatError(e).slice(0, 100), 60000); } }
  if (cleared) ok('SYS', `[每日限制] 触发=${trigger}: 已自动取消 ${cleared} 个到期钱包的每日限制标记(只标记一天，次日恢复)`);
  return { cleared };
}

// ---- v1.14.0 #4: 转入/转出互斥锁 + 记录时间 ----
function transferLockHeld(address) {
  const k = String(address || '').toLowerCase();
  const e = OPS.transferBusy.get(k);
  if (!e) return null;
  if (Date.now() - e.at > Math.max(5000, Number(CFG.TRANSFER_BUSY_TIMEOUT_MS) || 120000)) { OPS.transferBusy.delete(k); return null; }
  return e;
}
async function withTransferLock(address, kind, fn) {
  const k = String(address || '').toLowerCase();
  const cur = transferLockHeld(k);
  if (cur) return { busy: true, heldBy: cur.kind };
  const entry = { kind, at: Date.now() };
  OPS.transferBusy.set(k, entry);
  try { return await fn(); }
  finally { if (OPS.transferBusy.get(k) === entry) OPS.transferBusy.delete(k); }
}
/** 空闲窗口: 没有正在抢单/在途交易/后台确认，且不在抢位窗口内 → 适合补做隔日转出(不与转入冲突)。 */
function isIdleForTransfer() {
  if (instances.some(i => i && (i.busy || (i.inflight || 0) > 0 || (i.unconfirmed || 0) > 0))) return false;
  const rooms = sharedCache && sharedCache.rooms;
  if (rooms) {
    const need = Math.max(1, Number(CFG.SNIPE_MIN_COUNT) - Number(CFG.UPDATE_IDLE_MARGIN));
    for (const k of Object.keys(rooms)) {
      const st = rooms[k];
      if (st && st.enabled && st.state === 0 && st.count >= need) return false;
    }
  }
  return true;
}
/** 找出"第一天没有转出 / 上次转出失败"的游戏钱包 → 第二天空闲时补转出。 */
function findOverdueSweepRecord(w, nowMs = Date.now()) {
  if (!w || !isGameWalletRecord(w) || isReserveWalletRecord(w) || w.PROTECTED === true) return false;
  if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main') return false;
  const st = String(w.STATUS || '').toLowerCase();
  if (st === 'quarantined' || st === 'reserve') return false;
  const today = cstDayKey(nowMs);
  if (w.PENDING_SWEEP === true || st === 'pending_sweep') {
    const failAt = Date.parse(w.SWEEP_FAILED_AT || w.PENDING_SWEEP_SINCE || '') || 0;
    if (failAt && cstDayKey(failAt) >= today && (nowMs - failAt) < Math.max(1000, Number(CFG.SWEEP_RETRY_MS) || 60000)) return false;
    return true;
  }
  if (st === 'swept' || st === 'empty') return false;
  const fundedAt = Date.parse(w.LAST_FUNDED_AT || w.REACTIVATED_AT || w.CREATED_AT || '') || 0;
  if (!fundedAt) return false;
  const fundedDay = cstDayKey(fundedAt);
  if (!fundedDay || fundedDay >= today) return false;
  const sweptAt = Date.parse(w.SWEPT_AT || '') || 0;
  if (sweptAt && sweptAt >= fundedAt) return false;
  return true;
}
function findOverdueSweepWallets(all, nowMs = Date.now()) {
  const out = [];
  for (const w of all || []) if (findOverdueSweepRecord(w, nowMs)) out.push(ethers.getAddress(String(w.ADDRESS).toLowerCase()));
  return out;
}
async function retryOverdueSweeps({ trigger = 'idle' } = {}) {
  if (!CFG.SWEEP_ENABLED || !CFG.SWEEP_IDLE_RETRY || DRY_RUN) return { swept: 0, skipped: 'disabled' };
  if (OPS.overdueSweepRunning) return { swept: 0, skipped: 'running' };
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { return { swept: 0, error: 'wallets-unreadable' }; }
  const addrs = findOverdueSweepWallets(plain.wallets || [], Date.now());
  if (!addrs.length) return { swept: 0 };
  if (!isIdleForTransfer()) return { swept: 0, pending: addrs.length, skipped: 'busy' };
  OPS.overdueSweepRunning = true;
  try {
    info('SYS', `[归集] 触发=${trigger}: 发现未按时转出的游戏钱包 ${addrs.length} 个(第一天未转出/上次失败待重试) → 当前空闲，立即补做转出(先转出、后注资，转入/转出互斥不冲突): ${addrs.slice(0, 6).join(', ')}${addrs.length > 6 ? ' …' : ''}`);
    const out = await sweepAllWallets({ trigger: 'overdue-idle', only: addrs });
    return { swept: (out.results || []).filter(r => r.ok).length, pending: addrs.length, ok: !!out.ok };
  } finally { OPS.overdueSweepRunning = false; }
}

// ---- v1.14.0 #5: IP 被封 → 立即换 IP (同代理换 / 切换代理 / VPN) ----
const V14_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
async function httpFetchText(url, { method = 'GET', timeoutMs = 8000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { } }, Math.max(200, Number(timeoutMs) || 8000));
  try {
    const res = await fetch(url, { method, signal: ctrl.signal, headers: Object.assign({ 'user-agent': V14_UA, accept: '*/*' }, headers) });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  } finally { clearTimeout(timer); }
}
async function probeExitIpViaProxy(proxy) {
  if (!proxy || !V9OPS || typeof V9OPS.requestViaProxy !== 'function' || typeof V9OPS.parseExitIpResponse !== 'function') return { ok: false, error: 'ops-missing' };
  try {
    const r = await V9OPS.requestViaProxy({
      proxyUrl: proxy.url, url: CFG.IP_ROTATE_CHECK_URL, method: 'GET',
      timeoutMs: CFG.IP_ROTATE_TIMEOUT_MS, headers: { 'user-agent': V14_UA, accept: 'application/json,text/plain,*/*' }
    });
    if (!r || (r.status && r.status >= 400)) return { ok: false, error: 'http-' + (r && r.status) };
    const ip = V9OPS.parseExitIpResponse(r.text);
    return ip ? { ok: true, ip } : { ok: false, error: 'exit-ip-unparsed' };
  } catch (e) { return { ok: false, error: formatError(e).slice(0, 120) }; }
}
async function probeDirectExitIp() {
  if (!V9OPS || typeof V9OPS.parseExitIpResponse !== 'function') return { ok: false, error: 'ops-missing' };
  try {
    const r = await httpFetchText(CFG.IP_ROTATE_CHECK_URL, { timeoutMs: CFG.IP_ROTATE_TIMEOUT_MS, headers: { accept: 'application/json,text/plain,*/*' } });
    if (!r.ok) return { ok: false, error: 'http-' + r.status };
    const ip = V9OPS.parseExitIpResponse(r.text);
    return ip ? { ok: true, ip } : { ok: false, error: 'exit-ip-unparsed' };
  } catch (e) { return { ok: false, error: formatError(e).slice(0, 120) }; }
}
/** 同代理换 IP: 调供应商 rotateUrl(不打印该 URL，防泄漏 token) → 等生效 → 经该代理探测出口 IP 变化 → 解除封禁恢复使用。 */
async function rotateProxyExitIp(p, { reason = 'ip-ban' } = {}) {
  if (!p || !p.rotateUrl) return { ok: false, error: 'no-rotate-url' };
  const key = 'proxy:' + p.id;
  const tracker = OPS.ipTracker;
  let prev = p.exitIp || null;
  if (!prev) { const pr = await probeExitIpViaProxy(p); if (pr.ok) { prev = pr.ip; OPS.pool.setExitIp(p.id, prev); } }
  if (tracker) tracker.begin(key, { action: 'same-proxy', reason, prevIp: prev });
  let rot;
  try { rot = await httpFetchText(p.rotateUrl, { method: 'GET', timeoutMs: CFG.IP_ROTATE_TIMEOUT_MS }); }
  catch (e) { rot = { ok: false, error: formatError(e).slice(0, 120) }; }
  if (!rot.ok) {
    if (tracker) tracker.finish(key, { ok: false, detail: rot.error || 'rotate-request-failed' });
    return { ok: false, error: rot.error || 'rotate-request-failed' };
  }
  await sleep(Math.max(0, Number(p.rotateDelayMs !== null && p.rotateDelayMs !== undefined ? p.rotateDelayMs : CFG.IP_ROTATE_DELAY_MS) || 0));
  let next = null, lastErr = 'exit-ip-unknown';
  for (let i = 0; i < 3; i++) {
    const pr = await probeExitIpViaProxy(p);
    if (pr.ok) { next = pr.ip; break; }
    lastErr = pr.error || 'probe-failed';
    await sleep(600 + i * 600);
  }
  if (!next) {
    if (CFG.IP_ROTATE_VERIFY === false) {
      OPS.pool.markRotated(p.id, { exitIp: null });
      if (tracker) tracker.finish(key, { ok: true, detail: 'rotated-unverified' });
      ok('SYS', `[换IP] 同代理换 IP: 代理 ${p.label} 已调用换 IP 接口并解除封禁(未校验出口 IP；原因=${reason})`);
      return { ok: true, exitIp: null, prevIp: prev, verified: false };
    }
    if (tracker) tracker.finish(key, { ok: false, detail: lastErr });
    return { ok: false, error: lastErr };
  }
  if (CFG.IP_ROTATE_VERIFY !== false && prev && next === prev) {
    if (tracker) tracker.finish(key, { ok: false, detail: 'exit-ip-unchanged' });
    return { ok: false, error: 'exit-ip-unchanged', exitIp: next, prevIp: prev };
  }
  OPS.pool.markRotated(p.id, { exitIp: next });
  if (tracker) tracker.finish(key, { ok: true, newIp: next });
  OPS.lastRotation = { at: Date.now(), action: 'same-proxy', proxyId: p.id, label: p.label, prevIp: prev, exitIp: next, reason };
  ok('SYS', `[换IP] 同代理换 IP 成功: 代理 ${p.label} 出口 IP ${prev || '?'} → ${next}；已解除封禁并立即恢复使用 (原因=${reason})`);
  return { ok: true, exitIp: next, prevIp: prev, verified: true };
}
function runVpnRotateCommand() {
  const cmd = String(CFG.VPN_ROTATE_COMMAND || '').trim();
  if (!cmd) return Promise.resolve({ ok: false, error: 'no-vpn-command' });
  return new Promise(resolve => {
    try {
      exec(cmd, { timeout: Math.max(1000, Number(CFG.VPN_ROTATE_TIMEOUT_MS) || 30000), windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) resolve({ ok: false, error: String(err.message || err).slice(0, 160) });
        else resolve({ ok: true, output: String(stdout || '').slice(0, 160), stderr: String(stderr || '').slice(0, 160) });
      });
    } catch (e) { resolve({ ok: false, error: formatError(e).slice(0, 160) }); }
  });
}
/** VPN/本机换 IP: 执行 VPN_ROTATE_COMMAND 重拨 → 校验本机出口 IP 变化 → 恢复使用。 */
async function rotateLocalVpnIp({ reason = 'ip-ban' } = {}) {
  if (!String(CFG.VPN_ROTATE_COMMAND || '').trim()) return { ok: false, error: 'no-vpn-command' };
  const key = 'vpn:local';
  const tracker = OPS.ipTracker;
  let prev = null;
  const p0 = await probeDirectExitIp();
  if (p0.ok) prev = p0.ip;
  if (tracker) tracker.begin(key, { action: 'vpn', reason, prevIp: prev });
  warn('SYS', `[换IP] 执行 VPN/本机重拨换 IP 命令 (原因=${reason}; 命令仅本地执行，不落日志)...`);
  const r = await runVpnRotateCommand();
  if (!r.ok) {
    if (tracker) tracker.finish(key, { ok: false, detail: r.error || 'vpn-command-failed' });
    return { ok: false, error: r.error || 'vpn-command-failed' };
  }
  await sleep(Math.max(0, Number(CFG.IP_ROTATE_DELAY_MS) || 0));
  let next = null, lastErr = 'exit-ip-unknown';
  for (let i = 0; i < 3; i++) {
    const pr = await probeDirectExitIp();
    if (pr.ok) { next = pr.ip; break; }
    lastErr = pr.error || 'probe-failed';
    await sleep(700 + i * 600);
  }
  if (!next) {
    if (CFG.IP_ROTATE_VERIFY === false) {
      if (tracker) tracker.finish(key, { ok: true, detail: 'rotated-unverified' });
      info('SYS', `[换IP] VPN 换 IP 命令已执行(未校验出口 IP；原因=${reason})`);
      return { ok: true, exitIp: null, prevIp: prev, verified: false };
    }
    if (tracker) tracker.finish(key, { ok: false, detail: lastErr });
    return { ok: false, error: lastErr };
  }
  if (CFG.IP_ROTATE_VERIFY !== false && prev && next === prev) {
    if (tracker) tracker.finish(key, { ok: false, detail: 'exit-ip-unchanged' });
    return { ok: false, error: 'exit-ip-unchanged', exitIp: next, prevIp: prev };
  }
  if (tracker) tracker.finish(key, { ok: true, newIp: next });
  OPS.lastRotation = { at: Date.now(), action: 'vpn', prevIp: prev, exitIp: next, reason };
  ok('SYS', `[换IP] VPN 换 IP 成功: 本机出口 IP ${prev || '?'} → ${next}；立即恢复使用 (原因=${reason})`);
  return { ok: true, exitIp: next, prevIp: prev, verified: true };
}
/**
 * IP 被封处理入口: 立即按 IP_ROTATE_MODE 换 IP (auto: 同代理换 IP → 切换代理 → VPN 重拨 → 放弃并保持停用)。
 * 代理在调用前已 markBanned(绝不再用被封 IP)；同代理/VPN 成功后立即 unban 恢复使用。
 */
async function handleIpBan(proxyId, { reason = 'ip-ban' } = {}) {
  if (!CFG.IP_ROTATE_ENABLED || !OPS.pool || !V9OPS || typeof V9OPS.planIpRotation !== 'function') return { ok: false, skipped: 'disabled' };
  const p = OPS.pool.get(proxyId);
  if (!p) return { ok: false, skipped: 'no-proxy' };
  if (OPS.ipRotating.has(proxyId)) return { ok: false, skipped: 'in-progress' };
  OPS.ipRotating.add(proxyId);
  try {
    info('SYS', `[换IP] 检测到 IP 被封(代理 ${p.label}; 原因=${reason}) → 立即按策略换 IP(模式=${CFG.IP_ROTATE_MODE})`);
    const maxAttempts = Math.max(1, Number(CFG.IP_ROTATE_MAX_ATTEMPTS) || 2);
    const hasVpn = !!String(CFG.VPN_ROTATE_COMMAND || '').trim();
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const others = OPS.pool.usableIds().filter(id => id !== proxyId);
      const plan = V9OPS.planIpRotation({
        proxy: p, mode: CFG.IP_ROTATE_MODE, hasVpnCommand: hasVpn, hasOtherProxy: others.length > 0,
        attempt, maxAttempts, now: Date.now(),
        lastSameRotateAt: OPS.ipTracker ? OPS.ipTracker.lastSameRotateAt('proxy:' + p.id) : 0,
        minIntervalMs: CFG.IP_ROTATE_MIN_INTERVAL_MS,
      });
      if (!plan || plan.action === 'give-up') { lastErr = plan ? plan.reason : 'no-plan'; break; }
      if (plan.action === 'same-proxy') {
        const r = await rotateProxyExitIp(p, { reason });
        if (r.ok) return { ok: true, action: 'same-proxy', exitIp: r.exitIp, prevIp: r.prevIp };
        lastErr = r.error || 'same-proxy-failed';
        warn('SYS', `[换IP] 同代理换 IP 未成功(${lastErr}) → 按策略尝试切换代理/VPN (第 ${attempt}/${maxAttempts} 次)`);
        continue;
      }
      if (plan.action === 'switch-proxy') {
        info('SYS', `[换IP] 切换代理: 代理 ${p.label} 保持停用(不再使用被封 IP)；受影响钱包切换到其它可用代理(${others.length} 个可用) → ${others.slice(0, 3).map(id => proxyLabelOf(id)).join(', ')}`);
        OPS.lastRotation = { at: Date.now(), action: 'switch-proxy', proxyId: p.id, label: p.label, reason };
        return { ok: true, action: 'switch-proxy' };
      }
      if (plan.action === 'vpn') {
        const r = await rotateLocalVpnIp({ reason });
        if (r.ok) { OPS.pool.unban(proxyId); return { ok: true, action: 'vpn', exitIp: r.exitIp }; }
        lastErr = r.error || 'vpn-failed';
        warn('SYS', `[换IP] VPN 换 IP 未成功(${lastErr}) → 继续尝试 (第 ${attempt}/${maxAttempts} 次)`);
        continue;
      }
    }
    warn('SYS', `[换IP] 未能换 IP(${lastErr || 'no-alternative'}): 代理 ${p.label} 保持停用，受影响钱包排队等待其它可用代理/冷却自动解封`);
    return { ok: false, error: lastErr };
  } catch (e) {
    warn('SYS', `[换IP] 换 IP 异常: ${formatError(e).slice(0, 160)}`);
    return { ok: false, error: String(e && e.message || e) };
  } finally { OPS.ipRotating.delete(proxyId); }
}
/** 直连(未配置代理池)时检测到 IP 被封: 只能通过本机 VPN/重拨命令换 IP。 */
async function handleDirectIpBan({ reason = 'nginx403' } = {}) {
  if (!CFG.IP_ROTATE_ENABLED) return { ok: false, skipped: 'disabled' };
  if (!String(CFG.VPN_ROTATE_COMMAND || '').trim()) {
    warnOnce('SYS', `[换IP] 直连 IP 疑似被封(原因=${reason})，但未配置代理池换 IP 接口或 VPN_ROTATE_COMMAND → 无法换 IP；请配置代理(可带 rotateUrl 同代理换 IP)或 VPN 重拨命令`, 120000);
    return { ok: false, error: 'no-alternative' };
  }
  info('SYS', `[换IP] 直连 IP 被封(原因=${reason}) → 立即执行 VPN/本机换 IP`);
  return await rotateLocalVpnIp({ reason });
}

// ---- v1.14.0 #3: 储备 1000 个钱包账号(ENABLED=false / STATUS=reserve，暂不调用、不注资；按需启用并保持储备稳定) ----
let reserveLastLogAt = 0;
async function ensureReserveWallets(reason = 'startup', { quiet = false } = {}) {
  const target = Math.max(0, Math.floor(Number(CFG.WALLET_RESERVE_COUNT) || 0));
  if (DRY_RUN || target <= 0) return { target, created: 0, existing: 0 };
  if (OPS.reserveEnsuring) return { busy: true, target };
  OPS.reserveEnsuring = true;
  try {
    const r = readWalletsPlain();
    const all = r.plain.wallets || [];
    const existing = all.filter(isReserveWalletRecord).length;
    if (existing >= target) {
      if (reason === 'startup' || (!quiet && Date.now() - reserveLastLogAt > 300000)) {
        reserveLastLogAt = Date.now();
        info('SYS', `[储备钱包] 储备稳定: 现有 ${existing}/${target} 个储备账号(ENABLED=false, STATUS=reserve；暂不调用、不注资；仅在在岗钱包被封/删除时按需启用并补充储备)`);
      }
      return { target, existing, created: 0 };
    }
    let funderAddr = '', ref = ZERO_ADDR;
    try { const f = await pickFunderInstance(); if (f) { funderAddr = f.address; ref = f.referrer || ZERO_ADDR; } } catch (e) { }
    const need = target - existing;
    const have = new Set(all.map(x => String(x.ADDRESS || '').toLowerCase()));
    const created = [];
    for (let i = 0; i < need; i++) {
      const wl = ethers.Wallet.createRandom();
      if (have.has(wl.address.toLowerCase())) { i--; continue; }
      have.add(wl.address.toLowerCase());
      created.push({
        PRIVATE_KEY: wl.privateKey.replace(/^0x/i, ''), ADDRESS: wl.address, REFERRER: ref,
        ROLE: 'game', ORIGIN: 'reserve', MANAGED: true, ENABLED: false, STATUS: 'reserve', RESERVE: true,
        FUNDED_BY: funderAddr || '', SOURCE: funderAddr || '',
        CREATED_AT: new Date().toISOString(), REASON: 'reserve-' + String(reason).slice(0, 40),
      });
    }
    for (const rec of created) all.push(rec);
    writeWalletsPlain({ wallets: all }, { quiet: true });
    reserveLastLogAt = Date.now();
    info('SYS', `[储备钱包] 目标储备 ${target} 个；现有 ${existing} 个 → 新生成并登记 ${need} 个储备账号(ENABLED=false, STATUS=reserve，暂不调用、不注资；仅在在岗钱包被封/删除时按需启用并补充储备)；资金账户=${funderAddr || '(未找到, 启用时再确定)'}`);
    return { target, existing, created: created.length };
  } catch (e) {
    warnOnce('SYS', '[储备钱包] 维持储备失败: ' + formatError(e).slice(0, 160), 60000);
    return { target, created: 0, error: String(e && e.message || e) };
  } finally { OPS.reserveEnsuring = false; }
}
/** 统一下发游戏钱包最小运营资金(BNB gas + USDT 门票 [+ FTS])，日志与旧版完全一致。 */
async function sendInitialFunds(funderInst, addr, { reason = 'auto' } = {}) {
  if (!CFG.WALLET_AUTO_FUND) return { ok: true, skipped: 'auto-fund-off' };
  let okAll = true;
  try {
    const bnb = ethers.parseEther(String(CFG.WALLET_FUND_BNB));
    if (bnb > 0n) {
      const r1 = await sendTxResult(funderInst, { label: `[新钱包] 下发 gas ${CFG.WALLET_FUND_BNB} BNB → ${addr.slice(0, 10)}…`, native: true, to: addr, value: bnb });
      if (r1.ok) ok('SYS', `[新钱包] 已下发最小运营 BNB gas: ${CFG.WALLET_FUND_BNB} BNB`); else { okAll = false; warn('SYS', `[新钱包] 下发 gas 失败: ${r1.failure || 'unknown'}`); }
    }
    const usdt = ethers.parseUnits(String(CFG.WALLET_FUND_USDT), 18);
    if (usdt > 0n) {
      const r2 = await sendTxResult(funderInst, { label: `[新钱包] 下发门票额度 ${CFG.WALLET_FUND_USDT} USDT → ${addr.slice(0, 10)}…`, contract: funderInst.usdt, method: 'transfer', args: [addr, usdt] });
      if (r2.ok) ok('SYS', `[新钱包] 已下发必要门票资金: ${CFG.WALLET_FUND_USDT} USDT`); else { okAll = false; warn('SYS', `[新钱包] 下发 USDT 失败: ${r2.failure || 'unknown'}`); }
    }
    const ftsFund = Number(CFG.WALLET_FUND_FTS) > 0 ? ethers.parseUnits(String(CFG.WALLET_FUND_FTS), 18) : 0n;
    if (ftsFund > 0n) {
      const r3 = await sendTxResult(funderInst, { label: `[新钱包] 下发 FTS 门票额度 ${CFG.WALLET_FUND_FTS} FTS → ${addr.slice(0, 10)}…`, contract: funderInst.ftsToken, method: 'transfer', args: [addr, ftsFund] });
      if (r3.ok) ok('SYS', `[新钱包] 已下发 FTS 门票资金: ${CFG.WALLET_FUND_FTS} FTS`); else { okAll = false; warn('SYS', `[新钱包] 下发 FTS 失败: ${r3.failure || 'unknown'}`); }
    }
  } catch (e) { okAll = false; warn('SYS', '[新钱包] 下发运营资金异常: ' + formatError(e)); }
  return { ok: okAll, reason };
}
/** 启用一个储备账号替代被封/删除的在岗钱包(实际调用数量保持不变)，启用后立即补充储备保持稳定。 */
async function promoteReserveWallet({ reason = 'replace', replaced = null } = {}) {
  if (DRY_RUN) return null;
  let r;
  try { r = readWalletsPlain(); } catch (e) { warn('SYS', '[储备钱包] 读取 wallets.json 失败: ' + formatError(e)); return null; }
  const all = r.plain.wallets || [];
  const rec = all.find(w => w && isReserveWalletRecord(w) && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || '')));
  if (!rec) {
    warn('SYS', `[储备钱包] 需要启用储备账号(${reason})，但储备为空 → 尝试直接新建游戏钱包`);
    return null;
  }
  let funder = null;
  try {
    const rep = replaced ? instances.find(i => i && i.address.toLowerCase() === String(replaced).toLowerCase()) : null;
    if (rep) funder = await resolveFunderFor(rep);
    if (!funder) funder = await pickFunderInstance();
  } catch (e) { funder = null; }
  if (!funder) { warn('SYS', `[储备钱包] 没有可用资金账户(列表账号)给储备账号 ${rec.ADDRESS} 注资，暂不启用(保持储备 ENABLED=false)`); return null; }
  const nowIso = new Date().toISOString();
  Object.assign(rec, {
    ENABLED: true, STATUS: 'active', RESERVE: false, ORIGIN: 'reserve-promoted',
    PROMOTED_AT: nowIso, PROMOTED_REASON: String(reason).slice(0, 80),
    FUNDED_BY: funder.address, SOURCE: funder.address, LAST_FUNDED_AT: nowIso, FUND_DAY: cstDayKey(Date.now()), LAST_FUNDED_BY: funder.address,
  });
  if (replaced) rec.REPLACED = replaced;
  try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warn('SYS', '[储备钱包] 启用写盘失败: ' + formatError(e)); return null; }
  const remainingReserve = all.filter(isReserveWalletRecord).length;
  ok('SYS', `[储备钱包] 启用储备账号 ${rec.ADDRESS} (ENABLED=true, STATUS=active；原因=${reason}${replaced ? '，替代=' + replaced : ''})；储备剩余 ${remainingReserve} 个`);
  let fundRes = { ok: true };
  try {
    fundRes = await withTransferLock(rec.ADDRESS, 'fund', async () => await sendInitialFunds(funder, rec.ADDRESS, { reason: `reserve-${reason}` }));
    if (fundRes && fundRes.busy) warn('SYS', `[储备钱包] ${rec.ADDRESS} 正在其它资金操作中，暂未下发资金`);
  } catch (e) { warn('SYS', '[储备钱包] 启用后注资异常: ' + formatError(e)); }
  const pk = /^0x/i.test(rec.PRIVATE_KEY) ? rec.PRIVATE_KEY : '0x' + rec.PRIVATE_KEY;
  let wallet; try { wallet = new ethers.Wallet(pk); } catch (e) { wallet = null; }
  if (!wallet) { warn('SYS', `[储备钱包] 启用账号 ${rec.ADDRESS} 私钥无效，已跳过调度`); return null; }
  const w = Object.assign({}, rec, { pk, wallet });
  const inst = buildInstance(w);
  instances.push(inst);
  OPS.pkByAddr.set(rec.ADDRESS.toLowerCase(), pk);
  const np = OPS.affinity ? OPS.affinity.bindWallet(rec.ADDRESS) : null;
  inst.proxyId = np;
  applyProxyAffinity(inst);
  startGapFixer(inst);
  claimLoop(inst); if (CFG.FSTAR_ENABLED) fstarClaimLoop(inst); if (CFG.MINER_ENABLED) minerLoop(inst); if (CFG.MINING_CLAIM) miningClaimLoop(inst);
  ok(inst.address, `[储备钱包] 已进入调度${np ? ' → 代理 ' + proxyLabelOf(np) : ''} (实际调用钱包数量保持不变)`);
  reassessCapacity('reserve-promoted');
  if (CFG.WALLET_RESERVE_REFILL) { try { await ensureReserveWallets('replenish'); } catch (e) { } }
  return inst;
}

// ---- v1.14.0 #3/#6: 链上余额/矿机扫描 + 安全删除 + 矿机保护 ----
function v14DustWeiMap() {
  const out = {};
  const src = sweepDustWeiMap();
  for (const [k, v] of Object.entries(src)) out[k] = v;
  if (out.BNB === undefined) out.BNB = ethers.parseUnits('0.0001', 18);
  // 代币默认必须清零(0)，只有用户显式配置 SWEEP_DUST 才放宽；BNB 保留 sweep 后常见 gas 零头(<0.0001)
  for (const t of CFG.SWEEP_TOKENS || []) { const k = String(t).toUpperCase(); if (out[k] === undefined) out[k] = 0n; }
  out.USDT = out.USDT === undefined ? 0n : out.USDT;
  return out;
}
async function inspectWalletBalances(address) {
  const addr = ethers.getAddress(String(address).toLowerCase());
  const out = { ok: true, nativeWei: 0n, tokens: {}, balancesOk: true, balanceError: null, errors: [] };
  try { out.nativeWei = BigInt(await mgr.rpc(p => p.getBalance(addr))); }
  catch (e) { out.ok = false; out.balancesOk = false; out.errors.push('BNB: ' + formatError(e).slice(0, 80)); }
  const syms = ['USDT', ...(CFG.SWEEP_TOKENS || []).map(s => String(s).trim().toUpperCase())].filter((v, i, a) => v && a.indexOf(v) === i);
  const iface = new ethers.Interface(FSTAR_ERC20_ABI);
  for (const sym of syms) {
    const ta = sweepTokenAddress(sym);
    if (!ta) { out.tokens[sym] = 0n; continue; }
    try {
      const res = await mgr.rpc(p => p.send('eth_call', [{ to: ta, data: iface.encodeFunctionData('balanceOf', [addr]) }, 'latest']));
      out.tokens[sym] = BigInt(iface.decodeFunctionResult('balanceOf', res)[0]);
    } catch (e) {
      out.tokens[sym] = 0n; out.ok = false; out.balancesOk = false; out.errors.push(sym + ': ' + formatError(e).slice(0, 80));
    }
  }
  if (out.errors.length) out.balanceError = out.errors.join('; ');
  return out;
}
/**
 * v1.14.0 #6: 扫描一个钱包在 V9 母币与 FStar 子币下的全部矿机仓位:
 *   V9 PositionVault / gameLockV7 / legacyGameLockV7 / legacyMining / miningVault(v8)
 *   FStar PositionVault / FStar miningVault(可选)
 * 返回 V9OPS.summarizeMinerScan 结构(hasMiner / activePositions / protectedUntil / channels)。
 * 任意已部署合约读取失败 → ok=false(删除保护按 fail-safe 处理: 不确定就不删)。
 */
async function scanWalletMiners(address, { nowMs = Date.now() } = {}) {
  const addr = ethers.getAddress(String(address).toLowerCase());
  const errors = [], v9Positions = [], fstarPositions = [], gameLocks = [], machines = [];
  const call = async (to, iface, fn, args = []) => {
    const data = iface.encodeFunctionData(fn, args);
    const res = await mgr.rpc(p => p.send('eth_call', [{ to, data }, 'latest']));
    return iface.decodeFunctionResult(fn, res);
  };
  const hasCode = async (to) => {
    try { const c = await mgr.rpc(p => p.getCode(to)); return !!(c && c !== '0x'); } catch (e) { return null; }
  };
  // --- V9 新版仓位金库 ---
  try {
    const code = await hasCode(CFG.V9_POSITION_VAULT_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(V9_POSITION_VAULT_ABI);
      const cnt = Number((await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'activePositionCount', [addr]))[0]);
      if (cnt > 50) errors.push('V9 仓位数量过多(' + cnt + ')，为安全起见不自动清理');
      for (let i = 0; i < Math.min(cnt, 50); i++) {
        try {
          const id = String((await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'activePositionIdsOf', [addr, i]))[0]);
          const raw = await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'positions', [id]);
          v9Positions.push(V9OPS.normalizeV9Position(id, raw));
        } catch (e) { errors.push('V9 positions(' + i + '): ' + formatError(e).slice(0, 80)); }
      }
      // 已激活但处于 activePositionIdsOf 之外的仓位(如已结束释放): 保守起见也扫描 positionIdsOf 前若干项
      for (let i = 0; i < 20; i++) {
        try {
          const id = String((await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'positionIdsOf', [addr, i]))[0]);
          if (!id || id === '0') break;
          if (v9Positions.some(p => String(p.id) === id)) continue;
          const raw = await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'positions', [id]);
          v9Positions.push(V9OPS.normalizeV9Position(id, raw));
        } catch (e) { break; } // 索引越界/该仓位不存在: 停止枚举
      }
    }
  } catch (e) { errors.push('V9 PositionVault: ' + formatError(e).slice(0, 100)); }
  // --- V9 老版游戏锁仓 + 老金库 + v8 金库 ---
  for (const lockAddr of [CFG.V9_GAME_LOCK_V7_ADDR, CFG.V9_LEGACY_GAME_LOCK_V7_ADDR]) {
    try {
      const code = await hasCode(lockAddr);
      if (code === null) throw new Error('getCode 失败');
      if (!code) continue;
      const iface = new ethers.Interface(GAME_LOCK_V7_ABI);
      const raw = await call(lockAddr, iface, 'gameLockOf', [addr]);
      const g = V9OPS.normalizeLegacyLock(raw);
      if (g.active || g.lpAmount > 0n) gameLocks.push(Object.assign({ channel: 'v9-gamelock', contractAddr: lockAddr, id: 'gamelock:' + lockAddr.slice(0, 8) }, g));
    } catch (e) { errors.push('gameLock(' + String(lockAddr).slice(0, 8) + '): ' + formatError(e).slice(0, 80)); }
  }
  try {
    const code = await hasCode(CFG.LEGACY_MINING_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(MINING_LEGACY_ABI);
      try {
        const raw = await call(CFG.LEGACY_MINING_ADDR, iface, 'machineOf', [addr]);
        const m = V9OPS.normalizeLegacyMachine({ quotaUsd: raw[0], releasedUsd: raw[1], startDay: raw[2], claimedDays: raw[3], active: raw[4] }, { channel: 'v9-legacy-machine' });
        if (m.active || (m.quotaUsd > 0n && m.claimedDays < 1)) machines.push(m);
      } catch (e) { /* 老金库对无矿机地址可能直接 revert(no machine) → 视为无矿机 */ }
    }
  } catch (e) { errors.push('legacyMining: ' + formatError(e).slice(0, 100)); }
  try {
    const code = await hasCode(CFG.MINING_VAULT_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(MINING_V8_MACHINE_ABI);
      try {
        const raw = await call(CFG.MINING_VAULT_ADDR, iface, 'machineOf', [addr]);
        const list = raw[0] || []; const isActive = Boolean(raw[1]);
        for (const m of list) {
          const done = Boolean(m.done !== undefined ? m.done : m[4]);
          machines.push(Object.assign(V9OPS.normalizeLegacyMachine({ quotaUsd: m.quotaUsd !== undefined ? m.quotaUsd : m[0], releasedUsd: m.releasedUsd !== undefined ? m.releasedUsd : m[1], startDay: m.startDay !== undefined ? m.startDay : m[2], claimedDays: m.claimedDays !== undefined ? m.claimedDays : m[3], active: isActive && !done }, { channel: 'v9-v8-machine' })));
        }
        if (!list.length && isActive) machines.push({ channel: 'v9-v8-machine', active: true, quotaUsd: 1n, releasedUsd: 0n, startDay: 0, claimedDays: 0 });
      } catch (e) { /* 无机器/ABI 差异: 不阻断 */ }
    }
  } catch (e) { errors.push('miningVault: ' + formatError(e).slice(0, 100)); }
  // --- FStar 子币仓位金库 ---
  try {
    const code = await hasCode(CFG.FSTAR_POSITION_VAULT_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(FSTAR_POSITION_VAULT_ABI);
      let cnt = 0;
      try { cnt = Number((await call(CFG.FSTAR_POSITION_VAULT_ADDR, iface, 'activePositionCount', [addr]))[0]); }
      catch (e) { errors.push('FStar activePositionCount: ' + formatError(e).slice(0, 80)); }
      const seen = new Set();
      for (let i = 0; i < Math.min(Math.max(cnt, 0) + 5, 50); i++) {
        let id = null;
        try { id = String((await call(CFG.FSTAR_POSITION_VAULT_ADDR, iface, 'userPositionIds', [addr, i]))[0]); }
        catch (e) { break; } // 索引越界 → 枚举结束
        if (!id || id === '0' || seen.has(id)) continue;
        seen.add(id);
        try {
          const raw = await call(CFG.FSTAR_POSITION_VAULT_ADDR, iface, 'positions', [id]);
          fstarPositions.push(V9OPS.normalizeFstarPosition(id, raw));
        } catch (e) { errors.push('FStar positions(' + id + '): ' + formatError(e).slice(0, 80)); }
      }
    }
  } catch (e) { errors.push('FStar PositionVault: ' + formatError(e).slice(0, 100)); }
  // --- FStar 矿机金库(可选数据源) ---
  try {
    const code = await hasCode(CFG.FSTAR_MINING_VAULT_ADDR);
    if (code) {
      const iface = new ethers.Interface(FSTAR_MINING_VAULT_ABI);
      try {
        const raw = await call(CFG.FSTAR_MINING_VAULT_ADDR, iface, 'machineOf', [addr]);
        const m = V9OPS.normalizeLegacyMachine({ quotaUsd: raw[0], releasedUsd: raw[1], startDay: raw[2], claimedDays: raw[3], active: raw[4] }, { channel: 'fstar-machine' });
        if (m.active) machines.push(m);
      } catch (e) { /* 无机器/ABI 差异: 不阻断 */ }
    }
  } catch (e) { /* getCode 失败: 不阻断(V9/FStar PositionVault 为主数据源) */ }
  const scan = V9OPS.summarizeMinerScan({
    address: addr, v9Positions, fstarPositions, gameLocks, machines, errors,
    releaseDays: CFG.MINER_RELEASE_DAYS, nowMs,
  });
  return scan;
}
function minerDeletionBlockReason(rec) {
  if (!rec) return null;
  if (rec.MINER_UNTIL) {
    const t = Date.parse(String(rec.MINER_UNTIL));
    if (Number.isFinite(t) && t > Date.now()) return `矿机释放期未结束(保护至 ${rec.MINER_UNTIL})`;
  }
  if (rec.MINER_ACTIVE === true) return '记录显示该钱包仍有在产矿机(请先撤仓)';
  return null;
}
function applyMinerScanToRecord(address, scan, extra = {}) {
  try {
    const r = readWalletsPlain();
    if (!r.exists) return false;
    let hit = false;
    const nowIso = new Date().toISOString();
    for (const w of r.plain.wallets || []) {
      if (String(w.ADDRESS || '').toLowerCase() !== String(address || '').toLowerCase()) continue;
      hit = true;
      w.MINER_LAST_SCAN_AT = nowIso;
      if (scan && scan.ok !== false) {
        w.MINER_LAST_SCAN_OK = true;
        w.MINER_ACTIVE = !!scan.hasMiner;
        w.MINER_POSITIONS = scan.activePositions ? scan.activePositions.length : 0;
        w.MINER_CHANNELS = scan.channels || { v9: false, fstar: false };
        if (scan.hasMiner) {
          const prev = Date.parse(String(w.MINER_UNTIL || '')) || 0;
          const until = Math.max(prev, Number(V9OPS.minerProtectionUntil(scan)) || 0);
          w.MINER_UNTIL = until > 0 ? new Date(until).toISOString() : null;
          w.MINER_POSITION_IDS = (scan.activePositions || []).map(p => String(p.id));
          w.MINER_PROTECTED = true;
        } else {
          w.MINER_UNTIL = null; w.MINER_PROTECTED = false; delete w.MINER_POSITION_IDS;
        }
      } else {
        w.MINER_LAST_SCAN_OK = false;
        if (scan && scan.error) w.MINER_LAST_SCAN_ERROR = String(scan.error).slice(0, 200);
        // 扫描失败: 保留原有矿机保护信息(fail-safe)
      }
      if (extra && extra.statusPatch) Object.assign(w, extra.statusPatch);
      const inst = instances.find(i => i && i.address && i.address.toLowerCase() === String(w.ADDRESS || '').toLowerCase());
      if (inst && inst.conf) Object.assign(inst.conf, w);
    }
    if (hit) writeWalletsPlain(r.plain, { quiet: true });
    return hit;
  } catch (e) { warnOnce('SYS', '[矿机扫描] 写回保护信息失败: ' + formatError(e).slice(0, 140), 60000); return false; }
}
function appendAlertJsonl(type, payload) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'alerts.jsonl'), JSON.stringify(Object.assign({ ts: new Date().toISOString(), type }, payload || {})) + '\n');
  } catch (e) { /* 告警文件写失败不影响主流程 */ }
}
/**
 * v1.14.0 #3: 安全删除生成的钱包 — 仅当: 已无法参加游戏(quarantined/disabled/retired) +
 * 链上没有任何矿机(V9 母币 & FStar 子币全部扫描成功) + 所有币余额已清零/灰尘。列表/资金账户永不删除。
 */
async function cleanupSafeWallets({ trigger = 'manual', dryRun = false, only = null, includeAll = false } = {}) {
  if (DRY_RUN || dryRun) dryRun = true;
  if (OPS.cleanupRunning) return { ok: false, checked: 0, deleted: 0, skipped: 'running' };
  OPS.cleanupRunning = true;
  try {
    if (!V9OPS || typeof V9OPS.canDeleteWallet !== 'function') { warn('SYS', '[钱包清理] ops 模块未加载，跳过'); return { ok: false, checked: 0, deleted: 0 }; }
    let plain;
    try { plain = readWalletsPlain().plain; } catch (e) { return { ok: false, error: 'wallets-unreadable' }; }
    const all = plain.wallets || [];
    const onlySet = Array.isArray(only) && only.length ? new Set(only.map(a => String(a || '').toLowerCase())) : null;
    const dustWei = v14DustWeiMap();
    const candidates = all.filter(w => {
      if (!w || !/^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) return false;
      if (onlySet && !onlySet.has(String(w.ADDRESS).toLowerCase())) return false;
      if (!isGameWalletRecord(w) || w.PROTECTED === true) return false;
      if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main') return false;
      if (isReserveWalletRecord(w)) return false;
      const st = String(w.STATUS || '').toLowerCase();
      const cannot = st === 'quarantined' || w.QUARANTINED === true || st === 'disabled' || st === 'retired' || w.RETIRED === true;
      if (!cannot) return false;
      return true;
    });
    if (!candidates.length) return { ok: true, checked: 0, deleted: 0 };
    info('SYS', `[钱包清理] 触发=${trigger}: 检查 ${candidates.length} 个已无法参加游戏的生成钱包(安全删除条件: 无任何矿机 + 所有币清零 + 不可参加游戏；列表/资金账户永不删除)`);
    let deleted = 0, checked = 0, refused = 0;
    const results = [];
    for (const rec of candidates) {
      const addr = ethers.getAddress(String(rec.ADDRESS).toLowerCase());
      checked++;
      const block = minerDeletionBlockReason(rec);
      let balances = null, miners = null;
      try { balances = await inspectWalletBalances(addr); } catch (e) { balances = { ok: false, balanceError: formatError(e).slice(0, 120) }; }
      try { miners = await scanWalletMiners(addr); } catch (e) { miners = { ok: false, error: formatError(e).slice(0, 120), hasMiner: true }; }
      // 写回矿机扫描保护信息(即便删除失败也记录; 若有矿机 → MINER_UNTIL 保护，后续严禁删除)
      if (!dryRun) {
        try { applyMinerScanToRecord(addr, miners); } catch (e) { }
        // 本地记录同步本次链上扫描事实(以链上为准; 扫描异常时保留旧保护, fail-safe)
        Object.assign(rec, { MINER_LAST_SCAN_AT: new Date().toISOString(), MINER_ACTIVE: miners && miners.ok !== false ? !!miners.hasMiner : rec.MINER_ACTIVE });
        if (miners && miners.ok !== false) {
          if (miners.hasMiner) {
            const until = V9OPS.minerProtectionUntil(miners);
            rec.MINER_UNTIL = until > 0 ? new Date(until).toISOString() : rec.MINER_UNTIL || null;
            rec.MINER_PROTECTED = true;
          } else { rec.MINER_UNTIL = null; rec.MINER_PROTECTED = false; }
        }
      }
      const verdict = V9OPS.canDeleteWallet({ record: rec, balances, dustWei, miners, nowMs: Date.now() });
      if (!verdict.ok) {
        refused++;
        results.push({ address: addr, deleted: false, reasons: verdict.reasons });
        warnOnce(addr, `[钱包清理] 暂不删除 ${addr}: ${(verdict.reasons || []).join('; ').slice(0, 220)}`, 600000);
        if (!dryRun && miners && miners.ok !== false && miners.hasMiner) {
          // 持久化矿机保护(即使竞态下已从文件写回, 再兜底一次)
          const until = V9OPS.minerProtectionUntil(miners);
          if (until > 0) markWalletRecord(addr, { MINER_UNTIL: new Date(until).toISOString(), MINER_ACTIVE: true, MINER_LAST_SCAN_AT: new Date().toISOString() });
        }
        continue;
      }
      if (dryRun) { results.push({ address: addr, deleted: false, dryRun: true, safe: true }); info('SYS', `[钱包清理] (演练) 可安全删除 ${addr}: 已确认无任何矿机、所有币已清零、无法参加游戏`); continue; }
      // 执行删除(只删除记录, 重新读取文件确保最新)
      try {
        const fresh = readWalletsPlain();
        const arr = fresh.plain.wallets || [];
        const idx = arr.findIndex(x => String(x.ADDRESS || '').toLowerCase() === addr.toLowerCase());
        if (idx < 0) { results.push({ address: addr, deleted: false, reasons: ['记录已不存在'] }); continue; }
        const removed = arr.splice(idx, 1)[0];
        writeWalletsPlain({ wallets: arr }, { quiet: true });
        deleted++;
        results.push({ address: addr, deleted: true, status: removed.STATUS || null, reason: removed.QUARANTINE_REASON || removed.PROMOTED_REASON || null });
        if (OPS.affinity) { OPS.affinity.releaseWallet(addr); scheduleSaveBindings(); }
        OPS.pkByAddr.delete(addr.toLowerCase());
        const inst = instances.find(i => i && i.address && i.address.toLowerCase() === addr.toLowerCase());
        if (inst) { inst.retired = true; inst.removedAt = Date.now(); const ii = instances.indexOf(inst); if (ii >= 0) instances.splice(ii, 1); }
        ok('SYS', `[钱包清理] 已安全删除生成的钱包 ${addr} (原因=${removed.QUARANTINE_REASON || removed.STATUS || 'unusable'}; 已确认: 链上无任何矿机(V9+FStar 全部扫描成功)、所有币余额已清零、已无法参加游戏；私钥记录已从 wallets.json 移除)`);
        appendAlertJsonl('wallet-deleted', { address: addr, reason: removed.QUARANTINE_REASON || removed.STATUS || null, trigger });
      } catch (e) {
        results.push({ address: addr, deleted: false, reasons: ['删除失败: ' + formatError(e).slice(0, 120)] });
        warn('SYS', `[钱包清理] 删除 ${addr} 失败: ${formatError(e).slice(0, 140)}`);
      }
      // 删除后维持储备稳定/在岗数量(仅当配置自动创建且删除的是名单内钱包; quarantined 已在归因时启用替代)
      if (deleted && CFG.WALLET_AUTO_CREATE && CFG.WALLET_RESERVE_COUNT > 0) { try { await ensureReserveWallets('replenish', { quiet: true }); } catch (e) { } }
    }
    if (deleted) ok('SYS', `[钱包清理] 结束(触发=${trigger}): 检查 ${checked} 个，安全删除 ${deleted} 个，保留 ${refused} 个(仍有矿机/余额/无法确认)`);
    else info('SYS', `[钱包清理] 结束(触发=${trigger}): 检查 ${checked} 个，本次没有可安全删除的钱包(保留 ${refused} 个)`);
    return { ok: true, checked, deleted, refused, results };
  } finally { OPS.cleanupRunning = false; }
}
async function cmdCleanup() {
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[钱包清理] 配置: ' + s));
  autoEncryptWallets();
  try {
    const r = readWalletsPlain();
    for (const w of r.plain.wallets || []) {
      if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
        OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
      }
    }
  } catch (e) { fatal('SYS', '[钱包清理] 读取 wallets.json 失败: ' + e.message); exitFlush(21); return; }
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', '[钱包清理] RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  opsInit();
  await detectEip1559();
  const dry = process.argv.includes('--dry-run');
  const out = await cleanupSafeWallets({ trigger: dry ? 'manual-dry-run' : 'manual', dryRun: dry });
  try { logStream && logStream.end(); } catch (e) { }
  exitFlush(out.ok === false ? 1 : 0);
}

// ---- v1.14.0 #6: 矿机扫描列表 / 选择 / 提前撤仓 / 选择账号转出 ----
/** 可参与矿机扫描/撤仓/转出的游戏钱包(列表/资金账户、储备账号、已隔离/已删除不在内)；顺序即 --select 的 1..N 编号 */
function minerTargetList() {
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { return []; }
  const out = [];
  for (const w of plain.wallets || []) {
    if (!w || !/^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) continue;
    if (!isGameWalletRecord(w) || isReserveWalletRecord(w) || w.PROTECTED === true) continue;
    if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main') continue;
    const st = String(w.STATUS || '').toLowerCase();
    if (st === 'deleted' || st === 'retired' || w.RETIRED === true) continue;
    // 已隔离(quarantined)的游戏钱包也可能仍有矿机仓位 → 允许扫描/选择/提前撤仓回收资产
    out.push(w);
  }
  return out;
}
function parseMinerSelection(selArg, targets) {
  const s = String(selArg || '').trim().toLowerCase();
  if (!s) return { error: '请选择账号(如 --select 1,3 或 --select all；可多选/全选)' };
  if (s === 'all' || s === '*') return { indexes: (targets || []).map((_, i) => i) };
  const idxs = [];
  for (const part of s.split(',')) {
    const p = part.trim(); if (!p) continue;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > (targets || []).length) return { error: `账号序号无效: ${p}(可选 1~${(targets || []).length} 或 all)` };
    if (!idxs.includes(n - 1)) idxs.push(n - 1);
  }
  if (!idxs.length) return { error: '未选择任何账号' };
  return { indexes: idxs };
}
function fmtMinerScanLine(scan) {
  const v9 = (scan.positions || []).filter(p => String(p.channel).startsWith('v9'));
  const fs = (scan.positions || []).filter(p => String(p.channel).startsWith('fstar'));
  const desc = (arr) => {
    if (!arr.length) return '无矿机';
    const active = arr.filter(p => p.hasMiner);
    if (!active.length) return '无矿机';
    return `有矿机 ${active.length} 个(${active.map(p => `${p.channel}#${p.id || '-'}${p.withdrawable ? ' 可提前撤仓' : ''}${p.releaseEndAt ? ' 释放至 ' + new Date(p.releaseEndAt).toISOString().slice(0, 10) : ''}`).join('; ')})`;
  };
  return `母币V9: ${desc(v9)} | 子币FStar: ${desc(fs)} | ${scan.hasMiner ? '释放保护至 ' + (scan.protectedUntil || '-') + ' (矿机释放结束前严禁删除)' : '无矿机保护'}${scan.ok === false ? ' | ⚠️ 扫描异常: ' + (scan.error || '') : ''}`;
}
async function runMinerScanAll({ trigger = 'manual', only = null, verbose = false } = {}) {
  if (OPS.minerScanRunning) return { ok: false, busy: true, results: [], withMiner: 0 };
  if (!V9OPS || typeof V9OPS.summarizeMinerScan !== 'function') return { ok: false, error: 'ops-missing', results: [], withMiner: 0 };
  OPS.minerScanRunning = true;
  try {
    const all = minerTargetList();
    const onlySet = Array.isArray(only) && only.length ? new Set(only.map(a => String(a || '').toLowerCase())) : null;
    const targets = onlySet ? all.filter(w => onlySet.has(String(w.ADDRESS || '').toLowerCase())) : all;
    if (!targets.length) { if (trigger === 'manual') info('SYS', '[矿机扫描] 暂无可扫描的游戏钱包(列表/资金账户不参与，储备账号不调用)'); return { ok: true, results: [], withMiner: 0 }; }
    const conc = Math.max(1, Math.min(Number(CFG.MINER_SCAN_CONCURRENCY) || 4, targets.length));
    const results = new Array(targets.length);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const i = cursor++; if (i >= targets.length) return;
        const rec = targets[i];
        const addr = ethers.getAddress(String(rec.ADDRESS).toLowerCase());
        let scan;
        try { scan = await scanWalletMiners(addr); }
        catch (e) { scan = { address: addr, ok: false, error: formatError(e).slice(0, 160), hasMiner: true, positions: [], activePositions: [], protectedUntil: null, channels: { v9: false, fstar: false } }; }
        results[i] = { index: i + 1, record: rec, address: addr, scan };
        try { applyMinerScanToRecord(addr, scan); } catch (e) { }
        const inst = instances.find(x => x && x.address && x.address.toLowerCase() === addr.toLowerCase());
        if (inst) { inst.minerActive = scan.ok !== false && !!scan.hasMiner; inst.minerProtectedUntil = scan.ok !== false ? (Number(V9OPS.minerProtectionUntil(scan)) || 0) : inst.minerProtectedUntil; }
      }
    };
    await Promise.all(Array.from({ length: conc }, () => worker()));
    const withMiner = results.filter(r => r.scan && r.scan.hasMiner);
    const errCount = results.filter(r => r.scan && r.scan.ok === false).length;
    if (trigger === 'manual' || withMiner.length || errCount || verbose) {
      info('SYS', `[矿机扫描] 触发=${trigger}: 扫描 ${results.length} 个游戏钱包(母币 V9 PositionVault/gameLock/老矿机 + 子币 FStar PositionVault) → 有矿机 ${withMiner.length} 个${errCount ? `，扫描异常 ${errCount} 个(异常钱包按有矿机保护，不自动删除)` : ''}`);
      if (trigger === 'manual' || withMiner.length) for (const r of withMiner) info(r.address, `[矿机扫描] [${r.index}] ${r.address} ${fmtMinerScanLine(r.scan)}；已写入保护 MINER_UNTIL=${r.scan.protectedUntil || '-'} MINER_ACTIVE=true`);
      for (const r of results.filter(x => x.scan && x.scan.ok === false)) warnOnce(r.address, `[矿机扫描] [${r.index}] ${r.address} 链上矿机扫描异常 → 按"有矿机"保护(不自动删除): ${r.scan.error || ''}`, 300000);
    }
    return { ok: true, results, targets: results, withMiner: withMiner.length, total: results.length };
  } finally { OPS.minerScanRunning = false; }
}
async function readPairMinsInfo(pairAddr, tokenA, tokenB) {
  const iface = new ethers.Interface(MINER_PAIR_ABI);
  const call = async (fn, args = []) => {
    const data = iface.encodeFunctionData(fn, args);
    const res = await mgr.rpc(p => p.send('eth_call', [{ to: pairAddr, data }, 'latest']));
    return iface.decodeFunctionResult(fn, res);
  };
  const [r0, r1] = await call('getReserves');
  const t0 = String((await call('token0'))[0]).toLowerCase();
  const ts = BigInt((await call('totalSupply'))[0]);
  const a = String(tokenA).toLowerCase(), b = String(tokenB).toLowerCase();
  const resA = t0 === a ? BigInt(r0) : (t0 === b ? BigInt(r1) : 0n);
  const resB = t0 === a ? BigInt(r1) : (t0 === b ? BigInt(r0) : 0n);
  return { totalSupply: ts, reserveA: resA, reserveB: resB };
}
async function computeV9WithdrawMins(lpAmount) {
  try {
    const info = await readPairMinsInfo(CFG.V9_PAIR_ADDR, CFG.USDT_ADDR, CFG.FTS_TOKEN_ADDR);
    return V9OPS.buildV9WithdrawMins({ lpAmount, totalSupply: info.totalSupply, reserveUsdt: info.reserveA, reserveFts: info.reserveB, slippageBps: CFG.MINER_WITHDRAW_SLIPPAGE_BPS });
  } catch (e) {
    warnOnce('SYS', '[撤仓] 读取 V9 交易对储备失败，撤仓最小输出按 1 保护(不阻断撤仓): ' + formatError(e).slice(0, 120), 60000);
    return { minUsdt: 1n, minFts: 1n };
  }
}
async function computeFstarWithdrawMins(lpAmount) {
  try {
    const info = await readPairMinsInfo(CFG.FSTAR_PAIR_ADDR, CFG.FSTAR_FTS_ADDR, CFG.FSTAR_TOKEN_ADDR);
    return V9OPS.buildFstarWithdrawMins({ lpAmount, totalSupply: info.totalSupply, reserveFts: info.reserveA, reserveFstar: info.reserveB, slippageBps: CFG.MINER_WITHDRAW_SLIPPAGE_BPS });
  } catch (e) {
    warnOnce('SYS', '[撤仓] 读取 FStar 交易对储备失败，撤仓最小输出按 1 保护(不阻断撤仓): ' + formatError(e).slice(0, 120), 60000);
    return { minFtsOut: 1n, minFstarOut: 1n };
  }
}
async function cmdMiners() {
  const sub = String(process.argv[3] || 'scan').toLowerCase();
  const out = s => process.stdout.write(String(s) + '\n');
  const getArg = (name, dflt = null) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] !== undefined && !String(process.argv[i + 1]).startsWith('--') ? process.argv[i + 1] : dflt; };
  const hasFlag = f => process.argv.includes(f);
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[矿机] 配置: ' + s));
  autoEncryptWallets({ quiet: true });
  try {
    for (const w of readWalletsPlain().plain.wallets || []) {
      if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
        OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
      }
    }
  } catch (e) { fatal('SYS', '[矿机] 读取 wallets.json 失败: ' + e.message); exitFlush(21); return; }
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', '[矿机] RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  opsInit();
  await detectEip1559();
  try { fs.chmodSync(WALLETS_FILE, 0o600); } catch (e) { }
  const printTargets = (targets) => {
    if (!targets.length) { out('    (没有可操作的游戏钱包)'); return; }
    out('可选择的游戏钱包(编号用于 --select，可多选如 1,3，或 all 全选):');
    targets.forEach((w, i) => {
      const st = w.MINER_ACTIVE === true || (Date.parse(String(w.MINER_UNTIL || '')) || 0) > Date.now();
      out(`    [${i + 1}] ${w.ADDRESS}  矿机=${st ? '有(保护至 ' + (w.MINER_UNTIL || '-') + ')' : (w.MINER_LAST_SCAN_AT ? '无' : '未扫描')}  STATUS=${w.STATUS || '-'}  ${isGameWalletRecord(w) ? '游戏钱包' : '资金账户'}`);
    });
  };
  try {
    if (sub === 'list') {
      const targets = minerTargetList();
      printTargets(targets);
      exitFlush(0); return;
    }
    if (sub === 'scan') {
      const targets = minerTargetList();
      let only = null;
      const sel = getArg('--select');
      if (sel) { const p = parseMinerSelection(sel, targets); if (p.error) { err('SYS', '[矿机扫描] ' + p.error); exitFlush(2); return; } only = p.indexes.map(i => targets[i].ADDRESS); }
      const r = await runMinerScanAll({ trigger: 'manual', only, verbose: true });
      if (hasFlag('--json')) {
        const jsonSafe = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
        out(JSON.stringify(r.results.map(x => ({ index: x.index, address: x.address, hasMiner: x.scan.hasMiner, ok: x.scan.ok, channels: x.scan.channels, protectedUntil: x.scan.protectedUntil, activePositions: x.scan.activePositions })), jsonSafe));
        exitFlush(0); return;
      }
      out('矿机扫描结果(V9 母币 + FStar 子币):');
      for (const x of r.results || []) out(`    [${x.index}] ${x.address}  ${fmtMinerScanLine(x.scan)}`);
      out(`共扫描 ${r.total || 0} 个游戏钱包，有矿机 ${r.withMiner || 0} 个；有矿机的钱包在释放结束前严禁删除，可用 core.js miners withdraw --select 序号 提前撤仓`);
      exitFlush(0); return;
    }
    if (sub === 'withdraw') {
      const targets = minerTargetList();
      printTargets(targets);
      const sel = getArg('--select');
      if (!sel) { err('SYS', '[撤仓] 请用 --select 1,3 或 --select all 选择账号(可多选/全选)'); exitFlush(2); return; }
      const p = parseMinerSelection(sel, targets);
      if (p.error) { err('SYS', '[撤仓] ' + p.error); exitFlush(2); return; }
      const dry = hasFlag('--dry-run');
      let done = 0, failed = 0, skipped = 0;
      for (const idx of p.indexes) {
        const rec = targets[idx];
        const addr = ethers.getAddress(String(rec.ADDRESS).toLowerCase());
        const pk = OPS.pkByAddr.get(addr.toLowerCase());
        if (!pk) { warn(addr, '[撤仓] 缺少该钱包私钥，跳过'); skipped++; continue; }
        const wl = new ethers.Wallet(pk);
        const inst = buildInstance(Object.assign({}, rec, { pk, wallet: wl }));
        let scan;
        try { scan = await scanWalletMiners(addr); } catch (e) { scan = { ok: false, hasMiner: true, error: formatError(e).slice(0, 160), positions: [], activePositions: [] }; }
        applyMinerScanToRecord(addr, scan);
        if (!scan.ok) warn(addr, `[撤仓] 矿机扫描异常(${scan.error || ''})，仍按可撤仓位尝试`);
        const steps = (V9OPS && typeof V9OPS.planMinerWithdraw === 'function') ? V9OPS.planMinerWithdraw(scan) : [];
        if (!steps.length) {
          info(addr, `[撤仓] [${idx + 1}] 未发现可提前撤仓的矿机仓位(${scan.hasMiner ? '矿机释放已结束/无可撤仓位' : '无矿机'})`);
          skipped++; continue;
        }
        info('SYS', `[撤仓] 账号 [${idx + 1}] ${addr}: 发现 ${steps.length} 个可提前撤仓仓位${dry ? ' → 演练(不发交易)' : ' → 开始提前撤仓(带最小输出滑点保护)'}`);
        for (const step of steps) {
          try {
            let contract = null, method = '', args = [], label = '';
            if (step.channel === 'v9-position') {
              const mins = await computeV9WithdrawMins(step.lpAmount);
              contract = new ethers.Contract(CFG.V9_POSITION_VAULT_ADDR, V9_POSITION_VAULT_ABI, inst.wallet);
              method = 'withdrawPosition'; args = [BigInt(step.positionId), mins.minUsdt, mins.minFts];
              label = `[撤仓] V9 矿机仓位#${step.positionId} 提前撤仓 (minUsdt=${mins.minUsdt} minFts=${mins.minFts})`;
            } else if (step.channel === 'fstar-position') {
              const mins = await computeFstarWithdrawMins(step.lpAmount);
              contract = new ethers.Contract(CFG.FSTAR_POSITION_VAULT_ADDR, FSTAR_POSITION_VAULT_ABI, inst.wallet);
              method = 'withdrawPosition'; args = [BigInt(step.positionId), mins.minFtsOut, mins.minFstarOut];
              label = `[撤仓] FStar 矿机仓位#${step.positionId} 提前撤仓 (minFtsOut=${mins.minFtsOut} minFstarOut=${mins.minFstarOut})`;
            } else if (step.contract === 'game-lock') {
              const la = step.contractAddr || CFG.V9_GAME_LOCK_V7_ADDR;
              contract = new ethers.Contract(la, GAME_LOCK_V7_ABI, inst.wallet);
              method = 'withdrawGameLP'; args = [];
              label = `[撤仓] V9 游戏锁仓 LP 提前撤仓 (${la.slice(0, 10)}…)`;
            } else continue;
            if (dry) { info(addr, `[撤仓] (演练) ${label}`); continue; }
            const r = await sendTxResult(inst, { label, contract, method, args });
            if (r.ok) { done++; info(addr, `[撤仓] 成功: ${label}`); }
            else { failed++; warn(addr, `[撤仓] 失败: ${label} (${r.failure || 'unknown'})`); }
          } catch (e) { failed++; warn(addr, `[撤仓] 异常(${step.channel}#${step.positionId || ''}): ${formatError(e).slice(0, 160)}`); }
        }
      }
      // 撤仓后复扫并刷新矿机保护记录(仍有未结束矿机 → 继续严禁删除；已撤完 → 清除保护)
      for (const idx of p.indexes) {
        const addr = ethers.getAddress(String(targets[idx].ADDRESS).toLowerCase());
        try {
          const scan2 = await scanWalletMiners(addr);
          applyMinerScanToRecord(addr, scan2);
          info(addr, `[撤仓] 复扫: ${scan2.hasMiner ? '仍有 ' + scan2.activePositions.length + ' 个矿机仓位 → 继续受保护(释放结束前严禁删除)' : '已无在产矿机(若已无法参加游戏且所有币清零，可安全删除)'}`);
        } catch (e) { }
      }
      ok('SYS', `[撤仓] 结束: 成功 ${done} 笔` + (failed ? `, 失败 ${failed} 笔(对应钱包继续保持矿机保护)` : '') + (skipped ? `, 跳过 ${skipped} 个` : '') + (dry ? ' [演练模式，未发交易]' : ''));
      exitFlush(failed ? 1 : 0); return;
    }
    if (sub === 'sweep') {
      const targets = minerTargetList();
      printTargets(targets);
      const sel = getArg('--select');
      if (!sel) { err('SYS', '[矿机转出] 请用 --select 1,3 或 --select all 选择账号(可多选/全选；转出规则同日终归集: 先代币后 BNB 预留 gas，目标=出资列表账户)'); exitFlush(2); return; }
      const p = parseMinerSelection(sel, targets);
      if (p.error) { err('SYS', '[矿机转出] ' + p.error); exitFlush(2); return; }
      const addrs = p.indexes.map(i => ethers.getAddress(String(targets[i].ADDRESS).toLowerCase()));
      const outS = await sweepAllWallets({ trigger: 'miner-selected', only: addrs });
      exitFlush(outS.ok ? 0 : 1); return;
    }
    err('SYS', '用法: core.js miners scan [--select 1,3|all] [--json] | list | withdraw --select 1,3|all [--dry-run] | sweep --select 1,3|all');
    exitFlush(2);
  } finally { try { logStream && logStream.end(); } catch (e) { } }
}
/** v1.14.0 #1/#2: 代理体检命令(隧道延迟 + 经代理探测出口 IP + 换 IP 接口状态)，供向导/监控使用。 */
async function cmdProxyTest() {
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[代理体检] 配置: ' + s));
  opsInit();
  const out = s => process.stdout.write(String(s) + '\n');
  if (!OPS.pool || !OPS.pool.size) {
    out('未配置 PROXY_POOL → 当前为直连单出口(无代理可体检)。可在向导 [11] 代理管理 或 config.json 的 PROXY_POOL 添加代理。');
    try { logStream && logStream.end(); } catch (e) { }
    exitFlush(0); return;
  }
  let host = 'fatris.fans', port = 443;
  try { const u = new URL(CFG.PERMIT_API_BASE); host = u.hostname; port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch (e) { }
  const timeoutMs = Math.max(1000, Number(CFG.PROXY_HEALTH_TIMEOUT_MS) || 8000);
  const list = OPS.pool.list();
  const results = await Promise.all(list.map(async p => {
    let t = null, ex = null;
    try { t = await V9OPS.probeProxyTunnel({ proxyUrl: p.url, host, port, timeoutMs }); } catch (e) { t = { ok: false, error: String(e && e.message || e) }; }
    try { ex = await probeExitIpViaProxy(p); } catch (e) { ex = { ok: false, error: String(e && e.message || e) }; }
    if (t && t.ok) OPS.pool.setLatency(p.id, t.latencyMs);
    if (ex && ex.ok) OPS.pool.setExitIp(p.id, ex.ip);
    return { p, tunnel: t, exit: ex };
  }));
  out('代理体检结果(延迟越低越优先；同代理换 IP 接口是否配置不影响切换代理)：');
  for (const r of results) {
    const p = r.p;
    out(`  ${p.label}  类型=${p.type}  地域=${p.region || '-'}  ${p.name ? '名称=' + p.name + '  ' : ''}隧道=${r.tunnel && r.tunnel.ok ? '可用 ' + r.tunnel.latencyMs + 'ms' : '失败(' + String(r.tunnel && r.tunnel.error || '').slice(0, 50) + ')'}  出口IP=${r.exit && r.exit.ok ? r.exit.ip : '未知(' + String(r.exit && r.exit.error || '').slice(0, 40) + ')'}  同代理换IP=${p.rotateUrl ? '已配置' : '未配置'}  状态=${OPS.pool.isUsable(p.id) ? '可用' : (p.banned ? '封禁' : '冷却/满容量')}`);
  }
  const good = results.filter(r => r.tunnel && r.tunnel.ok).length;
  out(`共 ${results.length} 个代理，隧道可用 ${good} 个；延迟已写入代理池，钱包调度将按速度优先(低延迟+容量 C 约束)选择。`);
  try { logStream && logStream.end(); } catch (e) { }
  exitFlush(good > 0 ? 0 : 1);
}

// ================= v1.13.0 (2.txt): 钱包角色 / 资金账户 / 按代理数生成游戏钱包 =================
// 资金账户(funding) = 列表账号(用户添加到 wallets.json 的账号): 只提供资金，严禁直接入场/组矿机/交易
// 游戏钱包(game)   = 脚本生成并添加(ORIGIN=auto-created / MANAGED=true / ROLE=game): 真正参与游戏
function isGameWalletRecord(w) {
  return !!(w && (w.ROLE === 'game' || w.MANAGED === true || w.ORIGIN === 'auto-created'));
}
function walletRoleOf(w) { return isGameWalletRecord(w) ? 'game' : 'funding'; }
function cstDayKey(ms) { try { return new Date(Number(ms) + 8 * 3600 * 1000).toISOString().slice(0, 10); } catch (e) { return ''; } }
function cstHHMM(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
}
function isFundableInstance(i) { return !!(i && i.canPlay === false && !i.quarantined); }
/** 资金账户选择: WALLET_PARENT_ACCOUNT 优先 → 否则选余额最富的资金账户(列表账号)。找不到返回 null。 */
async function pickFunderInstance() {
  const cfgParent = String(CFG.WALLET_PARENT_ACCOUNT || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(cfgParent)) {
    const it = instances.find(i => i && i.address.toLowerCase() === cfgParent.toLowerCase() && !i.quarantined);
    if (it) return it;
  }
  const cands = instances.filter(isFundableInstance);
  let best = null, bestScore = -1n;
  for (const it of cands) {
    try {
      const [usdt, bnb] = await Promise.all([
        mgr.rpc(p => usdtOf(p).balanceOf(it.address), null, it.node).then(v => BigInt(v)),
        mgr.rpc(p => p.getBalance(it.address), null, it.node).then(v => BigInt(v)),
      ]);
      // 粗排: 1 BNB 按 600U 折算(只用于挑出资账户，不用于记账)
      const score = usdt + bnb * 600n;
      if (score > bestScore) { bestScore = score; best = it; }
    } catch (e) { /* 读失败跳过该账户 */ }
  }
  return best;
}
/** 游戏钱包的出资账户: 记录的 FUNDED_BY/SOURCE(创建时的资金账户) → WALLET_PARENT_ACCOUNT → 最富资金账户。 */
async function resolveFunderFor(inst) {
  const a = String((inst && inst.conf && (inst.conf.FUNDED_BY || inst.conf.SOURCE)) || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(a)) {
    const it = instances.find(i => i && i.address.toLowerCase() === a.toLowerCase() && !i.quarantined);
    if (it) return it;
  }
  const cfgParent = String(CFG.WALLET_PARENT_ACCOUNT || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(cfgParent)) {
    const it = instances.find(i => i && i.address.toLowerCase() === cfgParent.toLowerCase() && !i.quarantined);
    if (it) return it;
  }
  return await pickFunderInstance();
}
const topupLastTry = new Map();   // key = addr:asset -> ts (失败节流，避免每个区块重复尝试)
let topupDepth = 0;               // 防重入(资金账户本身不补，但避免嵌套调用)
function topupThrottled(inst, asset, ms = 20000) {
  const k = inst.address.toLowerCase() + ':' + asset;
  const now = Date.now();
  if (now - (topupLastTry.get(k) || 0) < ms) return true;
  topupLastTry.set(k, now);
  if (topupLastTry.size > 2000) { for (const [kk, vv] of topupLastTry) if (now - vv > 300000) topupLastTry.delete(kk); }
  return false;
}
/**
 * 游戏钱包按需从所属资金账户(列表账号)补足: BNB gas / USDT 门票 / FTS 门票。
 * 仅 GAME_WALLET_TOPUP=true 且 inst 是游戏钱包时生效；资金账户(列表账号)永不参与游戏、也不会给自己补钱。
 */
/**
 * v1.14.0: 补足前置检查 —— 钱包有待转出(PENDING_SWEEP)或正在转出时不得转入(避免转入/转出冲突)；
 * 正常转入期间持有该钱包的 'fund' 互斥锁，归集(sweep)遇到会跳过等待。
 */
async function funderTopUp(inst, opts = {}) {
  if (!inst || !inst.canPlay) return false;
  const held = transferLockHeld(inst.address);
  if (held && held.kind !== 'fund') {
    warnOnce(inst.address, `[资金账户] 游戏钱包有待转出/其它资金操作(${held.kind})进行中 → 暂缓补资金(先完成转出再转入，避免转入/转出冲突)`, 60000);
    return false;
  }
  if (inst.conf && (inst.conf.PENDING_SWEEP === true || String(inst.conf.STATUS || '').toLowerCase() === 'pending_sweep')) {
    warnOnce(inst.address, '[资金账户] 游戏钱包标记待转出(PENDING_SWEEP) → 暂缓补资金(先完成转出再转入，避免转入/转出冲突)', 60000);
    return false;
  }
  if (held) return await _funderTopUpUnlocked(inst, opts);
  const r = await withTransferLock(inst.address, 'fund', () => _funderTopUpUnlocked(inst, opts));
  return r && r.busy ? false : r;
}
async function _funderTopUpUnlocked(inst, { usdt = 0n, bnb = 0n, fts = 0n, reason = 'topup' } = {}) {
  if (!CFG.GAME_WALLET_TOPUP || DRY_RUN || topupDepth > 0) return false;
  if (!inst || !inst.canPlay) return false;
  const want = { usdt: BigInt(usdt || 0n), bnb: BigInt(bnb || 0n), fts: BigInt(fts || 0n) };
  const assets = ['bnb', 'usdt', 'fts'].filter(a => want[a] > 0n && !topupThrottled(inst, a));
  if (!assets.length) return false;
  const funder = await resolveFunderFor(inst);
  if (!funder) {
    warnOnce('SYS', `[资金账户] 游戏钱包 ${inst.address} 需要补资金(${reason})，但没有可用的资金账户(列表账号)。请先添加列表账号(WALLET_PARENT_ACCOUNT 可指定出资账户)，或关闭 GAME_WALLET_TOPUP`, 120000);
    return false;
  }
  if (funder.address.toLowerCase() === inst.address.toLowerCase()) return false;
  topupDepth++;
  let any = false;
  try {
    const shortAddr = inst.address.slice(0, 10) + '…';
    // 先补 gas(没有 gas 其它转账也发不出去)，再补代币
    if (assets.includes('bnb') && want.bnb > 0n) {
      try {
        const r = await sendTxResult(funder, { label: `[资金账户] 补 gas ${ethers.formatEther(want.bnb)} BNB → ${shortAddr} (${reason})`, native: true, to: inst.address, value: want.bnb });
        if (r.ok) { any = true; inst.bnbCache = null; info(inst.address, `[资金账户] 已从 ${funder.address} 补 gas ${ethers.formatEther(want.bnb)} BNB (${reason})`); }
        else warnOnce(inst.address, `[资金账户] 补 gas 失败(${r.failure || 'unknown'}): 资金账户 ${funder.address} 余额不足或交易失败`, 60000);
      } catch (e) { warnOnce(inst.address, '[资金账户] 补 gas 异常: ' + formatError(e).slice(0, 140), 60000); }
    }
    if (assets.includes('usdt') && want.usdt > 0n) {
      try {
        const r = await sendTxResult(funder, { label: `[资金账户] 补门票 ${ethers.formatUnits(want.usdt, 18)} USDT → ${shortAddr} (${reason})`, contract: funder.usdt, method: 'transfer', args: [inst.address, want.usdt] });
        if (r.ok) { any = true; info(inst.address, `[资金账户] 已从 ${funder.address} 补 ${ethers.formatUnits(want.usdt, 18)} USDT (${reason})`); }
        else warnOnce(inst.address, `[资金账户] 补 USDT 失败(${r.failure || 'unknown'}): 资金账户 ${funder.address} 余额不足或交易失败`, 60000);
      } catch (e) { warnOnce(inst.address, '[资金账户] 补 USDT 异常: ' + formatError(e).slice(0, 140), 60000); }
    }
    if (assets.includes('fts') && want.fts > 0n) {
      try {
        const r = await sendTxResult(funder, { label: `[资金账户] 补门票 ${ethers.formatUnits(want.fts, 18)} FTS → ${shortAddr} (${reason})`, contract: funder.ftsToken, method: 'transfer', args: [inst.address, want.fts] });
        if (r.ok) { any = true; info(inst.address, `[资金账户] 已从 ${funder.address} 补 ${ethers.formatUnits(want.fts, 18)} FTS (${reason})`); }
        else warnOnce(inst.address, `[资金账户] 补 FTS 失败(${r.failure || 'unknown'}): 资金账户 ${funder.address} 余额不足或交易失败`, 60000);
      } catch (e) { warnOnce(inst.address, '[资金账户] 补 FTS 异常: ' + formatError(e).slice(0, 140), 60000); }
    }
  } finally { topupDepth--; }
  return any;
}

/** 按可用代理数计算目标游戏钱包数: 目标 = 可用代理 P × 每代理钱包数 GAME_WALLETS_PER_PROXY(默认 1)，且不超过 P × 每代理安全容量 C。 */
function desiredGameWalletCount() {
  const hasPool = !!(OPS.pool && OPS.pool.size);
  const P = hasPool ? OPS.pool.usableIds().length : 1;   // 直连 = 单个出口
  const perProxy = Math.max(1, Math.floor(Number(CFG.GAME_WALLETS_PER_PROXY) || 1));
  const cap = Math.max(1, Math.floor(Number(CFG.PROXY_CAPACITY_C) || 6));
  const effectivePerProxy = Math.min(perProxy, cap);
  return { P, perProxy, effectivePerProxy, target: P * effectivePerProxy, direct: !hasPool };
}
function activeGameWallets() {
  return instances.filter(i => i && i.canPlay && !i.quarantined && !i.swept);
}
/**
 * 启动补齐游戏钱包: 列表账号只出资不入场；脚本按【可用代理数】生成并添加游戏钱包(不是固定数值)。
 * 数量 = 可用代理数 × GAME_WALLETS_PER_PROXY(默认 1)，并受资金账户余额约束(不够会明确提醒)。
 */
async function provisionGameWallets(reason = 'startup') {
  if (!CFG.WALLET_AUTO_CREATE || !CFG.WALLET_PROVISION) return { target: 0, created: 0, skipped: 'disabled' };
  if (DRY_RUN) return { target: 0, created: 0, skipped: 'dry-run' };
  const { P, perProxy, target, direct } = desiredGameWalletCount();
  const game = activeGameWallets();
  if (target <= 0) {
    warnOnce('SYS', `[钱包生成] 当前没有可用代理(可用代理 P=0)，不生成新的游戏钱包；已有游戏钱包 ${game.length} 个按容量策略排队/重试`, 120000);
    return { P, target, created: 0 };
  }
  if (game.length > target) {
    warnOnce('SYS', `[资源提醒] 活跃游戏钱包 ${game.length} 个 > 目标 ${target} 个(${direct ? '直连单出口' : '可用代理 P=' + P} × 每代理 ${perProxy} 个): 代理数量相对钱包不足，建议补充代理/VPN 或把多余游戏钱包移出；脚本仍会按每代理安全容量 C=${CFG.PROXY_CAPACITY_C} 排队，不会在同一 IP 超额发证`, 300000);
  }
  let need = Math.max(0, target - game.length);
  if (!need) return { P, target, created: 0 };
  const funder = await pickFunderInstance();
  if (!funder) {
    warn('SYS', `[钱包生成] 目标游戏钱包 ${target} 个(${direct ? '直连单出口' : '可用代理 P=' + P} × 每代理 ${perProxy} 个)，现有 ${game.length} 个 → 还需 ${need} 个；但没有找到资金账户(列表账号)：列表账号只出资不入场，请先在 wallets.json/向导添加列表账号(WALLET_PARENT_ACCOUNT 可指定出资账户)`);
    return { P, target, created: 0, skipped: 'no-funder' };
  }
  // 资金账户余额能负担多少个新钱包(每个: WALLET_FUND_BNB gas + WALLET_FUND_USDT 门票 [+ WALLET_FUND_FTS])
  if (CFG.WALLET_AUTO_FUND) {
    try {
      const [usdtBal, bnbBal] = await Promise.all([
        mgr.rpc(p => usdtOf(p).balanceOf(funder.address), null, funder.node).then(v => BigInt(v)),
        mgr.rpc(p => p.getBalance(funder.address), null, funder.node).then(v => BigInt(v)),
      ]);
      const fundUsdt = ethers.parseUnits(String(CFG.WALLET_FUND_USDT || 0), 18);
      const fundBnb = ethers.parseEther(String(CFG.WALLET_FUND_BNB || 0));
      const txGas = ethers.parseEther('0.0002');    // 每笔下发交易的手续费余量(0.05 gwei 下实际远小于该值)
      let afford = need;
      if (fundUsdt > 0n) afford = Math.min(afford, Number(usdtBal / fundUsdt));
      if (fundBnb > 0n) afford = Math.min(afford, Math.max(0, Number(bnbBal / (fundBnb + txGas))));
      if (afford < need) {
        warn('SYS', `[钱包生成] 资金账户 ${funder.address} 余额只够再生成 ${afford} 个游戏钱包(USDT ${ethers.formatUnits(usdtBal, 18)} / BNB ${ethers.formatEther(bnbBal)}；每个需要 ${CFG.WALLET_FUND_USDT} USDT + ${CFG.WALLET_FUND_BNB} BNB)，目标还需 ${need} 个 → 先按可负担数量生成；请给资金账户补充资金`);
        need = afford;
      }
    } catch (e) { warnOnce('SYS', '[钱包生成] 读取资金账户余额失败，跳过余额约束: ' + formatError(e).slice(0, 120), 60000); }
  }
  if (need <= 0) return { P, target, created: 0, skipped: 'insufficient-funds' };
  info('SYS', `[钱包生成] 按${direct ? '直连单出口' : '代理数'}生成游戏钱包: ${direct ? 'P=1(直连)' : '可用代理 P=' + P} × 每代理 ${perProxy} 个 = 目标 ${target} 个；现有游戏钱包 ${game.length} 个 → 新生成并添加 ${need} 个；资金账户=${funder.address}；列表账号只出资不入场`);
  let created = 0;
  for (let k = 0; k < need; k++) {
    try {
      const inst = await createAndFundWorkingWallet({ reason: `provision-${reason}` });
      if (inst) created++;
    } catch (e) { warn('SYS', `[钱包生成] 第 ${k + 1}/${need} 个游戏钱包生成失败: ${formatError(e)}`); break; }
  }
  if (created) ok('SYS', `[钱包生成] 完成: 新生成并添加 ${created}/${need} 个游戏钱包(全部由资金账户出资；每日归集后次日 ${CFG.GAME_WALLET_FUND_TIME}(UTC+8) 自动重新注资)`);
  reassessCapacity('provision');
  return { P, target, created };
}

// ---- v1.13.0: 钱包↔代理 持久绑定 + 代理↔RPC 同区亲和 ----
function proxyBindingsPath() { return path.join(ROOT, CFG.PROXY_BINDINGS_FILE || 'proxy-bindings.json'); }
function restoreProxyBindings() {
  if (!OPS.affinity) return 0;
  try {
    const f = proxyBindingsPath();
    if (!fs.existsSync(f)) return 0;
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    const n = OPS.affinity.restoreBindings(o && o.bindings ? o.bindings : {});
    if (n) info('SYS', `[亲和] 已恢复 ${n} 个 钱包→代理 粘性绑定(${CFG.PROXY_BINDINGS_FILE})；重启后同一钱包仍走同一出口`);
    return n;
  } catch (e) { warnOnce('SYS', `[亲和] 读取 ${CFG.PROXY_BINDINGS_FILE} 失败(忽略，将重新分配): ${formatError(e).slice(0, 100)}`, 60000); return 0; }
}
let bindingsSaveTimer = null;
function scheduleSaveBindings() {
  if (bindingsSaveTimer || !OPS.affinity) return;
  bindingsSaveTimer = setTimeout(() => { bindingsSaveTimer = null; saveProxyBindings(); }, 1000);
  if (typeof bindingsSaveTimer.unref === 'function') bindingsSaveTimer.unref();
}
function saveProxyBindings() {
  if (!OPS.affinity) return;
  try {
    const f = proxyBindingsPath();
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), bindings: OPS.affinity.exportBindings() }, null, 2));
    fs.renameSync(tmp, f);
  } catch (e) { warnOnce('SYS', `[亲和] 保存 ${CFG.PROXY_BINDINGS_FILE} 失败: ${formatError(e).slice(0, 100)}`, 60000); }
}
/** 代理↔RPC 同区亲和: 取该代理对应地域的 RPC 节点(避免代理地域与 RPC 地域错配)；没有匹配返回 null(沿用当前节点)。 */
function affinityNodeFor(proxyId) {
  if (!OPS.affinity || !nodePool.enabled) return null;
  try {
    const r = OPS.affinity.rpcFor(proxyId);
    if (!r || !r.url) return null;
    return nodePool.nodes.find(n => n.url === r.url) || null;
  } catch (e) { return null; }
}
function applyProxyAffinity(inst, { bindNew = false } = {}) {
  if (!inst || !OPS.affinity || !OPS.pool || !OPS.pool.size) return null;
  let pid = inst.proxyId || OPS.affinity.proxyOf(inst.address);
  if (!pid && bindNew) pid = OPS.affinity.bindWallet(inst.address);
  if (!pid) return null;
  if (inst.proxyId !== pid) { inst.proxyId = pid; scheduleSaveBindings(); }
  const n = affinityNodeFor(pid);
  if (n && inst.node !== n) {
    bind(inst, n.provider, n);
    info(inst.address, `[亲和] 钱包→代理 ${proxyLabelOf(pid)}; 同区 RPC 节点已绑定: ${String(n.url).replace('https://', '')}`);
  }
  return pid;
}
/** 把钱包迁移到新的干净代理(并同步切换同区 RPC)。返回新 proxyId 或 null。 */
function migrateWalletProxy(inst, fromProxyId) {
  if (!inst || !OPS.affinity || !OPS.pool || !OPS.pool.size) return null;
  const np = OPS.affinity.rebindWallet(inst.address, { exclude: fromProxyId ? [fromProxyId] : [] });
  inst.proxyId = np;
  if (np) { applyProxyAffinity(inst); scheduleSaveBindings(); }
  return np;
}
/** 启动时代理体检: 经每个代理向许可 API 同源主机:端口开 TCP 隧道(CONNECT/SOCKS，不发业务数据)。失败→冷却(不封禁)。 */
async function healthCheckProxies() {
  if (!CFG.PROXY_HEALTHCHECK || !OPS.pool || !OPS.pool.size || typeof V9OPS.probeProxyTunnel !== 'function') return null;
  let host = 'fatris.fans', port = 443;
  try { const u = new URL(CFG.PERMIT_API_BASE); host = u.hostname; port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch (e) { }
  const list = OPS.pool.list().filter(p => !p.banned);
  const timeoutMs = Math.max(1000, Number(CFG.PROXY_HEALTH_TIMEOUT_MS) || 8000);
  const res = await Promise.all(list.map(async p => {
    let r;
    try { r = await V9OPS.probeProxyTunnel({ proxyUrl: p.url, host, port, timeoutMs }); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
    const res = { p, ok: !!(r && r.ok), latencyMs: r && r.latencyMs, error: r && r.error };
    // v1.14.0 #2: 体检延迟写入代理池 → 亲和调度按"速度最快"优先选择低延迟代理(且仍受容量 C 约束)
    if (res.ok && OPS.pool && Number.isFinite(Number(res.latencyMs))) { try { OPS.pool.setLatency(p.id, Number(res.latencyMs)); } catch (e) { } }
    return res;
  }));
  const good = res.filter(x => x.ok), bad = res.filter(x => !x.ok);
  info('SYS', `[代理体检] 经代理 CONNECT ${host}:${port} 隧道探测: 可用 ${good.length}/${res.length} 个代理${good.length ? ' (' + good.map(x => x.p.label + ' ' + x.latencyMs + 'ms').join(', ').slice(0, 200) + ')' : ''}`);
  if (bad.length && good.length === 0) {
    // 全部失败更像是探测目标(host:port)在该网络不可达，而不是代理全都坏了 → 不冷却，按正常流程继续
    warn('SYS', `[代理体检] ${res.length} 个代理隧道探测全部失败(可能探测目标 ${host}:${port} 不可达)；不做冷却，继续按正常流程调度: ${bad.map(x => `${x.p.label}(${String(x.error || '').slice(0, 50)})`).join('; ').slice(0, 240)}`);
  } else if (bad.length) {
    const cool = Math.max(CFG.PROXY_COOLDOWN_MS, 60000);
    for (const x of bad) { try { OPS.pool.markCooldown(x.p.id, cool); } catch (e) { } }
    warn('SYS', `[代理体检] ${bad.length} 个代理隧道失败 → 冷却 ${Math.round(cool / 1000)}s 并暂停使用(不封禁；冷却到期自动恢复): ${bad.map(x => `${x.p.label}(${String(x.error || '').slice(0, 50)})`).join('; ').slice(0, 240)}`);
  }
  OPS.health = { at: Date.now(), host, port, ok: good.length, total: res.length };
  return OPS.health;
}

// ---- 资源提醒: P × C vs W ----
function activeSchedWallets() {
  return instances.filter(i => i && i.canPlay && !i.quarantined && !i.swept);
}
function capacitySnapshot() {
  let proxies;
  if (OPS.pool && OPS.pool.size) {
    const now = Date.now();
    proxies = OPS.pool.list().map(p => ({ usable: OPS.pool.isUsable(p.id, now) }));
  } else {
    proxies = [{ usable: true }];   // 直连: 单个出口
  }
  return V9OPS.evaluateCapacity({
    wallets: activeSchedWallets().length, proxies, capacity: CFG.PROXY_CAPACITY_C,
    policy: CFG.CAPACITY_POLICY, windowDemand: CFG.CAPACITY_WINDOW_DEMAND,
  });
}
function reassessCapacity(reason = 'init') {
  if (!V9OPS || typeof V9OPS.evaluateCapacity !== 'function') return null;
  const ev = capacitySnapshot();
  const changed = ev.message !== OPS.alertLastMsg;
  if (ev.insufficient) {
    if (changed || Date.now() - OPS.alertLastAt > 60000) {
      warn('SYS', `[ALERT][CAPACITY] ${ev.message} (触发: ${reason})`);
      try {
        if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.appendFileSync(path.join(LOG_DIR, 'alerts.jsonl'), JSON.stringify(Object.assign({ ts: new Date().toISOString(), type: 'capacity', reason }, ev)) + '\n');
      } catch (e) { /* 告警文件写失败不影响主流程 */ }
      OPS.alertLastAt = Date.now();
      OPS.alertLastMsg = ev.message;
    }
  } else {
    if (OPS.alertLastMsg && changed) info('SYS', `[CAPACITY] 资源恢复充足: P=${ev.P} W=${ev.W} C=${ev.C} 承载=${ev.totalCapacity} (触发: ${reason})`);
    OPS.alertLastMsg = ev.message;
  }
  if (CFG.CAPACITY_POLICY === 'throttle') {
    const list = activeSchedWallets();
    const admitted = new Set(list.slice(0, ev.activeLimit).map(i => i.address.toLowerCase()));
    if (OPS.admitted) {
      for (const i of list) {
        const a = i.address.toLowerCase();
        if (!OPS.admitted.has(a) && admitted.has(a)) info(i.address, `[CAPACITY] 排队结束，按代理容量放行 (P=${ev.P} C=${ev.C})`);
      }
    }
    OPS.admitted = admitted;
    for (const i of list) {
      if (!admitted.has(i.address.toLowerCase())) warnOnce(i.address, `[CAPACITY] 代理容量不足: 该钱包排队等待 (P=${ev.P} C=${ev.C} W=${ev.W}; 策略=throttle)，不会在同一 IP 超额发证`, 60000);
    }
  } else {
    OPS.admitted = null;
  }
  return ev;
}

/**
 * 发证闸门: 每代理滑动时间窗令牌计数（C 次/窗口）。返回 { allowed, proxyId, proxyUrl } 或 { allowed:false, reason }。
 * 未配置代理池 → 直接放行（旧行为）。
 */
function permitGate(inst) {
  if (!OPS.pool || !OPS.pool.size) return { allowed: true, proxyId: null, proxyUrl: null };
  const w = inst.address.toLowerCase();
  if (OPS.admitted && !OPS.admitted.has(w)) return { allowed: false, reason: 'throttle-queued' };
  const tried = [];
  let proxyId = OPS.affinity.bindWallet(w, { exclude: tried });
  while (proxyId) {
    if (OPS.pool.tryAcquirePermit(proxyId)) {
      inst.proxyId = proxyId;
      applyProxyAffinity(inst);   // 钱包→代理 粘性绑定(持久化) + 代理↔RPC 同区亲和
      return { allowed: true, proxyId, proxyUrl: OPS.pool.get(proxyId).url };
    }
    tried.push(proxyId);
    proxyId = OPS.affinity.rebindWallet(w, { exclude: tried });
  }
  warnOnce(inst.address, `[代理调度] 可用代理时间窗发证容量已满 (C=${CFG.PROXY_CAPACITY_C}/${Math.round(CFG.PROXY_WINDOW_MS / 1000)}s; 可用代理 ${OPS.pool.usableIds().length}/${OPS.pool.size})，本轮排队等待冷却/轮换，不会在同一 IP 超额发证`, 15000);
  return { allowed: false, reason: 'capacity' };
}

function recordPermitEvidence(inst, ctx) {
  if (!OPS.attributor || !CFG.PROXY_ATTRIBUTION) return;
  const base = { wallet: inst.address, proxyId: ctx.proxyId || inst.proxyId || null, channel: ctx.channel };
  if (!base.proxyId) return;
  if (ctx.ok) {
    OPS.attributor.record(Object.assign(base, { kind: V9OPS.OUTCOME.SUCCESS }));
    if (OPS.pool) OPS.pool.onSuccess(base.proxyId, ctx.latencyMs != null ? { latencyMs: ctx.latencyMs } : {});
    processAttribution();
    return;
  }
  const cls = V9OPS.classifyPermitError(ctx.error);
  OPS.attributor.record(Object.assign(base, { kind: cls.kind, status: cls.status, code: cls.code, detail: String(ctx.error && ctx.error.message || '').slice(0, 200) }));
  if (cls.kind === V9OPS.OUTCOME.BUSINESS) {
    // v1.13.0: 正常业务/竞态/本地校验结果(轮次变化、许可过期/不匹配、房间无效、已入场、会话过期、登录签名竞态…)
    // —— 永远不是封禁证据：不冷却代理、不换代理、不累计钱包证据、不触发换钱包。
    return;
  }
  if (cls.kind === V9OPS.OUTCOME.NGINX_403) {
    if (OPS.pool) OPS.pool.markBanned(base.proxyId, 'nginx403');
    warn('SYS', `[归因] IP 封禁(高置信度): 代理 ${proxyLabelOf(base.proxyId)} 返回 nginx 裸 403 → 标记 banned 并停用；受影响钱包迁移到新代理`);
    migrateWalletProxy(inst, base.proxyId);
    // v1.14.0 #5: IP 被封 → 立即换 IP (同代理 rotateUrl / 切换代理 / VPN；绝不再用被封 IP 发请求)
    handleIpBan(base.proxyId, { reason: 'nginx403' }).catch(e => warn('SYS', `[换IP] 处理异常: ${formatError(e).slice(0, 120)}`));
  } else if (cls.kind === V9OPS.OUTCOME.CAPTCHA_REQUIRED || cls.kind === V9OPS.OUTCOME.CAPTCHA_FAILED) {
    if (OPS.pool) OPS.pool.onCaptcha(base.proxyId);
    warnOnce('SYS', `[归因] ${cls.kind === V9OPS.OUTCOME.CAPTCHA_REQUIRED ? 'CAPTCHA_REQUIRED' : 'CAPTCHA_FAILED'} → IP 级频控信号: 代理 ${proxyLabelOf(base.proxyId)} 冷却 ${Math.round(CFG.PROXY_COOLDOWN_MS / 1000)}s 并轮换; 不判为钱包封禁, 不废弃钱包 (code=${cls.code || '-'})`, 30000);
    migrateWalletProxy(inst, base.proxyId);
  } else if (cls.kind === V9OPS.OUTCOME.RATE_LIMITED) {
    // v1.13.0: 429/限流 → IP 级限频(冷却 + 轮换代理)，绝不当作钱包证据
    const cool = Math.max(CFG.PROXY_COOLDOWN_MS, 60000);
    if (OPS.pool) OPS.pool.markCooldown(base.proxyId, cool);
    warnOnce('SYS', `[归因] RATE_LIMITED(429/限流) → IP 级限频: 代理 ${proxyLabelOf(base.proxyId)} 冷却 ${Math.round(cool / 1000)}s 并轮换; 不判为钱包封禁 (code=${cls.code || '-'})`, 30000);
    migrateWalletProxy(inst, base.proxyId);
  } else if (cls.kind === V9OPS.OUTCOME.NETWORK || cls.kind === V9OPS.OUTCOME.TRANSIENT) {
    if (OPS.pool) OPS.pool.onFailure(base.proxyId, cls.code || cls.kind);
  } else if (cls.kind === V9OPS.OUTCOME.APP_ERROR || cls.kind === V9OPS.OUTCOME.WALLET_REJECTED) {
    // 应用层拒绝 / 明确的"钱包被拒"类 code: 不立即定罪。换一个干净代理复核:
    //   换代理后恢复 → 支持 IP 侧问题(多钱包同代理失败+干净代理恢复)；多个干净代理仍被拒 → 钱包受限证据。
    if (OPS.pool && OPS.affinity) {
      const cur = base.proxyId;
      const np = migrateWalletProxy(inst, cur);
      if (np) warnOnce(inst.address, `[归因] 应用层拒绝(code=${cls.code || cls.status || '-'}) → 换干净代理复核: ${proxyLabelOf(cur)} → ${proxyLabelOf(np)}`, 30000);
      else warnOnce(inst.address, `[归因] 应用层拒绝(code=${cls.code || cls.status || '-'})，暂无其它可用代理可复核(不据此判钱包封禁)`, 30000);
    }
  }
  processAttribution();
}

/** Evaluate attribution rules over collected evidence and apply high-confidence verdicts only. */
function processAttribution() {
  if (!OPS.attributor || !V9OPS || typeof V9OPS.verdictKey !== 'function') return;
  let res;
  try { res = OPS.attributor.evaluate(); } catch (e) { return; }
  for (const v of res.ipBans || []) {
    const key = V9OPS.verdictKey(v);
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    if (OPS.pool && OPS.pool.get(v.proxyId) && !OPS.pool.get(v.proxyId).banned) OPS.pool.markBanned(v.proxyId, v.reason);
    warn('SYS', `[归因] IP 封禁/限频(高置信度) → 代理 ${proxyLabelOf(v.proxyId)} 标记 banned 并停用; 原因=${v.reason}; 证据=${JSON.stringify(v.evidence)}; 迁移 ${v.wallets.length} 个受影响钱包到新代理`);
    for (const w of v.wallets) {
      const it = instances.find(i => i && i.address.toLowerCase() === w);
      if (it) {
        const np = migrateWalletProxy(it, v.proxyId);
        info(it.address, np ? `[归因] 钱包已迁移到新代理 ${proxyLabelOf(np)}` : '[归因] 暂无可用干净代理，钱包排队等待');
      } else {
        OPS.affinity.releaseWallet(w);
        OPS.affinity.bindWallet(w, { exclude: [v.proxyId] });
      }
    }
    reassessCapacity('proxy-banned');
    // v1.14.0 #5: IP 被封(归因判决) → 立即换 IP: 同代理 rotateUrl 换出口 IP / 切换其它代理 / VPN 重拨
    handleIpBan(v.proxyId, { reason: v.reason }).catch(e => warn('SYS', `[换IP] 处理异常: ${formatError(e).slice(0, 120)}`));
  }
  for (const c of res.captchaCooldowns || []) {
    const key = 'captcha|' + c.proxyId;
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    if (OPS.pool && OPS.pool.get(c.proxyId) && !OPS.pool.get(c.proxyId).banned) OPS.pool.onCaptcha(c.proxyId);
  }
  for (const c of res.rateLimitCooldowns || []) {
    const key = 'rate_limit|' + c.proxyId;
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    if (OPS.pool && OPS.pool.get(c.proxyId) && !OPS.pool.get(c.proxyId).banned) OPS.pool.markCooldown(c.proxyId, Math.max(CFG.PROXY_COOLDOWN_MS, 60000));
  }
  for (const v of res.walletBans || []) {
    const key = V9OPS.verdictKey(v);
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    handleWalletBanVerdict(v).catch(e => warn('SYS', `[归因] 钱包受限处理异常: ${formatError(e)}`));
  }
}

function markWalletRecord(address, patch) {
  try {
    const r = readWalletsPlain();
    if (!r.exists) return false;
    let hit = false;
    for (const w of r.plain.wallets || []) {
      if (String(w.ADDRESS || '').toLowerCase() === String(address || '').toLowerCase()) { Object.assign(w, patch); hit = true; }
    }
    if (hit) writeWalletsPlain(r.plain, { quiet: true });
    return hit;
  } catch (e) { warnOnce('SYS', '更新 wallets.json 记录失败: ' + formatError(e).slice(0, 120), 60000); return false; }
}

async function handleWalletBanVerdict(v) {
  const it = instances.find(i => i && i.address.toLowerCase() === v.wallet);
  warn('SYS', `[归因] 钱包封禁/受限(高置信度) → 钱包 ${v.wallet} 在 ${v.proxies.length} 个干净代理上被拒且其它钱包在同代理正常: 停用/观察旧钱包; 证据=${JSON.stringify(v.evidence)}`);
  if (it) {
    // v1.13.0: 被封禁的钱包只标记为「不可进行游戏」(quarantined)，绝不删除记录/私钥；
    // 标记后立即把该钱包剩余资金(先代币后 BNB，预留 gas)转回它的列表账户(资金账户/归集目标)，
    // 钱包记录保持 STATUS=quarantined，次日不会被重新注资/重新调度。
    it.quarantined = true; it.quarantinedAt = Date.now(); it.quarantineReason = v.reason;
    if (OPS.affinity) OPS.affinity.releaseWallet(v.wallet);
    if (it.conf) { it.conf.STATUS = 'quarantined'; it.conf.QUARANTINE_REASON = v.reason; }
    markWalletRecord(v.wallet, { STATUS: 'quarantined', QUARANTINE_REASON: v.reason, QUARANTINED_AT: new Date().toISOString() });
    info(it.address, '[归因] 旧钱包已停用并标记 quarantined(不可进行游戏；保留私钥与记录、不删除)；把资金转回列表账户');
    try {
      const sr = await sweepAllWallets({ trigger: 'wallet-quarantined', only: [v.wallet], keepStatus: true });
      const rr = sr && Array.isArray(sr.results) ? sr.results[0] : null;
      if (rr && rr.ok) {
        info(it.address, `[归因] 受限钱包资金已转回列表账户 ${rr.target}: ${(rr.swept || []).map(x => x.asset).join(',') || '无余额'}; 钱包保持 quarantined(不可进行游戏)`);
      } else {
        warn('SYS', `[归因] 受限钱包 ${v.wallet} 资金转回未完成(${rr ? rr.status + (rr.error ? ': ' + rr.error : '') : (sr && sr.reason) || 'no-result'})；记录保持 quarantined，将在下次日终归集/手动 core.js sweep 时重试`);
      }
    } catch (e) { warn('SYS', '[归因] 受限钱包资金转回异常: ' + formatError(e)); }
  }
  if (CFG.WALLET_AUTO_CREATE) {
    try {
      // v1.14.0: 优先启用储备账号(实际调用钱包数量保持不变)，储备不足/无资金账户时再直接新建
      let made = null;
      if (CFG.WALLET_RESERVE_COUNT > 0) {
        try { made = await promoteReserveWallet({ reason: 'wallet-banned', replaced: v.wallet }); }
        catch (e) { warn('SYS', '[储备钱包] 启用失败: ' + formatError(e)); }
      }
      if (!made) made = await createAndFundWorkingWallet({ reason: 'wallet-banned', replaced: v.wallet });
      if (!made) warn('SYS', '[归因] 未能启用替代钱包(储备为空且自动创建失败)，请在储备/资金账户补充后重试');
    } catch (e) { warn('SYS', '[新钱包] 自动创建失败: ' + formatError(e)); }
  } else {
    warn('SYS', '[归因] WALLET_AUTO_CREATE=false: 未自动创建新钱包(可在 config.json 开启 WALLET_AUTO_CREATE + WALLET_PARENT_ACCOUNT)');
  }
  reassessCapacity('wallet-quarantined');
}

/**
 * 带代理闸门 + 证据归因的许可申请: 先过 permitGate(每代理滑动窗口容量 C), 再经该代理出口调用 V9 引擎；
 * 成功/失败都记录证据供封禁归因（nginx 403 → IP 封禁；CAPTCHA → IP 冷却；应用层拒绝 → 多代理证据才判钱包）。
 */
async function acquirePermitViaOps(inst, { profile = 'v9', room, expectedRound, tag = '' } = {}) {
  if (!initV9Engine()) return { ok: false, error: new Error('V9/FStar 许可引擎未加载') };
  const gate = permitGate(inst);
  if (!gate.allowed) return { ok: false, queued: true, reason: gate.reason };
  const t0 = Date.now();
  try {
    const proxyObj = gate.proxyId && OPS.pool ? OPS.pool.get(gate.proxyId) : null;
    // v1.13.0: 把代理对象(含 id/label/url)交给 V9 引擎 —— 浏览器(受管 Chrome)与 Node 传输都经同一代理出口；
    // 默认不再允许回退直连(旧版 proxyUrl-only 会在浏览器路径上悄悄跳过代理直接用本机 IP)。
    const raw = await V9ENGINE.acquirePermit({
      profile, address: inst.address, privateKey: inst.pk, room, expectedRound: String(expectedRound),
      proxy: proxyObj ? { id: gate.proxyId, url: proxyObj.url, label: proxyObj.label } : null,
      proxyStrict: CFG.PROXY_STRICT, proxyFallbackDirect: CFG.PROXY_FALLBACK_DIRECT === true,
    });
    recordPermitEvidence(inst, { proxyId: gate.proxyId, channel: profile, ok: true, latencyMs: Date.now() - t0 });
    return { ok: true, permit: raw && raw.permit, signature: raw && raw.signature, proxyId: gate.proxyId };
  } catch (e) {
    recordPermitEvidence(inst, { proxyId: gate.proxyId, channel: profile, ok: false, error: e });
    // v1.14.0 #5: 直连(没有代理池出口)时检测到 IP 被封 → 立即通过本机 VPN/重拨命令换 IP；代理路径由 recordPermitEvidence→handleIpBan 处理
    try {
      if (!gate.proxyId && V9OPS && typeof V9OPS.classifyPermitError === 'function') {
        const cls = V9OPS.classifyPermitError(e);
        if (cls && cls.kind === V9OPS.OUTCOME.NGINX_403) { handleDirectIpBan({ reason: 'nginx403' }).catch(() => { }); }
      }
    } catch (x) { }
    return { ok: false, error: e, proxyId: gate.proxyId };
  }
}

/** 由 wallets.json 记录构造运行时实例（主循环与自动创建的新钱包共用）。 */
function buildInstance(w) {
  // v1.13.0 (2.txt): 钱包角色 —— 列表账号(资金账户)只出资不参与游戏；游戏钱包(脚本生成)才入场
  const role = walletRoleOf(w);
  const st = String(w.STATUS || '').toLowerCase();
  const reserve = isReserveWalletRecord(w);
  // v1.14.0: 官方每日限制标记(只标记当天；到期时间已过则不再生效，由 clearExpiredDailyLimits 清理记录)
  let dailyLimited = null;
  if (w.DAILY_LIMITED === true || st === 'daily_limited' || w.DAILY_LIMITED_UNTIL) {
    const untilMs = Date.parse(String(w.DAILY_LIMITED_UNTIL || '')) || 0;
    const day = String(w.DAILY_LIMITED_DAY || '');
    if ((untilMs && Date.now() < untilMs) || (!untilMs && day && day === cstDayKey(Date.now()))) {
      dailyLimited = { scopes: parseDailyLimitedScopes(w), until: untilMs || nextCstMidnightMs(Date.now()), day, reason: w.DAILY_LIMITED_REASON || null };
    }
  }
  const inst = {
    conf: w, pk: w.pk, address: w.wallet.address, wallet: null, provider: null, queue: null, usdt: null,
    referrer: w.REFERRER,
    role, canPlay: role === 'game' && !reserve, reserve,
    dailyLimited,
    minerActive: w.MINER_ACTIVE === true,
    minerProtectedUntil: Date.parse(w.MINER_UNTIL || '') || 0,
    fundedBy: String(w.FUNDED_BY || w.SOURCE || '').trim() || null,
    // 日终归集后(STATUS=swept/empty)的游戏钱包，在次日重新注资前不参与入场；隔离(quarantined)的钱包重启后也不再入场
    swept: role === 'game' && (st === 'swept' || st === 'empty'),
    quarantined: st === 'quarantined',
    quarantinedAt: st === 'quarantined' ? (Date.parse(w.QUARANTINED_AT || '') || Date.now()) : 0,
    quarantineReason: st === 'quarantined' ? (w.QUARANTINE_REASON || null) : null,
    min: num(w.SNIPE_MIN_COUNT, CFG.SNIPE_MIN_COUNT),
    max: num(w.SNIPE_MAX_COUNT, CFG.SNIPE_MAX_COUNT),
    delayMs: num(w.SNIPE_DELAY_MS, CFG.SNIPE_DELAY_MS),
    mutex: new (class { constructor() { this.q = Promise.resolve(); } async acquire() { let rel; const next = new Promise(r => rel = r); const prev = this.q; this.q = this.q.then(() => next); await prev; return rel; } })(),
    acted: new Set(), fstarActed: new Set(), claimed: new Set(), fstarClaimed: new Set(), nonce: null, busy: false,
    bnbCache: null,
    stats: { sent: 0, failed: 0 }
  };
  const node = mgr.nodeFor(instances.length);
  bind(inst, node ? node.provider : mgr.provider, node);
  return inst;
}

/**
 * 自动创建并添加游戏钱包: 本地生成私钥 → 加密登记 wallets.json(ROLE=game, 记录出资的资金账户 FUNDED_BY/SOURCE) →
 * 由资金账户(列表账号)下发最小运营资金(少量 BNB gas + 必要 USDT 门票 [+ FTS]) → 进入调度。
 * 列表账号只出资；游戏钱包每天打完归集回资金账户，次日由资金账户重新注资。
 */
async function createAndFundWorkingWallet({ reason = 'auto', replaced = null } = {}) {
  if (DRY_RUN) { info('SYS', `[新钱包] DRY-RUN: 跳过创建(${reason})`); return null; }
  const cfgParent = String(CFG.WALLET_PARENT_ACCOUNT || '').trim();
  // v1.13.0 (2.txt): 游戏钱包的资金只能来自资金账户(列表账号)；资金账户本身永不入场
  const funderInst = await pickFunderInstance();
  if (!funderInst) {
    warn('SYS', `[新钱包] 未找到可用的资金账户(列表账号)${/^0x[a-fA-F0-9]{40}$/.test(cfgParent) && cfgParent ? '（WALLET_PARENT_ACCOUNT=' + cfgParent + ' 不在当前钱包列表中）' : ''}，无法创建并下发游戏钱包；请先在 wallets.json/向导添加列表账号`);
    return null;
  }
  const wl = ethers.Wallet.createRandom();
  const rec = {
    PRIVATE_KEY: wl.privateKey.replace(/^0x/, ''), ADDRESS: wl.address, REFERRER: funderInst.referrer || ZERO_ADDR,
    ROLE: 'game', SOURCE: funderInst.address, FUNDED_BY: funderInst.address,
    ORIGIN: 'auto-created', MANAGED: true, ENABLED: true, CREATED_AT: new Date().toISOString(),
    REASON: String(reason).slice(0, 80), STATUS: 'active',
  };
  if (replaced) rec.REPLACED = replaced;
  const r = readWalletsPlain();
  if (r.plain.wallets.some(x => String(x.ADDRESS || '').toLowerCase() === wl.address.toLowerCase())) throw new Error('新钱包地址冲突');
  r.plain.wallets.push(rec);
  writeWalletsPlain(r.plain, { quiet: true });
  OPS.pkByAddr.set(wl.address.toLowerCase(), wl.privateKey);
  ok('SYS', `[新钱包] 已创建并加密登记: ${wl.address} (来源资金账户 ${funderInst.address}; 原因 ${reason}); 私钥不落日志`);
  if (CFG.WALLET_AUTO_FUND) {
    try {
      const fr = await withTransferLock(wl.address, 'fund', () => sendInitialFunds(funderInst, wl.address, { reason }));
      if (fr && fr.busy) warn('SYS', '[新钱包] 该地址正在其它资金操作中，跳过本次下发');
    } catch (e) { warn('SYS', '[新钱包] 下发运营资金异常: ' + formatError(e)); }
  }
  // v1.14.0 #4: 记录注资时间(用于每日转出判定: 第一天未转出 → 第二天空闲补转出)
  rec.LAST_FUNDED_AT = new Date().toISOString();
  rec.FUND_DAY = cstDayKey(Date.now());
  rec.LAST_FUNDED_BY = funderInst.address;
  try { writeWalletsPlain(r.plain, { quiet: true }); } catch (e) { }
  const w = Object.assign({}, rec, { pk: wl.privateKey, wallet: wl });
  const inst = buildInstance(w);
  instances.push(inst);
  const np = OPS.affinity ? OPS.affinity.bindWallet(wl.address) : null;
  inst.proxyId = np;
  applyProxyAffinity(inst);
  startGapFixer(inst);
  claimLoop(inst); if (CFG.FSTAR_ENABLED) fstarClaimLoop(inst); if (CFG.MINER_ENABLED) minerLoop(inst); if (CFG.MINING_CLAIM) miningClaimLoop(inst);
  ok(inst.address, `[新钱包] 已进入调度${np ? ' → 代理 ' + proxyLabelOf(np) : ''}`);
  reassessCapacity('wallet-added');
  return inst;
}

// ---- 日终资金归集 ----
function sweepTokenAddress(token) {
  const t = String(token || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(t)) return t;
  const up = t.toUpperCase();
  if (up === 'USDT') return CFG.USDT_ADDR;
  if (up === 'FTS') return CFG.FSTAR_FTS_ADDR;
  if (up === 'FSTAR') return CFG.FSTAR_TOKEN_ADDR;
  return null;
}
function sweepDustWeiMap() {
  const out = {};
  for (const [k, v] of Object.entries(CFG.SWEEP_DUST || {})) {
    try { out[String(k).toUpperCase()] = (v === null || v === undefined || v === '') ? 0n : ethers.parseUnits(String(v), 18); } catch (e) { /* ignore bad dust value */ }
  }
  if (!out.BNB) out.BNB = ethers.parseUnits('0.0001', 18);
  return out;
}
function isManagedWorkingWallet(w, protectedSet) {
  if (!w || !/^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) return false;
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) return false;
  const addr = String(w.ADDRESS).toLowerCase();
  if (protectedSet && protectedSet.has(addr)) return false;
  if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main' || w.PROTECTED === true) return false;
  if (isReserveWalletRecord(w)) return false;   // v1.14.0: 储备账号(ENABLED=false / STATUS=reserve)不参与任何调用/归集
  // 游戏钱包(脚本生成并添加)都归集；用户添加的列表账号(资金账户)永不归集
  return w.MANAGED === true || w.ORIGIN === 'auto-created' || w.SWEEPABLE === true || w.ROLE === 'game';
}
/** 归集目标: SWEEP_ACCOUNT(全局指定) → 该游戏钱包的出资账户(FUNDED_BY/SOURCE) → WALLET_PARENT_ACCOUNT(母账户) */
function sweepTargetFor(w) {
  const pick = a => { const s = String(a || '').trim(); return /^0x[a-fA-F0-9]{40}$/.test(s) ? ethers.getAddress(s.toLowerCase()) : ''; };
  return pick(CFG.SWEEP_ACCOUNT) || pick(w && (w.FUNDED_BY || w.SOURCE)) || pick(CFG.WALLET_PARENT_ACCOUNT) || '';
}
function makeSweepChain() {
  const erc20 = new ethers.Interface(FSTAR_ERC20_ABI);
  const providerForSend = () => mgr.provider || new ethers.JsonRpcProvider(CFG.HTTP_POOL[0], CFG.CHAIN_ID, PROVIDER_OPTS);
  const sendVia = async ({ pk, to, data, value, gasLimit }) => {
    const wallet = new ethers.Wallet(pk, providerForSend());
    const fee = await buildFeeParams(1);
    // 注意: 用原始 p.send('eth_getTransactionCount') 绕过 ethers v6 的 250ms 同请求缓存(#performCache)，
    // 否则连续多笔归集(USDT→FTS→FSTAR→BNB, 间隔 <250ms)会读到同一个旧 nonce 而报 nonce has already been used。
    const nonce = Number(await mgr.rpc(p => p.send('eth_getTransactionCount', [wallet.address, 'pending'])));
    const tx = await withTimeout(wallet.sendTransaction(Object.assign({ to, data, value, gasLimit, nonce }, fee.tx)), 30000, 'sweep-send');
    return tx.hash;
  };
  const pkOf = (from) => OPS.pkByAddr.get(String(from || '').toLowerCase());
  // 归集链上读全部走原始 p.send：绕过 ethers v6 的 250ms 同请求缓存(#performCache)。
  // 归集交易间隔很短(<250ms)，用 ethers 封装读会拿到发送前的旧余额/旧 nonce，导致
  // "nonce has already been used" 或回执后余额核验读到旧值(state-not-verified) 的假失败。
  const rawCall = async (to, data) => mgr.rpc(p => p.send('eth_call', [{ to, data }, 'latest']));
  return {
    pollMs: 300, receiptTimeoutMs: Math.min(CFG.TX_WAIT_MS, 30000), retryDelayMs: 150,
    async getNativeBalance(addr) { return BigInt(await mgr.rpc(p => p.send('eth_getBalance', [addr, 'latest']))); },
    async getTokenBalance(token, addr) {
      const ta = sweepTokenAddress(token);
      if (!ta) throw new Error('未知代币: ' + token);
      const res = await rawCall(ta, erc20.encodeFunctionData('balanceOf', [addr]));
      return BigInt(erc20.decodeFunctionResult('balanceOf', res)[0]);
    },
    async getGasPrice() { const fee = await buildFeeParams(1); return BigInt(fee.gasPrice); },
    async sendNative({ from, to, value, gasLimit }) {
      const pk = pkOf(from); if (!pk) throw new Error('缺少该钱包私钥');
      return sendVia({ pk, to, data: '0x', value, gasLimit });
    },
    async sendToken({ token, from, to, amount, gasLimit }) {
      const pk = pkOf(from); if (!pk) throw new Error('缺少该钱包私钥');
      const ta = sweepTokenAddress(token); if (!ta) throw new Error('未知代币: ' + token);
      return sendVia({ pk, to: ta, data: erc20.encodeFunctionData('transfer', [to, amount]), value: 0n, gasLimit });
    },
    async getReceipt(hash) { try { const r = await mgr.rpc(p => p.send('eth_getTransactionReceipt', [hash])); return r || null; } catch (e) { return null; } },
    async getTransaction(hash) { try { const t = await mgr.rpc(p => p.send('eth_getTransactionByHash', [hash])); return t || null; } catch (e) { return null; } },
    async waitReceipt(hash) {
      const deadline = Date.now() + Math.min(CFG.TX_WAIT_MS, 30000);
      for (;;) {
        const r = await this.getReceipt(hash);
        if (r) return r;
        if (Date.now() >= deadline) return null;
        await sleep(300);
      }
    },
    async failover(reason) { warnOnce('SYS', `[归集] 换节点重试(原因 ${reason})`, 5000); await mgr.rotate(); },
  };
}

/**
 * v1.13.0 归集前 gas 预补: 游戏钱包还持有代币(USDT/FTS/FSTAR)但 BNB 不够付「代币归集 + 最后 BNB 归集」的 gas 时，
 * 由归集目标(列表账户/资金账户；需在本机钱包列表里有私钥)先补一小笔 BNB —— 只补到 1.5×所需 gas(多出的部分会随 BNB 归集一起回到列表账户)，
 * 避免代币因为没 gas 卡在游戏钱包里转不回列表账户。
 */
async function topUpSweepGas(chain, walletAddr, targetAddr, tokens, bufferPct, dustMap) {
  let gasPrice = 0n;
  try { gasPrice = BigInt(await chain.getGasPrice()); } catch (e) { return { ok: false, reason: 'gasprice' }; }
  if (gasPrice <= 0n) return { ok: false, reason: 'gasprice' };
  const buf = BigInt(bufferPct || 130);
  let tokenCount = 0;
  for (const t of tokens) {
    let bal = 0n;
    try { bal = BigInt(await chain.getTokenBalance(t, walletAddr)); } catch (e) { continue; }
    const dust = dustMap[t] || 0n;
    if (bal > 0n && !(dust > 0n && bal <= dust)) tokenCount++;
  }
  if (!tokenCount) return { ok: true, topped: false };
  let native = 0n;
  try { native = BigInt(await chain.getNativeBalance(walletAddr)); } catch (e) { return { ok: false, reason: 'balance' }; }
  // 预留: 每个代币 65000 gas + 最后原生 BNB 转账 21000 gas，各按 bufferPct 上浮
  const need = ((65000n * BigInt(tokenCount) + 21000n) * gasPrice * buf) / 100n;
  if (native >= need) return { ok: true, topped: false };
  const short = need + need / 2n - native;   // 补到 1.5×need
  if (short <= 0n) return { ok: true, topped: false };
  const tLow = String(targetAddr).toLowerCase();
  const funderInst = instances.find(i => i && i.address.toLowerCase() === tLow);
  if (!funderInst && !OPS.pkByAddr.has(tLow)) {
    warnOnce('SYS', `[归集] ${walletAddr} 有代币但 BNB 不够付归集 gas(差 ${ethers.formatEther(short)} BNB)，归集目标 ${targetAddr} 不在本机钱包列表中，无法预补 gas`, 300000);
    return { ok: false, reason: 'no-funder-key' };
  }
  try {
    if (funderInst) {
      // 运行模式: 走资金账户实例的 nonce 锁/预检/确认流程(与它给游戏钱包下发资金同一套)
      const r = await sendTxResult(funderInst, { label: `[归集] 预补 gas ${ethers.formatEther(short)} BNB → ${walletAddr.slice(0, 10)}… (游戏钱包有代币但缺归集 gas)`, native: true, to: walletAddr, value: short });
      if (!r.ok) throw new Error(r.failure || 'send-failed');
    } else {
      const hash = await chain.sendNative({ from: targetAddr, to: walletAddr, value: short, gasLimit: 21000n });
      const rc = await chain.waitReceipt(hash);
      if (!rc || Number(rc.status) !== 1) throw new Error('预补 gas 交易未成功: ' + hash);
    }
    info('SYS', `[归集] 预补 gas: 列表账户 ${targetAddr} → 游戏钱包 ${walletAddr} ${ethers.formatEther(short)} BNB (钱包有 ${tokenCount} 种代币但 BNB 不够付归集 gas，先补足以保证代币能转回列表账户；多余部分随 BNB 归集回到列表账户)`);
    return { ok: true, topped: true, amount: short };
  } catch (e) {
    warn('SYS', `[归集] 预补 gas 失败(${walletAddr}): ${formatError(e).slice(0, 140)}；仍尝试归集`);
    return { ok: false, reason: 'send-failed' };
  }
}

/**
 * 日终归集: 把脚本创建/轮换出的游戏钱包剩余资产全部转回列表账户（先代币，后 BNB，预留 gas）。
 * v1.13.0: 每个游戏钱包的目标 = SWEEP_ACCOUNT(全局指定) → 它自己的出资账户(FUNDED_BY/SOURCE) → WALLET_PARENT_ACCOUNT。
 *   only: 只归集指定地址(如被封禁的 quarantined 钱包)；keepStatus: 不把记录改成 swept/empty(quarantined 记录始终保留隔离状态)。
 *   归集前若钱包有代币但 BNB 不够付归集 gas，会先由列表账户预补少量 gas，保证代币能转回。
 */
async function sweepAllWallets({ trigger = 'manual', only = null, keepStatus = false } = {}) {
  if (!V9OPS || typeof V9OPS.runWalletSweep !== 'function') { warn('SYS', '[归集] 归集模块未加载，放弃'); return { ok: false, results: [], reason: 'ops-missing' }; }
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { warn('SYS', '[归集] 读取 wallets.json 失败: ' + e.message); return { ok: false, results: [], reason: 'wallets-unreadable' }; }
  const all = plain.wallets || [];
  const onlySet = Array.isArray(only) && only.length ? new Set(only.map(a => String(a || '').toLowerCase())) : null;
  const globalTarget = /^0x[a-fA-F0-9]{40}$/.test(String(CFG.SWEEP_ACCOUNT || '').trim()) ? ethers.getAddress(String(CFG.SWEEP_ACCOUNT).trim().toLowerCase()) : '';
  // 受保护账户 = 归集目标 + 母账户 + 白名单 + 所有列表/资金账户(钱包记录里非游戏钱包的都是资金账户，其资产永不被归集)
  const protectedAddrs = [globalTarget, CFG.SWEEP_ACCOUNT, CFG.WALLET_PARENT_ACCOUNT, ...(CFG.SWEEP_WHITELIST || [])].filter(a => /^0x[a-fA-F0-9]{40}$/.test(String(a || '')));
  const protSet = new Set(protectedAddrs.map(a => a.toLowerCase()));
  for (const w of all) if (w && (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main' || w.PROTECTED === true)) protSet.add(String(w.ADDRESS || '').toLowerCase());
  for (const w of all) if (w && !isGameWalletRecord(w) && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) protSet.add(String(w.ADDRESS).toLowerCase());
  const whitelist = (CFG.SWEEP_WHITELIST || []).map(String).filter(Boolean);
  const working = all.filter(w => isManagedWorkingWallet(w, protSet) && (!onlySet || onlySet.has(String(w.ADDRESS || '').toLowerCase())));
  const targets = [...new Set(working.map(w => sweepTargetFor(w)).filter(Boolean))];
  const targetDesc = targets.length === 1 ? targets[0] : (targets.length > 1 ? `各游戏钱包的出资账户(${targets.length} 个)` : (globalTarget || String(CFG.WALLET_PARENT_ACCOUNT || '').trim() || '(未配置)'));
  info('SYS', `[归集] 触发=${trigger} 目标=${targetDesc} 工作钱包=${working.length} 个; 受保护账户(列表/母账户/主账户)=${protSet.size} 个: 其资产永不被归集`);
  if (!working.length) return { ok: true, results: [] };
  if (!targets.length) { warn('SYS', '[归集] 未配置 SWEEP_ACCOUNT / WALLET_PARENT_ACCOUNT，且游戏钱包记录里没有出资账户(FUNDED_BY/SOURCE)，已放弃归集'); return { ok: false, results: [], reason: 'no-target' }; }
  for (const w of all) if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
    OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
  }
  const chain = makeSweepChain();
  const dust = sweepDustWeiMap();
  const nativeDust = dust.BNB || 0n;
  const results = [];
  const markPendingSweep = (w, err) => {
    if (!w) return;
    w.PENDING_SWEEP = true;
    if (!w.PENDING_SWEEP_SINCE) w.PENDING_SWEEP_SINCE = new Date().toISOString();
    w.SWEEP_FAILED_AT = new Date().toISOString();
    w.SWEEP_LAST_ERROR = String(err || '').slice(0, 200);
    w.PENDING_SWEEP_DAY = cstDayKey(Date.now());
    w.SWEEP_ATTEMPTS = (w.SWEEP_ATTEMPTS || 0) + 1;
  };
  for (const w of working) {
    const addr = ethers.getAddress(String(w.ADDRESS).toLowerCase());
    const rec = all.find(x => String(x.ADDRESS || '').toLowerCase() === addr.toLowerCase());
    // v1.14.0 #4: 转入/转出互斥 — 该钱包正在转入(资金账户补款/注资)或其它资金操作时，暂缓转出，避免转入/转出冲突
    const addrKey = addr.toLowerCase();
    const held = transferLockHeld(addrKey);
    if (held && held.kind !== 'sweep') {
      warnOnce('SYS', `[归集] 钱包 ${addr} 正在转入/其它资金操作(${held.kind}) → 暂缓转出(避免与转入冲突)，待空闲后重试`, 60000);
      markPendingSweep(rec, 'transfer-busy:' + held.kind);
      results.push({ address: addr, ok: false, status: 'transfer-busy', target: sweepTargetFor(w) });
      continue;
    }
    const lockEntry = held ? null : { kind: 'sweep', at: Date.now() };
    if (lockEntry) OPS.transferBusy.set(addrKey, lockEntry);
    try {
      const target = sweepTargetFor(w);
      if (!target) { warn('SYS', `[归集] ${addr} 没有归集目标(未配置 SWEEP_ACCOUNT/WALLET_PARENT_ACCOUNT 且无 FUNDED_BY/SOURCE)，跳过`); markPendingSweep(rec, 'no-target'); results.push({ address: addr, ok: false, status: 'no-target' }); continue; }
      // 每个钱包的归集白名单: 全局白名单(若非空) + 它自己的出资账户(来自 wallets.json 的受保护资金账户)
      const funder = String(w.FUNDED_BY || w.SOURCE || '').trim();
      const wl = (whitelist.length && /^0x[a-fA-F0-9]{40}$/.test(funder) && target.toLowerCase() === funder.toLowerCase() && !whitelist.some(x => String(x).toLowerCase() === funder.toLowerCase())) ? [...whitelist, funder] : whitelist;
      const safety = V9OPS.sweepSafety({ wallet: addr, target, whitelist: wl, protectedAddresses: [...protSet] });
      if (!safety.ok) { warn('SYS', `[归集] 拒绝 ${addr}: ${safety.code} ${safety.message || ''}`); markPendingSweep(rec, safety.code); results.push({ address: addr, ok: false, status: 'refused', reason: safety.code }); continue; }
      if (!OPS.pkByAddr.has(addr.toLowerCase())) { warn('SYS', `[归集] 缺少 ${addr} 的私钥，跳过`); markPendingSweep(rec, 'no-key'); results.push({ address: addr, ok: false, status: 'no-key' }); continue; }
      if (rec) rec.SWEEP_ATTEMPTED_AT = new Date().toISOString();
      // v1.13.0: 归集前 gas 预补 — 钱包还有代币但 BNB 不够付归集 gas 时，先由列表账户补一小笔 gas，保证代币能转回(不留在游戏钱包里)
      try { await topUpSweepGas(chain, addr, target, CFG.SWEEP_TOKENS.map(s => String(s).toUpperCase()), CFG.SWEEP_GAS_RESERVE_PCT, dust); }
      catch (e) { warnOnce('SYS', `[归集] 预补 gas 检查异常: ${formatError(e).slice(0, 120)}`, 60000); }
      let res;
      try {
        res = await V9OPS.runWalletSweep({
          wallet: addr, target, chain,
          tokens: CFG.SWEEP_TOKENS.map(s => String(s).toUpperCase()),
          whitelist: wl, protectedAddresses: [...protSet], dustWei: dust, nativeDustWei: nativeDust,
          bufferPct: CFG.SWEEP_GAS_RESERVE_PCT,
          onEvent: (ev, d) => {
            if (ev === 'swept') info(addr, `[归集] ${d.asset} 已归集 ${d.amount} → ${target} tx=${d.hash}`);
            else if (ev === 'skipped') info(addr, `[归集] 跳过 ${d.asset}: ${d.reason}`);
            else if (ev === 'failed' || ev === 'refused') warn(addr, `[归集] ${d.asset || ''} ${ev}: ${d.error || d.code || ''}`);
            else if (ev === 'send-failed') warn(addr, `[归集] ${d.asset || ''} 发送失败(第 ${d.attempt} 次): ${d.error || ''} → 换节点重试`);
          },
        });
      } catch (e) { res = { ok: false, status: 'failed', error: String(e && e.message || e), swept: [], skipped: [] }; }
      results.push({ address: addr, ok: res.ok, status: res.status, swept: res.swept || [], skipped: res.skipped || [], error: res.error || res.reason || null, target });
      if (res.ok) {
        const inst = instances.find(i => i && i.address.toLowerCase() === addr.toLowerCase());
        // 已隔离(quarantined)的钱包: 资金照常转回列表账户，但记录保持 STATUS=quarantined(不可进行游戏、次日不会被重新注资)
        const quarantined = keepStatus || (rec && String(rec.STATUS || '').toLowerCase() === 'quarantined') || !!(inst && inst.quarantined);
        const sweptAt = new Date().toISOString();
        if (rec) {
          if (!quarantined) rec.STATUS = res.status === 'swept' ? 'swept' : 'empty';
          rec.SWEPT_AT = sweptAt; rec.LAST_SWEEP_AT = sweptAt; rec.SWEEP_DAY = cstDayKey(Date.now());
          rec.SWEEP_TRIGGER = trigger; rec.SWEEP_TARGET = target;
          rec.PENDING_SWEEP = false; rec.SWEEP_ATTEMPTS = 0;
          delete rec.PENDING_SWEEP_SINCE; delete rec.SWEEP_FAILED_AT; delete rec.SWEEP_LAST_ERROR; delete rec.PENDING_SWEEP_DAY; delete rec.SWEEP_LAST_ERROR;
          if (quarantined) rec.QUARANTINE_SWEEP_AT = sweptAt;
          if (!quarantined && (rec.DAILY_LIMITED || String(rec.STATUS || '').toLowerCase() === 'daily_limited' || rec.DAILY_LIMITED_UNTIL)) {
            // 归集后状态为 swept/empty；保留每日限制历史时间，清除当日标记(转出完成后该标记不再影响判定)
            rec.DAILY_LIMIT_LAST_MARK_AT = rec.DAILY_LIMITED_AT || rec.DAILY_LIMIT_LAST_MARK_AT || null;
            rec.DAILY_LIMIT_LAST_REASON = rec.DAILY_LIMITED_REASON || rec.DAILY_LIMIT_LAST_REASON || null;
            if (V9OPS && typeof V9OPS.clearDailyLimitFields === 'function') V9OPS.clearDailyLimitFields(rec);
            else { delete rec.DAILY_LIMITED; delete rec.DAILY_LIMITED_SCOPE; delete rec.DAILY_LIMITED_DAY; delete rec.DAILY_LIMITED_UNTIL; delete rec.DAILY_LIMITED_REASON; delete rec.DAILY_LIMITED_AT; delete rec.DAILY_LIMITED_PREV_STATUS; }
          }
        }
        if (inst) {
          if (quarantined) {
            if (inst.conf) { inst.conf.STATUS = 'quarantined'; inst.conf.SWEPT_AT = sweptAt; }
          } else {
            inst.swept = true;
            inst.dailyLimited = null;
            if (inst.conf) { inst.conf.STATUS = rec ? rec.STATUS : inst.conf.STATUS; inst.conf.SWEPT_AT = sweptAt; inst.conf.SWEEP_DAY = cstDayKey(Date.now()); inst.conf.PENDING_SWEEP = false; }
          }
          if (OPS.affinity) { OPS.affinity.releaseWallet(addr); scheduleSaveBindings(); }
        }
        const desc = `${res.status} 归集 ${(res.swept || []).length} 笔[${(res.swept || []).map(x => x.asset).join(',') || '-'}], 跳过 ${(res.skipped || []).length} 项`;
        if (quarantined) ok(addr, `[归集] 完成: ${desc}; 钱包保持 已隔离(quarantined，不可进行游戏)，资金已转回列表账户 ${target}`);
        else ok(addr, `[归集] 完成: ${desc}; 钱包标记 ${res.status === 'swept' ? '已归集(swept)' : '空(empty)'} 待回收`);
      } else {
        warn(addr, `[归集] 失败: ${res.status} ${res.error || res.reason || ''}`);
        markPendingSweep(rec, res.status + ' ' + (res.error || res.reason || ''));
        warnOnce(addr, `[归集] 已标记待转出(PENDING_SWEEP): ${addr} 本次未转出 → 第二天/空闲时补转出，且完成前暂缓转入(避免转入/转出冲突)`, 120000);
      }
    } finally {
      if (lockEntry && OPS.transferBusy.get(addrKey) === lockEntry) OPS.transferBusy.delete(addrKey);
    }
  }
  try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warn('SYS', '[归集] 更新 wallets.json 失败: ' + e.message); }
  reassessCapacity('wallet-swept');
  const total = results.filter(r => r.ok).reduce((n, r) => n + (r.swept ? r.swept.length : 0), 0);
  ok('SYS', `[归集] 结束(触发=${trigger}): ${results.filter(r => r.ok).length}/${results.length} 个钱包成功, 共 ${total} 笔归集(先代币后 BNB, 已预留 gas)`);
  return { ok: results.every(r => r.ok), results, target: targets.length === 1 ? targets[0] : targets, trigger };
}

/** 归集(swept)→次日重新注资 后: 重新绑定代理出口并持久化 */
function refreshInstanceScheduling(inst) {
  if (!inst) return;
  if (OPS.affinity && OPS.pool && OPS.pool.size) {
    inst.proxyId = OPS.affinity.bindWallet(inst.address);
    applyProxyAffinity(inst);
  }
  scheduleSaveBindings();
}

/**
 * v1.13.0 (2.txt): 次日重新注资 —— 昨日日终归集的游戏钱包(STATUS=swept/empty)在 GAME_WALLET_FUND_TIME(默认 08:50 UTC+8)
 * 由出资的列表账户重新下发 BNB gas + USDT 门票(+ FTS)，随后重新进入调度参与当天游戏。
 * 判定基于记录本身(SWEPT_AT 的 UTC+8 日期 < 今天 且 当前时间 >= 注资时间)：重启/错过整点也不会漏。
 */
async function reactivateSweptGameWallets({ trigger = 'schedule', force = false } = {}) {
  if (DRY_RUN) return { ok: true, reactivated: 0, results: [], remaining: 0 };
  const nowMs = Date.now();
  const todayCst = cstDayKey(nowMs);
  if (!force && cstHHMM(nowMs) < String(CFG.GAME_WALLET_FUND_TIME || '08:50')) return { ok: true, reactivated: 0, remaining: 0, skipped: 'not-yet' };
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { warn('SYS', '[回收注资] 读取 wallets.json 失败: ' + e.message); return { ok: false, reactivated: 0, remaining: 1, reason: 'wallets-unreadable' }; }
  const all = plain.wallets || [];
  const pending = all.filter(w => {
    if (!isGameWalletRecord(w) || isReserveWalletRecord(w) || w.PROTECTED === true || w.ROLE === 'list') return false;
    const st = String(w.STATUS || '').toLowerCase();
    if (st !== 'swept' && st !== 'empty') return false;
    const sweptDay = w.SWEPT_AT ? cstDayKey(Date.parse(w.SWEPT_AT)) : '';
    if (sweptDay && sweptDay >= todayCst) return false;   // 今天刚归集 → 明天再注资
    return true;
  });
  if (!pending.length) return { ok: true, reactivated: 0, remaining: 0 };
  info('SYS', `[回收注资] 触发=${trigger}: 昨日已归集的游戏钱包 ${pending.length} 个 → 由资金账户(列表账号)重新注资(BNB gas + USDT 门票${Number(CFG.WALLET_FUND_FTS) > 0 ? ' + FTS' : ''})，重新进入今日调度`);
  const results = [];
  let reactivated = 0;
  for (const w of pending) {
    const addr = ethers.getAddress(String(w.ADDRESS).toLowerCase());
    const inst = instances.find(i => i && i.address.toLowerCase() === addr.toLowerCase());
    if (!inst) { warn('SYS', `[回收注资] ${addr} 不在当前实例列表中，跳过`); results.push({ address: addr, ok: false, reason: 'no-instance' }); continue; }
    if (inst.quarantined) continue;
    // v1.14.0 #4: 转入/转出互斥 — 钱包有待转出(PENDING_SWEEP)或正在转出/其它资金操作时，暂缓注资(先转出，避免矛盾)
    const rHeld = transferLockHeld(addr);
    if (w.PENDING_SWEEP === true || String(w.STATUS || '').toLowerCase() === 'pending_sweep' || (rHeld && rHeld.kind !== 'fund')) {
      warnOnce('SYS', `[回收注资] ${addr} 存在待转出/其它资金操作(${rHeld ? rHeld.kind : 'pending-sweep'}) → 暂缓注资(先完成转出，避免转入/转出冲突)，保持 swept 状态待下次重试`, 120000);
      results.push({ address: addr, ok: false, reason: 'pending-sweep-or-busy' });
      continue;
    }
    if (!CFG.WALLET_AUTO_FUND) {
      // 没有自动下发资金: 仅把钱包状态恢复为 active(资金由用户自己转)
      w.STATUS = 'active'; w.REACTIVATED_AT = new Date().toISOString(); w.LAST_FUNDED_AT = w.REACTIVATED_AT; w.FUND_DAY = cstDayKey(Date.now());
      if (inst.conf) { inst.conf.STATUS = 'active'; inst.conf.FUND_DAY = w.FUND_DAY; }
      inst.swept = false; inst.nonce = null; inst.bnbCache = null;
      refreshInstanceScheduling(inst);
      reactivated++; results.push({ address: addr, ok: true });
      continue;
    }
    let funder = null;
    try { funder = await resolveFunderFor(inst); } catch (e) { funder = null; }
    if (!funder) { warn('SYS', `[回收注资] ${addr} 没有可用资金账户(列表账号)，无法重新注资，保持 swept 状态`); results.push({ address: addr, ok: false, reason: 'no-funder' }); continue; }
    const shortAddr = addr.slice(0, 10) + '…';
    const fundLock = { kind: 'fund', at: Date.now() };
    OPS.transferBusy.set(addr.toLowerCase(), fundLock);
    try {
    let okAll = true;
    // v1.13.0: 重试时先看钱包现有余额 —— 上次部分成功(如 gas 已到、门票失败)时只补缺的那项，不重复下发(多发也只会多一笔转账，资金不会丢)
    const readBal = async fn => { try { return BigInt(await mgr.rpc(fn, null, inst.node)); } catch (e) { return null; } };
    const bnb = ethers.parseEther(String(CFG.WALLET_FUND_BNB));
    if (bnb > 0n) {
      const curBnb = await readBal(p => p.getBalance(addr));
      if (curBnb !== null && curBnb >= bnb) {
        info(addr, `[回收注资] 钱包已有 ${ethers.formatEther(curBnb)} BNB(≥ ${CFG.WALLET_FUND_BNB})，跳过重复下发 gas`);
      } else {
        const r = await sendTxResult(funder, { label: `[回收注资] 重新下发 gas ${CFG.WALLET_FUND_BNB} BNB → ${shortAddr}`, native: true, to: addr, value: bnb });
        if (!r.ok) { okAll = false; warn(addr, `[回收注资] 下发 gas 失败(${r.failure || 'unknown'})，保持 swept 状态，下次重试`); }
      }
    }
    if (okAll) {
      const usdt = ethers.parseUnits(String(CFG.WALLET_FUND_USDT), 18);
      if (usdt > 0n) {
        const curUsdt = await readBal(p => usdtOf(p).balanceOf(addr));
        if (curUsdt !== null && curUsdt >= usdt) {
          info(addr, `[回收注资] 钱包已有 ${ethers.formatUnits(curUsdt, 18)} USDT(≥ ${CFG.WALLET_FUND_USDT})，跳过重复下发门票`);
        } else {
          const r = await sendTxResult(funder, { label: `[回收注资] 重新下发门票 ${CFG.WALLET_FUND_USDT} USDT → ${shortAddr}`, contract: funder.usdt, method: 'transfer', args: [addr, usdt] });
          if (!r.ok) { okAll = false; warn(addr, `[回收注资] 下发 USDT 失败(${r.failure || 'unknown'})，保持 swept 状态，下次重试`); }
        }
      }
    }
    if (okAll) {
      const ftsFund = Number(CFG.WALLET_FUND_FTS) > 0 ? ethers.parseUnits(String(CFG.WALLET_FUND_FTS), 18) : 0n;
      if (ftsFund > 0n) {
        const curFts = await readBal(p => fstarFtsOf(p).balanceOf(addr));
        if (curFts !== null && curFts >= ftsFund) {
          info(addr, `[回收注资] 钱包已有 ${ethers.formatUnits(curFts, 18)} FTS(≥ ${CFG.WALLET_FUND_FTS})，跳过重复下发门票`);
        } else {
          const r = await sendTxResult(funder, { label: `[回收注资] 重新下发门票 ${CFG.WALLET_FUND_FTS} FTS → ${shortAddr}`, contract: funder.ftsToken, method: 'transfer', args: [addr, ftsFund] });
          if (!r.ok) { okAll = false; warn(addr, `[回收注资] 下发 FTS 失败(${r.failure || 'unknown'})，保持 swept 状态，下次重试`); }
        }
      }
    }
    if (!okAll) { results.push({ address: addr, ok: false }); continue; }
    w.STATUS = 'active'; w.REACTIVATED_AT = new Date().toISOString(); w.LAST_FUNDED_AT = w.REACTIVATED_AT; w.FUND_DAY = cstDayKey(Date.now()); w.LAST_FUNDED_BY = funder.address; w.PENDING_SWEEP = false;
    if (inst.conf) { inst.conf.STATUS = 'active'; inst.conf.LAST_FUNDED_BY = funder.address; inst.conf.FUND_DAY = w.FUND_DAY; inst.conf.PENDING_SWEEP = false; }
    inst.swept = false; inst.nonce = null; inst.bnbCache = null; inst.lastTxFailure = null;
    refreshInstanceScheduling(inst);
    reactivated++;
    results.push({ address: addr, ok: true, funder: funder.address });
    ok(addr, `[回收注资] 已由资金账户 ${funder.address} 重新注资(${CFG.WALLET_FUND_USDT} USDT + ${CFG.WALLET_FUND_BNB} BNB${Number(CFG.WALLET_FUND_FTS) > 0 ? ' + ' + CFG.WALLET_FUND_FTS + ' FTS' : ''})，重新进入今日调度`);
    } finally { if (OPS.transferBusy.get(addr.toLowerCase()) === fundLock) OPS.transferBusy.delete(addr.toLowerCase()); }
  }
  if (reactivated) { try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warn('SYS', '[回收注资] 更新 wallets.json 失败: ' + e.message); } }
  reassessCapacity('wallet-reactivated');
  const remaining = pending.length - reactivated;
  if (reactivated) ok('SYS', `[回收注资] 结束(触发=${trigger}): ${reactivated}/${pending.length} 个游戏钱包已重新注资并恢复调度`);
  return { ok: true, reactivated, results, remaining };
}

async function cmdSweep() {
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[归集] 配置: ' + s));
  autoEncryptWallets();
  try {
    const r = readWalletsPlain();
    for (const w of r.plain.wallets || []) {
      if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
        OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
      }
    }
  } catch (e) { fatal('SYS', '[归集] 读取 wallets.json 失败: ' + e.message); exitFlush(21); return; }
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', '[归集] RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  opsInit();
  await detectEip1559();
  const out = await sweepAllWallets({ trigger: 'manual' });
  try { logStream && logStream.end(); } catch (e) { }
  exitFlush(out.ok ? 0 : 1);
}

function startSweepScheduler() {
  if (MODE !== 'run') return;
  if (CFG.SWEEP_ENABLED) {
    let lastRunDay = '';
    const tick = async () => {
      try {
        const cn = new Date(Date.now() + 8 * 3600 * 1000);
        const hhmm = String(cn.getUTCHours()).padStart(2, '0') + ':' + String(cn.getUTCMinutes()).padStart(2, '0');
        const day = cn.toISOString().slice(0, 10);
        if (hhmm === CFG.SWEEP_TIME && lastRunDay !== day) {
          lastRunDay = day;
          info('SYS', `[归集] 到达每日归集时间 ${CFG.SWEEP_TIME}(UTC+8)，开始日终归集`);
          await sweepAllWallets({ trigger: 'schedule' });
        }
      } catch (e) { warnOnce('SYS', '[归集] 定时器异常: ' + formatError(e), 60000); }
    };
    setInterval(tick, Math.max(1000, CFG.SWEEP_CHECK_MS));
    info('SYS', `[归集] 日终定时归集已开启: 每日 ${CFG.SWEEP_TIME}(UTC+8) → ${CFG.SWEEP_ACCOUNT || '各游戏钱包的出资账户(列表账号)'}（也可随时手动: core.js sweep）`);
  }
  // v1.13.0 (2.txt): 次日重新注资 —— 昨日归集回列表账号的钱，在 GAME_WALLET_FUND_TIME 重新下发给游戏钱包
  if (CFG.SWEEP_ENABLED && CFG.WALLET_AUTO_CREATE && CFG.GAME_WALLET_DAILY_REACTIVATE) {
    let lastFundDay = '';
    const tickFund = async () => {
      try {
        const day = cstDayKey(Date.now());
        if (cstHHMM(Date.now()) < String(CFG.GAME_WALLET_FUND_TIME || '08:50') || lastFundDay === day) return;
        // 注资失败(资金账户余额不足等)时每 10 分钟重试一次，直到成功或当天结束
        if (OPS.fundRetryAt && Date.now() - OPS.fundRetryAt < 600000) return;
        OPS.fundRetryAt = Date.now();
        const r = await reactivateSweptGameWallets({ trigger: 'schedule' });
        if (!r || !r.remaining) lastFundDay = day;
      } catch (e) { warnOnce('SYS', '[回收注资] 定时器异常: ' + formatError(e), 60000); }
    };
    setInterval(tickFund, Math.max(1000, CFG.SWEEP_CHECK_MS));
    info('SYS', `[回收注资] 次日重新注资已开启: 每日 ${CFG.GAME_WALLET_FUND_TIME}(UTC+8) 由资金账户(列表账号)给昨日归集的游戏钱包重新注资 BNB gas + USDT 门票，重新进入当天调度`);
  }
  // ================= v1.14.0 (1.txt): 每日维护定时器 =================
  // #3 每日限制标记到期自动取消(次日 UTC+8 00:00) | #4 隔日未转出 → 空闲补转出 | #3 储备稳定 | #3 安全删除 | #6 矿机扫描
  setTimeout(async () => {
    try { clearExpiredDailyLimits({ trigger: 'startup' }); } catch (e) { }
    try { if (CFG.SWEEP_ENABLED && CFG.SWEEP_IDLE_RETRY) await retryOverdueSweeps({ trigger: 'startup-idle' }); } catch (e) { }
  }, 3000);
  setInterval(() => { try { clearExpiredDailyLimits({ trigger: 'schedule' }); } catch (e) { } }, 30000);
  setInterval(async () => {
    try { if (CFG.SWEEP_ENABLED && CFG.SWEEP_IDLE_RETRY) await retryOverdueSweeps({ trigger: 'idle-tick' }); }
    catch (e) { warnOnce('SYS', '[归集] 隔日补转出定时器异常: ' + formatError(e), 60000); }
  }, Math.max(10000, Number(CFG.SWEEP_RETRY_MS) || 60000));
  if (CFG.WALLET_RESERVE_COUNT > 0) {
    setInterval(() => { ensureReserveWallets('schedule', { quiet: true }).catch(() => { }); }, 300000);
  }
  if (CFG.WALLET_AUTO_DELETE) {
    const tickClean = async () => {
      try { await cleanupSafeWallets({ trigger: 'schedule' }); }
      catch (e) { warnOnce('SYS', '[钱包清理] 定时器异常: ' + formatError(e), 60000); }
    };
    const t0 = setTimeout(tickClean, Math.max(1000, Number(CFG.WALLET_CLEANUP_INITIAL_DELAY_MS) || 60000));
    if (t0 && typeof t0.unref === 'function') t0.unref();
    setInterval(tickClean, Math.max(5000, Number(CFG.WALLET_CLEANUP_MS) || 600000));
  }
  if (CFG.MINER_TRACK) {
    const t1 = setTimeout(() => { runMinerScanAll({ trigger: 'startup' }).catch(() => { }); }, 6000);
    if (t1 && typeof t1.unref === 'function') t1.unref();
    setInterval(() => { runMinerScanAll({ trigger: 'schedule' }).catch(() => { }); }, Math.max(10000, Number(CFG.MINER_SCAN_MS) || 900000));
  }
}

// ---- Gas 统计/告警 ----
function recordTxGas(inst, receipt, label) {
  if (!OPS.gas || !receipt || !V9OPS || typeof V9OPS.evaluateGasAlert !== 'function') return;
  try {
    const gasUsed = BigInt(receipt.gasUsed || 0);
    const price = BigInt(receipt.effectiveGasPrice !== undefined && receipt.effectiveGasPrice !== null ? receipt.effectiveGasPrice : (receipt.gasPrice !== undefined && receipt.gasPrice !== null ? receipt.gasPrice : 0n));
    if (gasUsed <= 0n) return;
    const entry = OPS.gas.record({ address: inst.address, gasUsed, effectiveGasPrice: price });
    saveGasStats();
    const alert = V9OPS.evaluateGasAlert({
      spentTodayWei: entry.walletDay.gasWei, dailyLimitWei: CFG.GAS_DAILY_ALERT_WEI,
      txGasWei: entry.txGasWei, prevAvgTxWei: entry.prevAvgTxWei, spikeFactor: CFG.GAS_SPIKE_FACTOR,
    });
    if (alert.alert) {
      warnOnce(inst.address, `[GAS-ALERT] 异常 gas 消耗(${alert.reasons.join(',')}): 本笔 ${ethers.formatEther(entry.txGasWei)} BNB, 今日该钱包累计 ${ethers.formatEther(entry.walletDay.gasWei)} BNB/${entry.walletDay.txCount} 笔; 日阈值=${CFG.GAS_DAILY_ALERT_WEI > 0n ? ethers.formatEther(CFG.GAS_DAILY_ALERT_WEI) + ' BNB' : '未设'}, 尖峰倍数=${CFG.GAS_SPIKE_FACTOR} | ${label || ''}`, 30000);
    }
  } catch (e) { /* 统计失败不影响业务 */ }
}

// ---- 节点静默失败: 标记/核验/对账 ----
function markNodeSilent(node, kind, detail, label) {
  if (!node) return;
  const id = node.url || node.name || 'node';
  try { if (OPS.silent) OPS.silent.report(id, kind, detail || ''); } catch (e) { }
  try { nodePool.cooldown(node, CFG.SILENT_FAIL_COOLDOWN_MS); } catch (e) { }
  try { markCooldown(id, CFG.SILENT_FAIL_COOLDOWN_MS); } catch (e) { }
  warnOnce('SYS', `[静默失败] 节点 ${String(id).replace('https://', '')} ${kind}: ${String(detail || '').slice(0, 140)} → 记失败/降权并冷却 ${Math.round(CFG.SILENT_FAIL_COOLDOWN_MS / 1000)}s, 切换备用节点 (${label || ''})`, 15000);
}

/** 关键字段读取与第二节点交叉核验（expectedRound/currentRound/todayRounds/enable/余额/allowance/风控等）。 */
function normReadValue(v) {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'bigint') return 'b:' + v.toString();
  if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return typeof v + ':' + String(v);
  if (Array.isArray(v) || (typeof v === 'object' && typeof v.length === 'number')) return '[' + Array.from(v, normReadValue).join(',') + ']';
  if (typeof v === 'object') { try { return JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? 'b:' + x.toString() : x)); } catch (e) { return String(v); } }
  return String(v);
}
async function readConsensus(fn, label, preferred) {
  let usedNode = null;
  const primary = await mgr.rpc((p, node) => { usedNode = node || null; return fn(p, node); }, label, preferred);
  if (!CFG.SILENT_FAIL_DETECT || !V9OPS || !nodePool.enabled) return primary;
  const healthy = nodePool.nodes.filter(n => n.available && n !== usedNode);
  if (!healthy.length) return primary;
  const other = healthy[(OPS.rr = (OPS.rr + 1) % healthy.length)];
  let second;
  try { second = await mgr.rpc(p => fn(p, other), String(label) + ':crosscheck', other); } catch (e) { return primary; }
  if (normReadValue(primary) === normReadValue(second)) return primary;
  // 不一致: 用区块高度判定谁滞后。v1.13.0: 块高差 ≥2 才算真滞后 ——
  // 旧版只要 hA < hB(哪怕只差 1 块)就判"读取滞后静默失败"，而两次读取+两次高度读取之间存在时间差，
  // 恰好跨块(状态在块边界正常变化)时健康节点也会被误判静默失败并轮换 → 假阳性。
  try {
    const hA = usedNode ? Number(await withTimeout(usedNode.provider.getBlockNumber(), 5000, 'hA')) : NaN;
    const hB = await withTimeout(other.provider.getBlockNumber(), 5000, 'hB').then(Number);
    if (Number.isFinite(hA) && Number.isFinite(hB) && hB - hA >= 2) {
      markNodeSilent(usedNode, V9OPS.SILENT_KINDS.STATE_STALE, `${label} 与第二节点不一致且块高落后(${hA} < ${hB})`, label);
      await mgr.rotate();
      return second;
    }
    if (Number.isFinite(hA) && Number.isFinite(hB) && hA - hB >= 2) {
      markNodeSilent(other, V9OPS.SILENT_KINDS.STATE_STALE, `${label} 与主节点不一致且块高落后(${hB} < ${hA})`, label);
      return primary;
    }
  } catch (e) { /* 高度读不到 → 不归因 */ }
  // 块高相同/相差 1: 可能是状态刚在块边界变化 —— 主节点重读一次最新值再比对，一致则无需归因
  try {
    const again = await mgr.rpc(p => fn(p, usedNode), String(label) + ':recheck', usedNode);
    if (normReadValue(again) === normReadValue(second)) return second;
    if (normReadValue(again) !== normReadValue(primary)) return again;
  } catch (e) { /* 重读失败 → 走下方告知 */ }
  warnOnce('SYS', `[静默失败] ${label} 两节点读取不一致且块高相同，无法归因(不封禁、不采信单边): 主=${normReadValue(primary).slice(0, 60)} 次=${normReadValue(second).slice(0, 60)}`, 30000);
  return primary;
}

/** 发出后核验: 回执状态/块号 + 第二节点视角 + nonce 推进。 */
async function verifyTxOnChain(inst, txHash, receipt, nonce, usedNode) {
  if (!CFG.SILENT_FAIL_DETECT || !V9OPS || typeof V9OPS.verifyReceipt !== 'function') return { ok: true, receipt };
  const v = V9OPS.verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: txHash });
  if (!v.ok) return { ok: false, kind: v.kind, detail: v.detail };
  const others = nodePool.enabled ? nodePool.nodes.filter(n => n.available && n !== usedNode) : [];
  if (others.length) {
    const other = others[(OPS.rr = (OPS.rr + 1) % others.length)];
    try {
      // v1.13.0: 第二节点视角要排除"正常的 1 块延迟"。
      // 旧逻辑: 第二节点回执为 null 且 latest nonce <= nonce → 直接判第二节点静默失败(RECEIPT_MISSING)并轮换；
      // 但刚确认的交易在其它节点晚 1 个块才可见是常态 → 健康节点被误判、被冷却，节点池越用越少。
      // 现在: 回执为 null 时重试(短暂等待)；只有第二节点块高【已越过】该交易所在区块(≥ blk+1)且仍无回执、nonce 未推进，才算证据。
      const blk = Number(receipt && receipt.blockNumber || 0);
      let r2 = null, latest = 0, hB = NaN;
      for (let k = 0; k < 4; k++) {
        // 注意: 用原始 p.send 绕过 ethers v6 的 250ms 同请求缓存(#performCache)，否则刚广播后的 nonce 读可能拿到旧值
        r2 = await mgr.rpc(p => p.send('eth_getTransactionReceipt', [txHash]), 'verify-receipt', other);
        if (r2) break;
        latest = Number(await mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'latest']), 'verify-nonce', other));
        if (latest > Number(nonce)) break;
        try { hB = Number(await mgr.rpc(p => p.send('eth_blockNumber', []), 'verify-height', other)); } catch (e) { hB = NaN; }
        if (Number.isFinite(hB) && blk > 0 && hB >= blk + 1 && k >= 1) break;   // 已越过该块(且重试过一次)仍隐藏 → 判定
        await sleep(350);
      }
      if (r2) {
        const v2 = V9OPS.verifyReceipt(r2, { expectedStatus: 1, expectTxHash: txHash });
        if (!v2.ok) return { ok: false, kind: v2.kind, detail: '第二节点回执异常: ' + v2.detail, node: other };
      } else if (!(latest > Number(nonce))) {
        if (Number.isFinite(hB) && blk > 0 && hB < blk + 1) {
          // 第二节点尚未追到该区块 → 属正常延迟，不归因、不轮换
        } else {
          return { ok: false, kind: V9OPS.SILENT_KINDS.RECEIPT_MISSING, detail: '第二节点已越过交易区块仍无回执且 nonce 未推进', node: other };
        }
      }
    } catch (e) { /* 第二节点读失败: 不据此定罪 */ }
  }
  try {
    const latest = Number(await mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'latest']), 'verify-nonce'));
    if (!(latest > Number(nonce))) return { ok: false, kind: V9OPS.SILENT_KINDS.NONCE_NOT_ADVANCED, detail: `latest nonce=${latest} <= ${nonce}` };
  } catch (e) { /* 读失败 → 不阻断 */ }
  return { ok: true, receipt };
}

/** 超时/可疑后按 txHash + pending/latest nonce 对账（决定 confirmed/reverted/pending/dropped/unknown）。 */
async function reconcileAfterConfirmTimeout(inst, txHash, nonce) {
  try {
    return await V9OPS.reconcilePendingTx({
      txHash, nonce,
      getReceipt: (h) => mgr.rpc(p => p.send('eth_getTransactionReceipt', [h])),
      getTransaction: (h) => mgr.rpc(p => p.send('eth_getTransactionByHash', [h])),
      getLatestNonce: () => mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'latest'])).then(Number),
      getPendingNonce: () => mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'pending'])).then(Number),
    });
  } catch (e) { return { status: 'unknown', detail: String(e && e.message || e) }; }
}

/** 轮换后把 opt.contract 刷新为 inst 上绑定的新合约对象（避免重试仍打已冷却的旧节点）。 */
function refreshOptContract(inst, opt) {
  if (!opt || opt.native || !opt.contract || !opt.contract.target) return opt;
  const t = String(opt.contract.target).toLowerCase();
  for (const k of ['queue', 'usdt', 'fstarQueue', 'ftsToken', 'miner', 'mining', 'legacyMining']) {
    const c = inst[k];
    if (c && c.target && String(c.target).toLowerCase() === t) return Object.assign({}, opt, { contract: c });
  }
  return opt;
}

function bind(inst, provider, node) {
  // 多节点分层: 账号专属节点用于写交易(wallet/contract)；单节点模式退回主节点
  if (node) inst.node = node;
  inst.provider = provider;
  inst.wallet = new ethers.Wallet(inst.pk, provider);
  inst.queue = new ethers.Contract(CFG.QUEUE_ADDR, QUEUE_ABI, inst.wallet);
  inst.usdt = new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, inst.wallet);
  inst.fstarQueue = new ethers.Contract(CFG.FSTAR_QUEUE_ADDR, FSTAR_QUEUE_ABI, inst.wallet);
  inst.ftsToken = new ethers.Contract(CFG.FSTAR_FTS_ADDR, FSTAR_ERC20_ABI, inst.wallet);
  inst.miner = new ethers.Contract(CFG.MINER_QUEUE_ADDR, QUEUE_ABI, inst.wallet);
  inst.mining = new ethers.Contract(CFG.MINING_VAULT_ADDR, MINING_V8_ABI, inst.wallet);
  inst.legacyMining = new ethers.Contract(CFG.LEGACY_MINING_ADDR, MINING_LEGACY_ABI, inst.wallet);
}

// ---------------- 推荐人解析(v1.11.0 对齐官网 uC()) ----------------
// 官网解析顺序: ① V9 队列 referrerOfV2；② 官方绑定 API /api/game-stats/bindings/user/<地址>；
// ③ 调用方给的兜底推荐人。FStar 门户用 referralAdapter.referrerOf 读同一份链上关系，这里作为链上第二来源。
// 之前脚本只读 ①: 在官网用签名绑定过(V2 绑定)、但链上还没写入的账号会被误判成"无推荐人"。
function _nonZeroAddr(r) {
  const s = String(r || '');
  return (/^0x[a-fA-F0-9]{40}$/.test(s) && s.toLowerCase() !== ZERO_ADDR) ? s : '';
}
async function fetchBindingReferrer(addr) {
  try {
    const url = SITE_ORIGIN + '/api/game-stats/bindings/user/' + encodeURIComponent(addr);
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { } }, 12000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json', 'user-agent': SITE_FETCH_UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' } });
      if (!res.ok) return '';
      const d = await res.json();
      if (d && d.bound && typeof d.referrer === 'string' && /^0x[a-fA-F0-9]{40}$/.test(d.referrer) && d.referrer.toLowerCase() !== addr.toLowerCase()) return d.referrer;
    } finally { clearTimeout(timer); }
  } catch (e) { }
  return '';
}
async function detectReferrerViaRpc(addr, rpcCall) {
  try { const r = _nonZeroAddr(await rpcCall(p => queueOf(p).referrerOfV2(addr))); if (r) return r; } catch (e) { }
  try { const r = _nonZeroAddr(await rpcCall(p => referralAdapterOf(p).referrerOf(addr))); if (r) return r; } catch (e) { }
  return '';
}
// 链上(V9 referrerOfV2 → FStar referralAdapter) → 官网绑定 API；找不到返回 ''。
async function detectReferrerFor(addr, opts = {}) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(String(addr || ''))) return '';
  let r = '';
  if (typeof opts.rpcCall === 'function') {
    r = await detectReferrerViaRpc(addr, opts.rpcCall);
  } else {
    // 向导/管理命令模式: 临时建轻量 provider 依次尝试前几个节点(与运行期节点池同一份 HTTP_POOL)
    const urls = (CFG.HTTP_POOL || []).slice(0, 4);
    for (const u of urls) {
      let p = null;
      try {
        p = opts.ProviderClass ? new opts.ProviderClass(u, CFG.CHAIN_ID, { staticNetwork: true }) : new ethers.JsonRpcProvider(u, CFG.CHAIN_ID, { staticNetwork: true });
        r = await withTimeout(detectReferrerViaRpc(addr, fn => fn(p)), 9000, 'referrer');
      } catch (e) { r = ''; }
      try { if (p && typeof p.destroy === 'function') p.destroy(); } catch (e) { }
      if (r) break;
    }
  }
  if (r) return r;
  return await fetchBindingReferrer(addr);
}
// 推荐人解析: 配置里没填/填 0 时，自动识别已绑定的推荐人(链上 → 官网绑定 API)
async function resolveReferrer(inst) {
  if (inst.referrer && inst.referrer.toLowerCase() !== ZERO_ADDR) return inst.referrer;
  try {
    const r = await detectReferrerFor(inst.address, { rpcCall: fn => mgr.rpc(fn, '推荐人', inst.node) });
    if (r && r.toLowerCase() !== ZERO_ADDR) {
      inst.referrer = r;
      info(inst.address, `推荐人自动识别成功: ${r}（来自链上/官网绑定关系）`);
      return r;
    }
  } catch (e) {
    warnOnce(inst.address, '推荐人自动识别失败(不影响入场): ' + formatError(e).slice(0, 100), 300000);
  }
  inst.referrer = ZERO_ADDR;
  return ZERO_ADDR;
}
mgr.onRotate(p => {
  // 分层模式: 账号已有专属节点，不随主节点轮换整体改绑(否则分层失效)。
  // 只有账号专属节点被冷却/失效时，才重新分配到当前最健康节点。
  if (nodePool.enabled) {
    for (const i of instances) {
      if (!i.node || !i.node.available) {
        const n = nodePool.pick(null);
        bind(i, n.provider, n);
      }
    }
  } else {
    instances.forEach(i => bind(i, p));
  }
});

// ---------------- WebSocket 可用性 ----------------
function ensureWebSocket() {
  // Node 22+ 自带 WebSocket(undici 实现)，但它只有 addEventListener，没有 .on()，
  // 而 ethers 的 WebSocketProvider 依赖 .on('block') -> 会抛 "provider.websocket.on is not a function"。
  // 所以优先注入 ws 模块(有完整 EventEmitter 接口)，失败才退回内置实现。
  try {
    const wsmod = require('ws');
    const WS = wsmod.WebSocket || wsmod;
    if (WS && WS.prototype && typeof WS.prototype.on === 'function') {
      if (globalThis.WebSocket !== WS) {
        globalThis.WebSocket = WS;
        info('SYS', '已注入 ws 模块作为 WebSocket 实现(兼容 ethers)');
      }
      return true;
    }
  } catch (e) { /* 没有 ws 就继续往下走 */ }
  if (typeof globalThis.WebSocket !== 'undefined') {
    warnOnce('SYS', '当前 WebSocket 实现可能不兼容 ethers(缺少 .on)，建议 npm install ws；已用 HTTP 轮询兜底', 300000);
    return true;
  }
  warn('SYS', 'WebSocket 不可用(缺少 ws)，将使用 HTTP 轮询模式兜底。修复: npm install ws');
  return false;
}

// ---------------- 区块流: WS 优先 + 轮询兜底 ----------------
class BlockStream {
  constructor() {
    this.wsOk = false;
    this.wsIndex = 0;
    this.wsBackoff = 3000;
    // 初始化为"现在"，否则首次 watchdog 检查时会把 Date.now()-0 打印成
    // "已 17 亿秒未收到新块"这种吓人的假告警
    this.lastBlockAt = Date.now();
    this.lastHeight = 0;
    this.wsProvider = null;
    this.stopped = false;
    this.ticking = false;
    this.dupSkipped = 0;
    this.tickCount = 0;
    // 去重改用"区块号"，不再用 800ms 时间窗(BSC 出块已降到 0.75s，时间窗会丢块)
    this.seenBlocks = new Set();
    this.blockRetry = new Map();   // 块号 -> 状态读取失败次数
    this.pendingBlocks = [];      // 上一轮没查完时挂起，查完立刻补跑
    this.isReconnecting = false;  // 防止同时连出多条 WebSocket(幽灵连接)
    this.connecting = false;
    this.wsErrAt = 0;
    this.pollFailStreak = 0;
  }
  start() {
    if (ensureWebSocket()) this.connectWs(); else warn('SYS', 'WS 不可用，直接进入轮询模式');
    this.startPolling();
    this.startWatchdog();
  }
  connectWs() {
    if (this.stopped) return;
    // 幽灵连接防护: 同一时刻只允许一条连接流程在跑。
    // 断线时 open/close/error 可能连续触发，无锁会同时开出四五条 WS 挤爆手机网络。
    if (this.connecting) { this.dupSkipped++; return; }
    const url = CFG.WSS_POOL[this.wsIndex % CFG.WSS_POOL.length];
    if (!url) return;
    this.connecting = true;
    let opened = false;
    let provider = null;
    const guard = setTimeout(() => {
      if (!opened) {
        warn('SYS', `WS 连接超时: ${url} -> 换下一个节点`);
        this.connecting = false;
        try { provider && provider.destroy && provider.destroy(); } catch (e) { }
        this.scheduleReconnect();
      }
    }, 12000);
    try {
      provider = new ethers.WebSocketProvider(url, CFG.CHAIN_ID, { staticNetwork: true });
      this.wsProvider = provider;
      provider.websocket.on('open', () => {
        opened = true; clearTimeout(guard);
        this.connecting = false;
        this.wsOk = true; this.wsBackoff = 3000;
        ok('SYS', `WebSocket 已连接: ${url}`);
      });
      provider.websocket.on('close', () => {
        clearTimeout(guard);
        this.connecting = false;
        this.wsOk = false;
        warnOnce('SYS', 'WebSocket 断开，准备重连', 30000);
        this.scheduleReconnect();
      });
      provider.websocket.on('error', (e) => {
        clearTimeout(guard);
        this.connecting = false;
        const m = (e && (e.message || e.type)) || 'unknown';
        warnOnce('SYS', `WebSocket 错误(${url}): ${m}`, 30000);
      });
      // ethers v6 的 JsonRpcApiProvider 会在内部请求失败时 emit('error')。
      // EventEmitter 上如果没有 'error' 监听者，Node 会直接抛 ERR_UNHANDLED_ERROR，
      // 之前只监听了底层 socket 的 error，provider 层的没监听 -> 变成"未捕获异常"。
      provider.on('error', (e) => {
        this.wsErrAt = Date.now();
        this.wsOk = false;
        warnOnce('SYS', `WS provider 异常(将触发重连): ${(e && (e.shortMessage || e.message)) || e}`, 15000);
        this.scheduleReconnect();
      });
      provider.on('block', (bn) => { this.lastBlockAt = Date.now(); this.lastHeight = bn; this.tick(bn, 'ws'); });
    } catch (e) {
      clearTimeout(guard);
      this.connecting = false;
      err('SYS', `WebSocket 初始化失败: ${formatError(e)}`);
      this.scheduleReconnect();
    }
  }
  scheduleReconnect() {
    if (this.stopped) return;
    // 已经在重连流程中就不再排新的，避免重连风暴
    if (this.isReconnecting) return;
    this.isReconnecting = true;
    this.connecting = false;
    try { this.wsProvider && this.wsProvider.destroy && this.wsProvider.destroy(); } catch (e) { }
    this.wsOk = false;
    this.wsIndex++;
    const wait = Math.min(this.wsBackoff, 30000);
    this.wsBackoff = Math.min(this.wsBackoff * 2, 30000);
    info('SYS', `${Math.round(wait / 1000)} 秒后重连 WebSocket (第 ${this.wsIndex} 次)`);
    setTimeout(() => {
      this.isReconnecting = false;
      this.connectWs();
    }, wait);
  }
  startPolling() {
    const loop = async () => {
      while (!this.stopped) {
        try {
          const h = await mgr.rpc(p => withTimeout(p.getBlockNumber(), 8000, 'poll'));
          this.pollFailStreak = 0;
          // 块号变了就交给 tick，去重在 tick 里按块号做(不再靠时间窗判断)
          if (h > this.lastHeight) {
            this.lastHeight = h;
            this.lastBlockAt = Date.now();
            this.tick(h, 'poll');
          }
        } catch (e) {
          this.pollFailStreak++;
          // 连续失败就换节点并放慢轮询，避免 DNS 掉线时每 1.5s 刷一条错误
          if (this.pollFailStreak >= 2) await mgr.rotate();
          const backoff = Math.min(1000 * this.pollFailStreak, 15000);
          errOnce('SYS', '轮询获取区块失败: ' + formatError(e), 60000);
          await sleep(backoff);
        }
        await sleep(CFG.POLL_INTERVAL_MS);
      }
    };
    loop().catch(e => warnOnce('SYS', '轮询循环异常: ' + formatError(e), 60000));
  }
  startWatchdog() {
    setInterval(() => {
      if (this.stopped) return;
      if (Date.now() - this.lastBlockAt > CFG.WS_STALE_MS) {
        warnOnce('SYS', `已 ${Math.round((Date.now() - this.lastBlockAt) / 1000)}s 未收到新块，轮询兜底中` + (this.wsOk ? '，重置 WS' : ''), 30000);
        if (this.wsOk) { this.scheduleReconnect(); }
      }
    }, 10000);
  }
  // 出块处理: 按"区块号"去重 + 忙时挂起补跑
  // 旧实现用 800ms 时间窗去重，BSC 出块已降到 ~0.75s，会直接丢掉约一半的区块；
  // 而且上一轮没查完时新块被直接丢弃。现在改成：没查过的块号排队，查完立刻补跑。
  tick(height, src) {
    const h = Number(height);
    if (!Number.isFinite(h)) return;
    if (this.seenBlocks.has(h)) { this.dupSkipped++; return; }  // 同一个块只处理一次(WS/轮询双通道去重)
    this.seenBlocks.add(h);
    // 控制缓存体积
    if (this.seenBlocks.size > 500) this.seenBlocks = new Set([...this.seenBlocks].slice(-200));

    this.pendingBlocks.push(h);
    if (this.pendingBlocks.length > 50) this.pendingBlocks.splice(0, this.pendingBlocks.length - 50);

    if (this.ticking) return;  // 正在处理，新块排队等下一轮自动补跑
    this.runQueue().catch(e => warnOnce('SYS', '区块处理队列异常: ' + formatError(e), 30000));
  }

  async runQueue() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      while (this.pendingBlocks.length && !this.stopped) {
        // 关键: 只按"最新块号"处理一次，而不是把排队的每个块都完整查一遍。
        // 旧写法逐块处理，每块要 3 房间 × 2 个串行 RTT(≈1s)，再加账号错峰 await 睡眠，
        // 而 BSC 0.75s 出一块 -> 队列永远追不上，实际退化成 2s 一次的状态轮询，
        // 抢单窗口早就过去了(而且每轮 height 都不同，共享缓存完全不命中)。
        const h = Math.max(...this.pendingBlocks);
        this.pendingBlocks.length = 0;
        this.tickCount++;
        let rooms;
        let fstarRooms = null;
        try {
          [rooms, fstarRooms] = await Promise.all([
            getSharedState(h),
            CFG.FSTAR_ENABLED
              ? getFStarSharedState(h).catch(e => { warnOnce('SYS', '读取 FStar 状态失败(不影响 V9): ' + formatError(e).slice(0, 120), 30000); return null; })
              : Promise.resolve(null)
          ]);
        } catch (e) {
          // 关键: 不能把失败当成"这个块处理过了"。tick 里已经 seenBlocks.add(h)，
          // 如果这里直接 continue，WS 和轮询再送同一个块号都会被去重掉，
          // 这个块的抢单窗口就永久丢了。这里退回 seenBlocks 并重排，最多重试 3 次。
          const tries = (this.blockRetry.get(h) || 0) + 1;
          this.blockRetry.set(h, tries);
          if (this.blockRetry.size > 200) {
            // 按块号淘汰(块号单调递增)。不能按插入顺序删 —— 那可能把还在重试中的块
            // 删掉，计数归零后又白送 3 次机会，极端情况下会无限重试
            for (const k of this.blockRetry.keys()) { if (k < h - 200) this.blockRetry.delete(k); }
          }
          if (tries <= 3 && !this.stopped) {
            this.seenBlocks.delete(h);           // 允许同块号再次进入
            this.pendingBlocks.push(h);
            warnOnce('SYS', `读取区块 ${h} 状态失败(第 ${tries} 次)，稍后重试: ${formatError(e).slice(0, 120)}`, 20000);
            await sleep(300 * tries);
          } else {
            errOnce('SYS', `区块 ${h} 连续 ${tries} 次读取失败，放弃该块: ${formatError(e)}`, 30000);
          }
          continue;
        }
        // 账号错峰用 setTimeout，不要 await sleep —— 否则 10 个账号光"睡觉"就 1.2s，
        // 把出块队列直接堵死
        let idx = 0;
        for (const inst of instances) {
          if (!inst || inst.busy) continue;
          if (!inst.canPlay || inst.quarantined || inst.swept) continue;   // 资金账户(列表账号)/已归集待注资/已隔离：不参与入场
          const delay = Math.min(idx * CFG.ACCOUNT_STAGGER_MS, 300);
          idx++;
          const fire = () => snipeWithState(inst, rooms, fstarRooms).catch(e => err(inst.address, '抢单异常: ' + formatError(e)));
          if (delay > 0) setTimeout(fire, delay); else fire();
        }
      }
    } finally {
      this.ticking = false;
      // 收尾时又来新块则再跑一轮，避免遗漏
      if (this.pendingBlocks.length && !this.stopped) this.runQueue().catch(e => warnOnce('SYS', '区块处理队列异常: ' + formatError(e), 30000));
    }
  }
}

// ---------------- 房间标签 ----------------
// 0=10U 1=50U 2=100U(旧房)；v1.13.0 官网新增 3=10U 主房(200席·4中奖)。若链上票价与预设不符，直接显示真实票价
const ROOM_NAMES = { 0: '10U', 1: '50U', 2: '100U', 3: '10U' };
function roomLabel(room, ticketPrice) {
  const preset = ROOM_NAMES[room];
  if (ticketPrice === null || ticketPrice === undefined) return `房间${room}${preset ? '(' + preset + ')' : ''}`;
  const p = Number(ethers.formatUnits(ticketPrice, 18));
  if (!Number.isFinite(p)) return `房间${room}${preset ? '(' + preset + ')' : ''}`;
  return preset && preset !== String(p) + 'U' ? `房间${room}(链上票价${p}U,预设${preset})` : `房间${room}(${p}U)`;
}

// ---------------- 资金与授权 ----------------
// ---------------- 灵活资金决策(多账号互匀 gas / 凑 USDT) ----------------
// 仅在 CFG.FLEX_ENABLED=true 时生效；关闭(默认)时立即返回，行为与现状完全一致。
// 语义限制: 退款/空投只能由资格地址自己领(claim 退给 msg.sender)，脚本无法代领，
// 因此"匀开/凑单"在这里实现为【从富余账号向本账号做真实链上转账】补 gas 或 USDT，
// 转账本身的 gas 由 donor 承担。默认关闭，不开启不产生任何额外请求或交易。
// FLEX 并发安全: 多账号可能同时向同一 donor 要钱，导致 donor 余额被重复计算而超支。
// 用"预留"表记录正在转账中的金额，pickFlexDonor 计算可用余额时扣掉这部分。
const flexReserved = new Map();   // address(lower) -> BigInt
function flexReserve(addr, wei) { const k = addr.toLowerCase(); flexReserved.set(k, (flexReserved.get(k) || 0n) + wei); }
function flexRelease(addr, wei) { const k = addr.toLowerCase(); const v = (flexReserved.get(k) || 0n) - wei; if (v > 0n) flexReserved.set(k, v); else flexReserved.delete(k); }

// 找 donor: 返回 {inst, slack}。slack 已扣除 keep 保留额、本次缺口、以及正在转账中的预留额。
// 严格判断 slack >= shortWei，避免"选了个余额不够的 donor"导致转账失败还白烧 gas。
async function pickFlexDonor(inst, asset, shortWei) {
  const keep = asset === 'bnb'
    ? ethers.parseEther(String(CFG.FLEX_DONOR_KEEP_BNB))
    : asset === 'fts'
      ? ethers.parseUnits(String(CFG.FLEX_DONOR_KEEP_FTS || 0), 18)
      : ethers.parseUnits(String(CFG.FLEX_DONOR_KEEP_USDT), 18);
  let best = null, bestSlack = 0n;
  for (const d of (typeof instances !== 'undefined' ? instances : [])) {
    if (!d || String(d.address).toLowerCase() === String(inst.address).toLowerCase()) continue;
    try {
      const bal = asset === 'bnb'
        ? await mgr.rpc(p => p.getBalance(d.address), null, d.node)
        : asset === 'fts'
          ? await mgr.rpc(p => ftsTokenOf(p).balanceOf(d.address), null, d.node)
          : await mgr.rpc(p => usdtOf(p).balanceOf(d.address), null, d.node);
      const reserved = flexReserved.get(String(d.address).toLowerCase()) || 0n;
      // 可用 = 余额 - 保留额 - 已预留 - 本次缺口(保证 donor 自己还留得下 keep)
      const slack = bal - keep - reserved;
      // 关键: 必须够本次缺口，否则选了也转不出来
      if (slack >= shortWei && slack > bestSlack) { best = d; bestSlack = slack; }
    } catch (e) { /* 该 donor 读失败，跳过 */ }
  }
  return best ? { inst: best, slack: bestSlack } : null;
}
// 转 BNB: 必须显式带 nonce(和 inst.nonce 体系一致)，否则 ethers 自己读可能撞号
async function flexSendNative(fromInst, to, amtWei) {
  const release = await fromInst.mutex.acquire();
  try {
    const fee = await buildFeeParams(1);
    const nonce = fromInst.nonce !== null
      ? fromInst.nonce
      : await mgr.rpc(p => p.getTransactionCount(fromInst.address, 'pending'));
    const tx = await withTimeout(fromInst.wallet.sendTransaction({ to, value: amtWei, nonce, gasLimit: 21000n, ...fee.tx }), 30000, 'flex-bnb');
    fromInst.nonce = nonce + 1;   // 立刻推进本地 nonce，避免后续交易撞号
    info(fromInst.address, `[灵活决策] 转 BNB 给 ${to} 已广播 ${tx.hash} (nonce=${nonce})`);
    try { await withTimeout(tx.wait(1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'flex-bnb-wait'); } catch (e) { }
    return true;
  } catch (e) { warnOnce(fromInst.address, `[灵活决策] 转 BNB 失败: ${formatError(e)}`, 60000); fromInst.nonce = null; return false; }
  finally { release(); }
}
// 节流: 同一账号对同一资产(USDT/BNB) 30 秒内只尝试一次凑钱，避免每轮扫全部 donor + 反复转账。
// 也防止"两个账号互相都缺、互相转来转去"的抖动(转完仍不足时至少等 30s 再试)。
const flexLastTry = new Map();   // key = addr:asset -> ts
function flexThrottled(inst, asset) {
  const k = inst.address + ':' + asset;
  const now = Date.now();
  if (now - (flexLastTry.get(k) || 0) < 30000) return true;
  flexLastTry.set(k, now);
  if (flexLastTry.size > 2000) { const t = now - 300000; for (const [kk, vv] of flexLastTry) if (vv < t) flexLastTry.delete(kk); }
  return false;
}
async function tryFlexTopUp(inst, needUsdtWei, needGasWei, needFtsWei = 0n) {
  if (!CFG.FLEX_ENABLED || DRY_RUN) return;
  const needGas = needGasWei || 0n;
  const needUsdt = needUsdtWei || 0n;
  const needFts = needFtsWei || 0n;
  // 三个方向分别节流: 缺 USDT / 缺 BNB / 缺 FTS 是独立事件
  const allowGas = CFG.FLEX_GAS_POOLING && needGas > 0n && !flexThrottled(inst, 'bnb');
  const allowUsdt = CFG.FLEX_FUND_AGGREGATION && needUsdt > 0n && !flexThrottled(inst, 'usdt');
  const allowFts = CFG.FLEX_FUND_AGGREGATION && needFts > 0n && !flexThrottled(inst, 'fts');
  if (!allowGas && !allowUsdt && !allowFts) return;
  let bnbBal = 0n, usdtBal = 0n, ftsBal = 0n;
  try {
    [bnbBal, usdtBal, ftsBal] = await Promise.all([
      mgr.rpc(p => p.getBalance(inst.address), null, inst.node),
      needUsdt > 0n ? mgr.rpc(p => usdtOf(p).balanceOf(inst.address), null, inst.node) : Promise.resolve(0n),
      needFts > 0n ? mgr.rpc(p => ftsTokenOf(p).balanceOf(inst.address), null, inst.node) : Promise.resolve(0n)
    ]);
  } catch (e) { return; }
  // 1) gas 匀开: 本账号 BNB 不足以发交易 -> 找 BNB 富余的 donor 转入差额
  if (allowGas && bnbBal < needGas) {
    const short = needGas - bnbBal;
    // 转账本身也要 gas: 多要 20% 覆盖 donor 的手续费波动，但不超过 donor 可用额度
    const want = short + short / 5n;
    const donor = await pickFlexDonor(inst, 'bnb', want);
    if (donor) {
      flexReserve(donor.inst.address, want);
      info(inst.address, `[灵活决策] BNB 不足(${ethers.formatEther(bnbBal)})，从 ${donor.inst.address} 匀 ${ethers.formatEther(want)} 作 gas`);
      const okSend = await flexSendNative(donor.inst, inst.address, want);
      flexRelease(donor.inst.address, want);
      if (okSend) {
        // 验证到账: 转完重读，没到账就明确报错(不静默继续)
        try {
          const after = await mgr.rpc(p => p.getBalance(inst.address), null, inst.node);
          if (after <= bnbBal) warnOnce(inst.address, `[灵活决策] BNB 转账后余额未增加(可能还在确认)，本轮继续但下轮会重试`, 60000);
          else inst.bnbCache = { at: Date.now(), v: after };
        } catch (e) { }
      }
    } else warnOnce(inst.address, `[灵活决策] 需匀 ${ethers.formatEther(short)} BNB 但无账号有足够富余(已扣保留额/在途预留)`, 120000);
  }
  // 2) USDT 凑单: 本账号 USDT 单独不够、但存在富余 donor -> 转入差额
  if (allowUsdt && usdtBal < needUsdt) {
    const short = needUsdt - usdtBal;
    const donor = await pickFlexDonor(inst, 'usdt', short);
    if (donor) {
      flexReserve(donor.inst.address, short);
      info(inst.address, `[灵活决策] USDT 不足(${ethers.formatUnits(usdtBal, 18)}U)，从 ${donor.inst.address} 凑 ${ethers.formatUnits(short, 18)}U`);
      const okSend = await sendTx(donor.inst, { label: `[灵活决策] 转 USDT 给 ${inst.address}`, contract: donor.inst.usdt, method: 'transfer', args: [inst.address, short] });
      flexRelease(donor.inst.address, short);
      if (!okSend) warnOnce(inst.address, '[灵活决策] USDT 转账广播失败，本轮可能仍不足，下轮重试', 60000);
    } else warnOnce(inst.address, '[灵活决策] 需凑 USDT 但无单账号富余可匀出(或均不足)', 120000);
  }
  // 3) v1.11.0 FTS 凑单(子币 FStar 门票): 打子币缺 FTS 时同样从富余账号转入差额
  if (allowFts && ftsBal < needFts) {
    const short = needFts - ftsBal;
    const donor = await pickFlexDonor(inst, 'fts', short);
    if (donor) {
      flexReserve(donor.inst.address, short);
      info(inst.address, `[灵活决策] FTS 不足(${ethers.formatUnits(ftsBal, 18)})，从 ${donor.inst.address} 凑 ${ethers.formatUnits(short, 18)} FTS`);
      const okSend = await sendTx(donor.inst, { label: `[灵活决策] 转 FTS 给 ${inst.address}`, contract: donor.inst.ftsToken, method: 'transfer', args: [inst.address, short] });
      flexRelease(donor.inst.address, short);
      if (!okSend) warnOnce(inst.address, '[灵活决策] FTS 转账广播失败，本轮可能仍不足，下轮重试', 60000);
    } else warnOnce(inst.address, '[灵活决策] 需凑 FTS 但无单账号富余可匀出(或均不足)', 120000);
  }
}

// v1.7.1: 授权额度计算（纯函数，便于回归测试）。
// 返回 { target: BigInt, note: string }；余额不足一轮票价时返回 null，避免发起无意义授权。
// 硬规则: 0 不再等于"全部余额"；额度同时受场数上限与 U 数上限约束；绝不 MaxUint256。
function computeApproveTarget(ticketPrice, bal, cfg, parseUnits) {
  const note = [];
  const maxRounds = Math.min(20, Math.max(1, Math.floor(Number(cfg.APPROVE_MAX_ROUNDS) || 3)));
  const maxUsdRaw = Number(cfg.APPROVE_MAX_USD);
  const maxUsd = Number.isFinite(maxUsdRaw) && maxUsdRaw > 0 && maxUsdRaw < 1e21 ? maxUsdRaw : 100;
  const capByUsd = parseUnits(String(maxUsd), 18);
  const capByRounds = ticketPrice * BigInt(maxRounds);
  // 按模式分别设上限：按场数最多 maxRounds 场，按 U 数最多 maxUsd U。
  let target, cap;
  if (cfg.APPROVE_USD === null || cfg.APPROVE_USD === undefined) {
    cap = capByRounds;
    const want = Math.max(1, Math.floor(Number(cfg.APPROVE_ROUNDS) || 1));
    const rounds = Math.min(maxRounds, want);
    if (rounds !== want) note.push(`授权场数已收敛到上限 ${maxRounds} 场`);
    target = ticketPrice * BigInt(rounds);
  } else if (Number(cfg.APPROVE_USD) === 0) {
    // v1.7.0 把 0 解释成"全部余额"，与项目自己的安全承诺冲突；1.7.1 起一律回落到一轮票价。
    cap = ticketPrice;
    note.push('APPROVE_USD=0（全部余额）已废弃，按 1 场票价授权');
    target = ticketPrice;
  } else {
    cap = capByUsd;
    try { target = parseUnits(String(cfg.APPROVE_USD), 18); }
    catch (e) { note.push('APPROVE_USD 解析失败，按 1 场票价授权'); target = ticketPrice; }
  }
  if (!(target > 0n)) { target = ticketPrice; }
  if (target > cap) { note.push(`授权额已压到上限 ${maxUsd}U / ${maxRounds} 场`); target = cap; }
  if (bal < ticketPrice) return null;          // 余额不够入场：不发注定无意义的 approve
  if (target > bal) target = bal;
  if (!(target > 0n)) return null;
  return { target, note: note.join('；') };
}

// v1.11.0: 授权计划(纯函数，便于测试)。
//   infinite(默认): MaxUint256 无限授权 —— 一次授权尽可能多、长期有效
//   webpage       : 跟随官网页面 —— V9 授权恰好 1 场票价；FStar 官网默认档位(FSTAR_APPROVE_WEB_ROUNDS=10 场)票价
//   rounds / usd  : 旧版有限额度（兼容保留，受 APPROVE_MAX_* 上限约束）
const MAX_UINT256 = (1n << 256n) - 1n;
function computeApprovePlan(opts) {
  const cfg = (opts && opts.cfg) || {};
  const ticket = BigInt(opts.ticketPrice);
  const mode = String(opts.mode || 'infinite').toLowerCase();
  if (mode === 'infinite') return { target: MAX_UINT256, infinite: true, note: '无限授权 MaxUint256(一次授权长期可用)' };
  if (mode === 'webpage') {
    if (opts.isFstar) {
      const rounds = Math.max(1, Math.floor(Number(cfg.FSTAR_APPROVE_WEB_ROUNDS) || 10));
      return { target: ticket * BigInt(rounds), infinite: false, note: `按官网页面默认档位: ${rounds} 场票价` };
    }
    return { target: ticket, infinite: false, note: '按官网页面: 恰好 1 场票价' };
  }
  const legacy = computeApproveTarget(ticket, BigInt(opts.bal), cfg, opts.parseUnits);
  if (!legacy) return null;
  return { target: legacy.target, infinite: false, note: legacy.note };
}
function approveLabelFor(label, target) {
  return target === MAX_UINT256 ? `${label} 授权 无限(MaxUint256)` : `${label} 授权 ${ethers.formatUnits(target, 18)}`;
}
// 统一入场授权(V9 的 USDT 与 FStar 的 FTS 共用):
//   1) 默认发无限授权；若代币/合约明确拒绝(预检 revert 等硬拒绝)，自动回落到官网页面金额重试；
//   2) 若代币要求"非零授权先清零才能改额度"(类以太坊 USDT)，预检失败且当前授权>0 时先 approve(0) 再重试。
async function approveEntryAllowance(inst, opts) {
  const { tag, label, tokenContract, spender, ticketPrice, bal, need } = opts;
  let allowance = BigInt(opts.allowance || 0n);
  const mode = String(CFG.APPROVE_MODE || 'infinite').toLowerCase();
  const chain = mode === 'infinite' ? ['infinite', 'webpage'] : [mode];
  for (let i = 0; i < chain.length; i++) {
    const m = chain[i];
    let plan;
    try { plan = computeApprovePlan({ mode: m, ticketPrice, bal, cfg: CFG, isFstar: !!opts.isFstar, parseUnits: ethers.parseUnits }); }
    catch (e) { err(inst.address, `[${tag}] 计算授权额度失败，本轮放弃入场: ${formatError(e)}`); return false; }
    if (!plan) {
      warnOnce(inst.address, `[${tag}] ${label} 余额 ${ethers.formatUnits(bal, 18)} < 本轮票价 ${ethers.formatUnits(need, 18)}，不发起无意义授权，跳过本轮`, 60000);
      return false;
    }
    const target = plan.target;
    info(inst.address, `[${tag}] ${label} 授权不足(当前 ${ethers.formatUnits(allowance, 18)} < 本轮需要 ${ethers.formatUnits(need, 18)})，${plan.note}`);
    const attempt = amt => sendTxResult(inst, {
      label: `[${tag}] ${approveLabelFor(label, amt)}`,
      contract: tokenContract, method: 'approve', args: [spender, amt]
    });
    let r = await attempt(target);
    const hardFail = x => x.failure === 'precheck' || x.failure === 'reverted' || x.failure === 'business-permanent' || x.failure === 'daily-limit';
    if (!r.ok && allowance > 0n && hardFail(r)) {
      info(inst.address, `[${tag}] ${label} 当前授权非零，先清零再授权(兼容需归零的代币)`);
      const z = await attempt(0n);
      if (z.ok) { allowance = 0n; r = await attempt(target); }
    }
    if (r.ok) return true;
    if (m === 'infinite' && i + 1 < chain.length && hardFail(r)) {
      warnOnce(inst.address, `[${tag}] ${label} 无限授权被拒绝(${r.failure})，回落到官网页面金额重试`, 60000);
      continue;
    }
    err(inst.address, `[${tag}] ${label} 授权失败，本轮放弃入场(不会扣款)。具体原因见上方 sendTx 的日志(余额不足 / gas 不够 / revert / 广播失败)`);
    return false;
  }
  return false;
}

async function ensureFunds(inst, ticketPrice, room) {
  const tag = roomLabel(room, ticketPrice);
  // 1) USDT 余额
  let bal = 0n;
  try {
    bal = await readConsensus(p => usdtOf(p).balanceOf(inst.address), 'usdtBalance', inst.node);
  } catch (e) {
    err(inst.address, `[${tag}] 读取 USDT 余额失败: ${formatError(e)}`);
    err(inst.address, `[${tag}] 排查: 检查 USDT 合约地址是否正确(FTS_USDT_ADDR)、该节点是否 ban 了 eth_call、换节点重试`);
    return false;
  }
  if (bal < ticketPrice) {
    // v1.13.0 (2.txt): 游戏钱包缺门票 → 先由所属资金账户(列表账号)按需补足差额(只动列表账号的钱，不动其它游戏钱包)
    if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
      const short = ticketPrice - bal;
      const topped = await funderTopUp(inst, { usdt: short, reason: `V9 门票 ${tag}` });
      if (topped) { try { bal = await readConsensus(p => usdtOf(p).balanceOf(inst.address), 'usdtBalance', inst.node); } catch (e) { } }
    }
    // 仅"报资金不足"时才触发灵活决策(默认关闭=no-op): 尝试从富余账号凑 USDT，补后重读
    if (bal < ticketPrice && CFG.FLEX_ENABLED) {
      await tryFlexTopUp(inst, ticketPrice, 0n);
      try { bal = await readConsensus(p => usdtOf(p).balanceOf(inst.address), 'usdtBalance', inst.node); } catch (e) { }
    }
    if (bal < ticketPrice) {
      errOnce(inst.address, `[${tag}] USDT 余额不足: 本轮需要 ${ethers.formatUnits(ticketPrice, 18)}，钱包当前 ${ethers.formatUnits(bal, 18)} -> 跳过本轮，不会发交易(已节流，60s 内不重复打印)`);
      return false;
    }
  }
  // 2) BNB gas 检查（60s 缓存: BNB 只用于付 gas，变化极慢，没必要每个块都查）
  try {
    const nowTs = Date.now();
    if (!inst.bnbCache || nowTs - inst.bnbCache.at > 60000) {
      inst.bnbCache = { at: nowTs, v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
    }
    const gasNeed = ethers.parseEther(String(CFG.MIN_BNB_GAS));
    if (inst.bnbCache.v < gasNeed) {
      // v1.13.0: 游戏钱包 gas 不足 → 先由所属资金账户(列表账号)补差额(+20% 转账余量)
      if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
        const shortB = gasNeed - inst.bnbCache.v;
        const wantB = shortB + shortB / 5n;
        const topped = await funderTopUp(inst, { bnb: wantB, reason: `gas ${tag}` });
        if (topped) inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
      // 仅 BNB(gas) 不足时才触发灵活决策(默认关闭=no-op): 从富余账号匀一笔，补后重读
      if (inst.bnbCache.v < gasNeed && CFG.FLEX_ENABLED) {
        await tryFlexTopUp(inst, 0n, gasNeed);
        inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
    }
    const bnb = inst.bnbCache.v;
    if (bnb < gasNeed) {
      warnOnce(inst.address, `[${tag}] BNB 余额偏低(gas): ${ethers.formatEther(bnb)} BNB，建议保留 > ${CFG.MIN_BNB_GAS}，否则交易发不出去`);
    }
  } catch (e) { /* 非致命 */ }

  // 3) 授权：必须以 USDT 合约为准（原版误用 QUEUE 合约，导致抢单静默失败）
  let allowance = 0n;
  try {
    allowance = await readConsensus(p => usdtOf(p).allowance(inst.address, CFG.QUEUE_ADDR), 'usdtAllowance', inst.node);
  } catch (e) {
    err(inst.address, `[${tag}] 读取 USDT 授权额度失败: ${formatError(e)}`);
    err(inst.address, `[${tag}] 排查: 确认 USDT 合约支持 allowance(view)；若该节点异常请换节点`);
    return false;
  }
  // v1.11.0: 统一授权策略(默认无限授权 MaxUint256，被拒回落官网单场票价)
  const need = ticketPrice;
  if (allowance >= need) return true;
  return approveEntryAllowance(inst, {
    tag, label: 'USDT', tokenContract: inst.usdt, spender: CFG.QUEUE_ADDR,
    ticketPrice, bal, need, allowance, isFstar: false
  });
}

// ---------------- 手续费策略: 运行时探测，不硬编码 ----------------
// BSC 各节点对 EIP-1559 的支持程度不一(部分节点 baseFee 恒为 0)。
// 这里读最新区块的 baseFeePerGas 判断：>0 走 type 2(可用优先费插队)，否则走 type 0。
let eip1559Cached = null; // null=未探测 / true / false
async function detectEip1559() {
  if (eip1559Cached !== null) return eip1559Cached;
  try {
    const blk = await mgr.rpc(p => withTimeout(p.getBlock('latest'), 8000, 'getBlock'));
    const base = blk && blk.baseFeePerGas !== null && blk.baseFeePerGas !== undefined ? BigInt(blk.baseFeePerGas) : 0n;
    eip1559Cached = base > 0n;
    info('SYS', `手续费模式探测: baseFeePerGas=${base} -> ${eip1559Cached ? 'EIP-1559 (type 2)' : 'Legacy (type 0)'}`);
    return eip1559Cached;
  } catch (e) {
    warn('SYS', `手续费模式探测失败，回退 Legacy: ${formatError(e).slice(0, 120)}`);
    eip1559Cached = false;
    return false;
  }
}
function capGwei(v) {
  const max = ethers.parseUnits(String(CFG.GAS_MAX_GWEI), 'gwei');
  const min = ethers.parseUnits(String(CFG.GAS_MIN_GWEI), 'gwei');
  if (v > max) v = max;
  if (v < min) v = min;
  return v;
}
function scaled(base, attempt) {
  // v1.12.0: 默认不加速(低 gas 为常规档); 仅 GAS_ACCELERATE=true 时重试(attempt>1)加价 30%, 且仍受 GAS_MAX_GWEI 上限约束
  const boost = CFG.GAS_ACCELERATE && attempt > 1 ? 130n : 100n;
  const mult = BigInt(Math.round(CFG.GAS_MULT * 100)) * boost / 100n;
  return capGwei((base * mult) / 100n);
}
async function buildFeeParams(attempt) {
  const forced = CFG.TX_TYPE === '2' ? true : (CFG.TX_TYPE === '0' ? false : await detectEip1559());
  const bump = CFG.GAS_ACCELERATE && attempt > 1 ? 1.3 : 1;

  if (!forced) {
    let gasPrice;
    if (CFG.GAS_FIXED_GWEI) {
      gasPrice = capGwei(ethers.parseUnits(String(CFG.GAS_FIXED_GWEI), 'gwei'));
      if (CFG.GAS_ACCELERATE && attempt > 1) gasPrice = capGwei((gasPrice * 130n) / 100n);
    } else {
      const fd = await mgr.rpc(p => withTimeout(p.getFeeData(), 8000, 'feeData'));
      gasPrice = scaled(fd.gasPrice || fd.maxFeePerGas || ethers.parseUnits('1', 'gwei'), attempt);
    }
    return { type: 0, gasPrice, tx: { type: 0, gasPrice }, desc: `${ethers.formatUnits(gasPrice, 'gwei')}gwei` };
  }

  const fd = await mgr.rpc(p => withTimeout(p.getFeeData(), 8000, 'feeData'));
  let baseFee = fd.lastBaseFeePerGas || 0n;
  if (!baseFee) {
    try {
      const blk = await mgr.rpc(p => withTimeout(p.getBlock('latest'), 8000, 'getBlock'));
      baseFee = blk && blk.baseFeePerGas ? BigInt(blk.baseFeePerGas) : 0n;
    } catch (e) { }
  }
  const prioMax = ethers.parseUnits(String(CFG.PRIORITY_MAX_GWEI), 'gwei');
  let maxPriorityFeePerGas = (fd.maxPriorityFeePerGas || ethers.parseUnits('0.5', 'gwei'));
  const prio = (maxPriorityFeePerGas * BigInt(Math.round(bump * 100))) / 100n;
  maxPriorityFeePerGas = prio > prioMax ? prioMax : prio;
  // maxFee = base*2 + prio，再乘上浮系数；同时保证不低于 legacy 报价，避免被判定低价
  let maxFeePerGas = (baseFee * 2n + maxPriorityFeePerGas);
  maxFeePerGas = scaled(maxFeePerGas || ethers.parseUnits('1', 'gwei'), attempt);
  if (CFG.GAS_FIXED_GWEI) {
    const g = capGwei(ethers.parseUnits(String(CFG.GAS_FIXED_GWEI), 'gwei'));
    maxFeePerGas = g; maxPriorityFeePerGas = g > prioMax ? prioMax : g;
  }
  return {
    type: 2,
    gasPrice: maxFeePerGas, // 仅用于日志/展示
    tx: { type: 2, maxFeePerGas, maxPriorityFeePerGas },
    desc: `maxFee=${ethers.formatUnits(maxFeePerGas, 'gwei')} prio=${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')}gwei`
  };
}

// ---------------- 后台确认 ----------------
// 广播后不等 receipt，确认过程放后台，成功/失败单独打日志并回调。
// 失败时通过 onFailed 把"已领取"标记撤掉，下一轮会重试，不会漏退款。
function confirmTxInBackground(inst, tx, opt, nonce) {
  (async () => {
    try {
      const receipt = await withTimeout(tx.wait(1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'wait');
      if (receipt && receipt.status === 1) {
        ok(inst.address, `${opt.label} 已确认! hash=${tx.hash} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber}`);
        recordTxGas(inst, receipt, opt.label);
        if (opt.onConfirmed) { try { opt.onConfirmed(); } catch (e) { } }
      } else {
        inst.stats.failed++;
        err(inst.address, `${opt.label} 上链失败(status=0): ${tx.hash} -> 可能 revert，请到区块浏览器查看`);
        if (opt.onFailed) { try { opt.onFailed(); } catch (e) { } }
      }
    } catch (e) {
      // 超时 != 失败: 交易可能还在 mempool。这里必须做"同 nonce 加价重播"，
      // 否则一旦这笔被公共节点丢弃，nonce 就永久断档 —— 该账号后续所有交易
      // 都会排在它后面卡死，直到进程重启(drainPending 只在启动时跑一次)。
      const reb = await rebroadcastSameNonce(inst, tx, nonce);
      if (reb) {
        warnOnce(inst.address, `${opt.label} 确认超时，已按同 nonce(${nonce}) 加价重播: ${reb}`, 30000);
        // 关键: 重播也要盯最终结果。旧逻辑直接 return，若重播交易最终 revert，
        // claimed 会一直挂着、这笔到游戏结束都不再领(漏领的第二个来源)。
        try {
          const rep = await withTimeout(inst.provider.waitForTransaction(reb, 1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'replay-wait');
          if (rep && rep.status === 1) {
            recordTxGas(inst, rep, opt.label);
            if (opt.onConfirmed) { try { opt.onConfirmed(); } catch (x) { } }
          } else {
            inst.stats.failed++;
            warnOnce(inst.address, `${opt.label} 重播交易上链失败(status=0): ${reb}`, 30000);
            if (opt.onFailed) { try { opt.onFailed(); } catch (x) { } }
          }
        } catch (x) {
          // 重播仍查不到结果: 交给 nonce 巡检 + 下轮预检重判，不臆断成功/失败
          warnOnce(inst.address, `${opt.label} 重播确认仍超时: ${reb} -> 交下轮重扫`, 60000);
        }
        return;
      }
      inst.stats.failed++;
      warnOnce(inst.address, `${opt.label} 确认超时: ${tx.hash} -> 已交给 nonce 巡检，稍后会自动补交易填坑`, 30000);
      if (opt.onFailed) { try { opt.onFailed(); } catch (e) { } }
    } finally {
      // noWait 领取在途计数归零(与 sendTx 广播成功时的 +1 配对)，供 isBusyForRestart 判断
      inst.unconfirmed = Math.max(0, (inst.unconfirmed || 1) - 1);
    }
  })().catch(() => { });
}

// 用完全相同的 nonce + 更高 gas 重播原交易（内容不变，只换手续费）
async function rebroadcastSameNonce(inst, tx, nonce) {
  if (DRY_RUN) return null;
  // 广播必须和 sendTx / gapFixer 共用同一把 nonce 锁，
  // 否则三者可能同时用同一个 nonce 发交易，互相覆盖
  const release = await inst.mutex.acquire();
  try {
    const fee = await buildFeeParams(2);   // attempt=2 -> 1.3 倍加价
    const rep = await withTimeout(inst.wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      value: tx.value || 0n,
      nonce,
      gasLimit: tx.gasLimit || undefined,
      ...fee.tx
    }), 30000, 'rebroadcast');
    return rep.hash;
  } catch (e) {
    warnOnce(inst.address, `同 nonce(${nonce}) 重播失败: ${formatError(e)}`, 60000);
    return null;
  } finally {
    release();
  }
}

// ---------------- nonce 断档自愈 ----------------
// 定时对比 latest / pending: 只要"有在途交易"且 latest 长时间不推进，就在缺失的
// nonce 上补一笔 0 值自转。它既能替换掉被 mempool 丢弃的那笔，也能把 nonce 空洞填平，
// 让账号不会因为一笔丢包就静默死亡。
function startGapFixer(inst) {
  if (DRY_RUN || SELFTEST) return;
  let lastLatest = -1;
  let sameSince = Date.now();
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const latest = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'latest')));
      const pending = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
      if (latest !== lastLatest) { lastLatest = latest; sameSince = Date.now(); return; }
      if (pending <= latest) return;                            // 没有在途交易，健康
      if (Date.now() - sameSince < CFG.GAP_STUCK_MS) return;    // 还没卡够久
      const stuck = Math.round((Date.now() - sameSince) / 1000);
      warn(inst.address, `nonce 疑似卡住: latest=${latest} pending=${pending} 已 ${stuck}s 未推进 -> 在 nonce=${latest} 补一笔 0 值自转填坑`);
      // 和 sendTx / 重播共用 nonce 锁，避免三方同时用同一 nonce 广播
      const release = await inst.mutex.acquire();
      try {
        const fee = await buildFeeParams(2);
        const tx = await withTimeout(inst.wallet.sendTransaction({
          to: inst.address, value: 0n, nonce: latest, gasLimit: 21000n, ...fee.tx
        }), 30000, 'gapfill');
        ok(inst.address, `填坑交易已广播: ${tx.hash} (nonce=${latest})`);
        inst.nonce = null;      // 让后续交易重新读 pending，避免继续用错号
      } finally {
        release();
      }
      sameSince = Date.now();
    } catch (e) {
      warnOnce(inst.address, `nonce 巡检失败: ${formatError(e)}`, 60000);
    } finally {
      busy = false;
    }
  }, CFG.GAP_CHECK_MS);
}

// ---------------- 统一交易发送 ----------------
// v1.10.0: 永久性业务拒绝(同一轮次内不会再成功) —— 已入场/已满/官方每日上限/已领过/不在轮次/非中奖者等。
// 命中后 snipeWithState 不再删除 acted 标记：避免已入场的轮次每个区块都重新申请一次许可(POST /permit)
// 并反复发注定 revert 的 estimateGas。许可本身的问题(过期/round 变化/签名)不在此列，仍允许下一块重试。
const PERMANENT_TX_REVERT_RE = /already joined|already in queue|already entered|already joined round|full|capacity|daily round limit|already claimed|not in round|not refunding|not winner|window|permit used|permit already used|already used|已经|已满/i;
// v1.11.0: 拆成 sendTxInner(纯发送逻辑) + sendTxResult(返回 {ok,failure} 快照) + sendTx(布尔兼容包装)。
// 返回快照避免 V9/FStar 并行入场时共享的 inst.lastTxFailure 被另一路 sendTx 覆盖的竞态。
async function sendTxResult(inst, opt) {
  const release = await inst.mutex.acquire();
  inst.inflight = (inst.inflight || 0) + 1;
  inst.lastTxFailure = null;
  try {
    const ok = await sendTxInner(inst, opt);
    return { ok: !!ok, failure: ok ? null : (inst.lastTxFailure || null) };
  } finally {
    inst.inflight = Math.max(0, (inst.inflight || 1) - 1);
    release();
  }
}
async function sendTx(inst, opt) { return (await sendTxResult(inst, opt)).ok; }
async function sendTxInner(inst, opt) {
  {
    // 跨 attempt 保留的 nonce: 第一次读出来就锁定。
    // 不锁的话: attempt 1 广播超时(交易其实可能已进 mempool)后 inst.nonce 仍是 null，
    // attempt 2 会重新读 pending 拿到 N+1，结果是"并排发两笔"而不是
    // buildFeeParams(2) 想要的"同 nonce 加价替换"，白烧一笔 gas。
    let attemptNonce = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      // v1.12.0: 轮换后 inst.queue/inst.wallet 已重绑到新节点，这里把传入的旧合约对象刷新为新绑定，
      // 否则重试仍会打已冷却/静默失败的旧节点。
      opt = refreshOptContract(inst, opt);   // 刷新为 inst 上重绑后的新合约对象(轮换后不再打旧节点)
      try {
        // ---- 手续费策略: 运行时探测链是否支持 EIP-1559，不硬编码交易类型 ----
        const fee = await buildFeeParams(attempt);
        const gasPrice = fee.gasPrice;
        const targetDesc = opt.native ? '(native)' : String(opt.contract.target);
        const methodName = opt.native ? 'transfer' : opt.method;
        const argsDesc = opt.native ? [opt.to, String(opt.value)] : opt.args.map(String);

        // gasLimit 预估(同时充当 revert 预检)。外部 RPC estimateGas + 安全余量；不依赖返回 403 的 /api/v9-rpc。
        let gasLimit;
        try {
          const est = await withTimeout(
            opt.native
              ? inst.provider.estimateGas({ from: inst.address, to: opt.to, value: opt.value })
              : opt.contract[opt.method].estimateGas(...opt.args, { from: inst.address }),
            12000, 'estimateGas'
          );
          // gasLimit 余量: BSC 正常交易只按 gasUsed 收费，gasLimit 高低不影响正常花费；
          // 但 revert 交易会烧掉整个 gasLimit。所以余量过大会放大 revert 损失。
          // 105% 足够覆盖状态轻微变化，又不会让 revert 多烧 25%。(可配 GAS_LIMIT_BUFFER 调整)
          const buf = Number.isFinite(CFG.GAS_LIMIT_BUFFER) && CFG.GAS_LIMIT_BUFFER >= 100 && CFG.GAS_LIMIT_BUFFER <= 200
            ? BigInt(Math.round(CFG.GAS_LIMIT_BUFFER)) : 105n;
          gasLimit = (est * buf) / 100n;
          // 兜底下限: 太低的 gasLimit 会让正常交易 out-of-gas 反而更亏
          if (gasLimit < est) gasLimit = est;
          if (gasLimit > BigInt(CFG.GAS_LIMIT_CAP)) gasLimit = BigInt(CFG.GAS_LIMIT_CAP);
        } catch (e) {
          // v1.10.0: DRY_RUN 演练不真正发送前置交易(如 USDT 授权)，因此真实链上状态里授权仍为 0，
          // estimateGas 必然因 "insufficient allowance" 等业务原因失败。演练的目的是把流程走完给人看，
          // 这里仍然打印 [DRY-RUN] 将发送并把预检原因附上，而不是把这次演练当成失败跳过。
          if (DRY_RUN && !isNetworkErr(e)) {
            const rv = `${decodeRevert(e) || ''} ${rpcDetail(e)}`.replace(/\s+/g, ' ').trim().slice(0, 140);
            info(inst.address, `[DRY-RUN] 将发送 ${opt.label}: to=${targetDesc} fn=${methodName}(${argsDesc.join(',')}) gas=未估算(演练未发前置交易，预检未通过: ${rv || '未知'}，属正常)`);
            return true;
          }
          // 业务 revert(人数已满/已入场/不在轮次) 很常见，直接放弃这一轮；
          // 但节点抖动导致的 estimateGas 失败不该白白浪费抢单窗口，重试一次
          const c = e.code || '';
          if (attempt === 1 && isNetworkErr(e)) {
            warnOnce(inst.address, `${opt.label} 预检遇到网络问题，换节点重试一次: ${formatError(e).slice(0, 120)}`, 30000);
            await mgr.rotate();
            await sleep(400);
            continue;
          }
          // 业务状态(precheck revert)不是故障: 已入场/已满/今日场次用完/已领取等，降级为提醒
          const rv = `${decodeRevert(e) || ''} ${rpcDetail(e)}`;
          if (PERMANENT_TX_REVERT_RE.test(rv)) {
            inst.lastTxFailure = /daily\s*round\s*limit/i.test(rv) ? 'daily-limit' : 'business-permanent';
            warnOnce(inst.address, `${opt.label} 预检未通过(业务状态，正常): ${formatError(e).slice(0, 140)}`, 60000);
            return false;
          }
          inst.lastTxFailure = 'precheck';
          errOnce(inst.address, `${opt.label} 预检失败(不会上链): ${formatError(e)}`, 15000);
          return false;
        }

        const nonce = attemptNonce !== null
          ? attemptNonce
          : (inst.nonce !== null
              ? inst.nonce
              : await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
        attemptNonce = nonce;   // 锁定，attempt 2 不再重读 pending

        if (DRY_RUN) {
          info(inst.address, `[DRY-RUN] 将发送 ${opt.label}: to=${targetDesc} fn=${methodName}(${argsDesc.join(',')}) nonce=${nonce} gas=${gasLimit} gasPrice=${ethers.formatUnits(gasPrice, 'gwei')}gwei`);
          return true;
        }

        // v1.12.0: 记录本次广播实际使用的节点（静默失败归因/冷却用）
        const usedNode = inst.node || null;
        const tx = await withTimeout(
          opt.native
            ? inst.wallet.sendTransaction(Object.assign({ to: opt.to, value: opt.value, gasLimit, nonce }, fee.tx))
            : opt.contract[opt.method](...opt.args, Object.assign({ gasLimit, nonce }, fee.tx)),
          30000, 'send'
        );
        info(inst.address, `${opt.label} 交易已广播: ${tx.hash} (nonce=${nonce}, gas=${gasLimit}, ${fee.desc}, type=${fee.type})`);
        // 广播成功就立刻推进本地 nonce，保证同一账号后续交易不会撞号
        inst.nonce = nonce + 1;

        if (opt.noWait) {
          // 不等上链: 拿到 hash 就交还控制权(领取退款专用)。
          // 若等 90 秒 receipt，抢单雷达会在这期间完全瞎掉。
          // nonce 锁只在"广播"这一瞬间持有，确认交给后台，不会卡住抢单。
          inst.stats.sent++;
          inst.unconfirmed = (inst.unconfirmed || 0) + 1;   // 在途计数，confirm 终态归零(见 isBusyForRestart)
          confirmTxInBackground(inst, tx, opt, nonce);
          return true;
        }

        let receipt;
        try {
          receipt = await withTimeout(tx.wait(1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'wait');
        } catch (e) {
          // v1.12.0 静默失败核验: 确认超时 ≠ 失败。先按 txHash / pending+latest nonce 对账链上真实状态：
          //   confirmed → 换节点核验成功(不重发)；reverted → 失败；pending → 在途不重发；
          //   dropped(节点返回 hash 但链上无回执且 nonce 未推进) → 标记节点静默失败、冷却切换后同 nonce 重发。
          if (CFG.SILENT_FAIL_DETECT && V9OPS && typeof V9OPS.reconcilePendingTx === 'function') {
            const rec = await reconcileAfterConfirmTimeout(inst, tx.hash, nonce);
            if (rec.status === 'confirmed') {
              markNodeSilent(usedNode, V9OPS.SILENT_KINDS.RECEIPT_MISSING, 'tx.wait 超时但链上已确认(nonce 已推进/回执被节点隐藏)', opt.label);
              await mgr.rotate();   // 先把静默节点冷却并切到备用节点, 再从新节点按 txHash 取回执
              let rr = rec.receipt || null;
              if (!rr) { try { rr = await mgr.rpc(p => p.send('eth_getTransactionReceipt', [tx.hash]), 'verify-receipt'); } catch (x) { rr = null; } }
              inst.stats.sent++;
              ok(inst.address, `${opt.label} 已确认(按 txHash 换节点核验): hash=${tx.hash}${rr ? ' gasUsed=' + rr.gasUsed + ' block=' + rr.blockNumber : ' (回执暂不可得, 以 nonce 推进为准)'}`);
              if (rr) recordTxGas(inst, rr, opt.label);
              return true;
            }
            if (rec.status === 'reverted') {
              inst.nonce = null;
              inst.stats.failed++;
              err(inst.address, `${opt.label} 链上失败(status=0): ${tx.hash} gasUsed=${rec.receipt ? rec.receipt.gasUsed : '?'} -> 可能触发 revert，请到区块浏览器查看`);
              return false;
            }
            if (rec.status === 'dropped') {
              markNodeSilent(usedNode, V9OPS.SILENT_KINDS.RECEIPT_MISSING, `sendRaw 返回 hash 但链上无回执且 nonce 未推进(${rec.detail || ''})`, opt.label);
              await mgr.rotate();
              if (attempt < 2) {
                warn(inst.address, `${opt.label} 节点静默失败(交易被丢弃) → 已按 txHash 核验链上无此交易，用同 nonce=${nonce} 重发到备用节点`);
                continue;
              }
              inst.nonce = null;
              return false;
            }
            if (rec.status === 'pending') {
              warn(inst.address, `${opt.label} 等待确认超时，交易仍在途/pending(${rec.detail || ''}) → 不重发，交给 nonce 巡检`);
              inst.nonce = null;
              return false;
            }
            warn(inst.address, `${opt.label} 等待确认超时，链上状态未知 → 不盲目重发: ${tx.hash}`);
            inst.nonce = null;
            return false;
          }
          // 旧行为(静默失败检测关闭): 这里和 confirmTxInBackground 的 wait 超时策略不同: 那边是"同 nonce 加价重播"，
          // 这边直接放弃、下一轮重读 pending。原因是 sendTx 全程持有 inst.mutex，
          // 而 rebroadcastSameNonce 也要拿同一把锁(不可重入)，在这里调用会死锁。
          // 当前行为能闭环(gapFixer 兜底)，代价是最多多烧一笔 gas。
          warn(inst.address, `${opt.label} 等待确认超时: ${tx.hash} -> 需手动确认，暂时锁定 nonce`);
          inst.nonce = null;
          return false;
        }
        if (receipt && receipt.status === 1) {
          // v1.12.0: 发出后核验 — 回执状态/块号/哈希 + 第二节点视角 + nonce 推进；链上真实生效才算成功
          if (CFG.SILENT_FAIL_DETECT && V9OPS && typeof V9OPS.verifyReceipt === 'function') {
            const vres = await verifyTxOnChain(inst, tx.hash, receipt, nonce, usedNode);
            if (!vres.ok) {
              markNodeSilent(vres.node || usedNode, vres.kind, vres.detail, opt.label);
              await mgr.rotate();
              const rec = await reconcileAfterConfirmTimeout(inst, tx.hash, nonce);
              if (rec.status === 'confirmed') {
                const rr = rec.receipt || receipt;
                inst.stats.sent++;
                ok(inst.address, `${opt.label} 已确认(换节点核验通过): hash=${tx.hash} gasUsed=${rr.gasUsed} block=${rr.blockNumber}`);
                recordTxGas(inst, rr, opt.label);
                return true;
              }
              if (rec.status === 'reverted') {
                inst.nonce = null;
                inst.stats.failed++;
                err(inst.address, `${opt.label} 链上失败(status=0): ${tx.hash} -> 可能触发 revert，请到区块浏览器查看`);
                return false;
              }
              if ((rec.status === 'dropped' || rec.status === 'unknown') && attempt < 2) {
                warn(inst.address, `${opt.label} 核验未通过(${vres.kind}) → 已按 txHash 对账(${rec.status})，用同 nonce=${nonce} 重发到备用节点`);
                continue;
              }
              warn(inst.address, `${opt.label} 核验未通过(${vres.kind})，对账状态=${rec.status} → 不盲目重发: ${tx.hash}`);
              inst.nonce = null;
              return false;
            }
            if (OPS.silent && usedNode) { try { OPS.silent.success(usedNode.url || usedNode.name || 'node'); } catch (x) { } }
          }
          inst.stats.sent++;
          ok(inst.address, `${opt.label} 成功! hash=${tx.hash} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber}`);
          recordTxGas(inst, receipt, opt.label);
          return true;
        }
        inst.nonce = null;
        inst.stats.failed++;
        err(inst.address, `${opt.label} 链上失败(status=0): ${tx.hash} gasUsed=${receipt ? receipt.gasUsed : '?'} -> 可能触发 revert，请到区块浏览器查看`);
        return false;
      } catch (e) {
        const c = e.code || '';
        if (c === 'NONCE_EXPIRED' || /nonce/i.test(e.shortMessage || e.message || '')) {
          warn(inst.address, `${opt.label} nonce 冲突，刷新后重试: ${formatError(e)}`);
          attemptNonce = null;   // 唯一应该重读 nonce 的场景
          inst.nonce = null;
          await sleep(500);
          continue;
        }
        if (c === 'REPLACEMENT_UNDERPRICED') {
          // attemptNonce 保留: 正是要用同一 nonce 加价替换
          warn(inst.address, `${opt.label} gas 过低(replacement underpriced)，加价重试`);
          await sleep(500);
          continue;
        }
        if (c === 'INSUFFICIENT_FUNDS') {
          err(inst.address, `${opt.label} BNB 不足以支付 gas: ${formatError(e)}`);
          inst.nonce = null;
          return false;
        }
        if (c === 'CALL_EXCEPTION') {
          const rv = `${decodeRevert(e) || ''} ${rpcDetail(e)}`;
          if (PERMANENT_TX_REVERT_RE.test(rv)) inst.lastTxFailure = /daily\s*round\s*limit/i.test(rv) ? 'daily-limit' : 'business-permanent';
          else inst.lastTxFailure = 'reverted';
          err(inst.address, `${opt.label} 合约调用失败(revert): ${formatError(e)}`);
          inst.nonce = null;
          return false;
        }
        if (['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT'].includes(c)) {
          // attemptNonce 保留: 第一次很可能已经广播进 mempool 了，
          // attempt 2 应该用同一 nonce 加价替换，而不是再发一笔 N+1
          warn(inst.address, `${opt.label} 网络异常(${c})，切换节点重试(${attempt}/2): ${formatError(e)}`);
          await mgr.rotate();
          await sleep(800);
          continue;
        }
        // ethers 对节点返回的非标准错误统一包成 UNKNOWN_ERROR("could not coalesce error")，
        // 里面可能藏着 "already known"(重复广播) / 429 / ENOTFOUND / revert，必须拆开分别处理。
        const detail = rpcDetail(e);
        if (c === 'UNKNOWN_ERROR' || /could not coalesce/i.test(e.message || '')) {
          if (/already known|known transaction|already imported|already exists|nonce too low/i.test(detail)) {
            ok(inst.address, `${opt.label} 已在内存池/链上(重复广播)，按成功处理`);
            inst.stats.sent++;
            return true;
          }
          if (/insufficient funds|insufficient balance/i.test(detail)) {
            err(inst.address, `${opt.label} BNB 不足以支付 gas: ${detail.slice(0, 160)}`);
            inst.nonce = null;
            return false;
          }
          if (/execution reverted/i.test(detail)) {
            if (PERMANENT_TX_REVERT_RE.test(detail)) inst.lastTxFailure = /daily\s*round\s*limit/i.test(detail) ? 'daily-limit' : 'business-permanent';
            else inst.lastTxFailure = 'reverted';
            err(inst.address, `${opt.label} 合约调用失败(revert): ${detail.slice(0, 160)}`);
            inst.nonce = null;
            return false;
          }
          warn(inst.address, `${opt.label} 节点返回异常，切换节点重试(${attempt}/2): ${detail.slice(0, 160)}`);
          await mgr.rotate();
          await sleep(800);
          continue;
        }
        err(inst.address, `${opt.label} 未分类错误: ${formatError(e)}`);
        inst.nonce = null;
        return false;
      }
    }
    return false;
  }
}

// ---------------- 共享只读合约 ----------------
// v1.8.6: 按 provider 缓存只读合约。mgr.rpc 的回调必须使用"被节点池选中的那个
// provider"发请求 —— 旧实现里 readQueue/inst.queue 固化绑定在主节点/账号节点上，
// 回调拿到 p 却不用，导致: ①共享读全部打向主节点，多节点分摊失效；②闸门记在
// 被选中节点头上、请求却落在别的节点，每节点并发保护形同虚设。
// contractFor 让"闸门、重试、冷却、实际请求"四者始终指向同一个节点。
// 写交易(sendTx)不走这里，仍用账号钱包绑定的合约(账号专属节点)，保持原设计。
const __roContracts = new WeakMap();
function contractFor(p, addr, abi) {
  let m = __roContracts.get(p);
  if (!m) { m = new Map(); __roContracts.set(p, m); }
  let c = m.get(addr);
  if (!c) { c = new ethers.Contract(addr, abi, p); m.set(addr, c); }
  return c;
}
const queueOf = p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI);
const usdtOf = p => contractFor(p, CFG.USDT_ADDR, USDT_ABI);
const ftsTokenOf = p => contractFor(p, CFG.FSTAR_FTS_ADDR, FSTAR_ERC20_ABI);
const riskOf = p => contractFor(p, CFG.RISK_CONTROL_ADDR, V9_RISK_ABI);
const fstarQueueOf = p => contractFor(p, CFG.FSTAR_QUEUE_ADDR, FSTAR_QUEUE_ABI);
const referralAdapterOf = p => contractFor(p, FSTAR_REFERRAL_ADAPTER_ADDR, REFERRAL_ADAPTER_ABI);
const fstarFtsOf = p => contractFor(p, CFG.FSTAR_FTS_ADDR, FSTAR_ERC20_ABI);
const fstarRiskOf = p => contractFor(p, CFG.FSTAR_RISK_CONTROL_ADDR, FSTAR_RISK_ABI);
// selftest 的合约对象也必须跟随主节点轮换重建，否则会一直打已失效的旧节点(实测超时主因)。
let selftestQueue = null, selftestUsdt = null;
function bindSelftest(p) {
  try {
    selftestQueue = new ethers.Contract(CFG.QUEUE_ADDR, QUEUE_ABI, p);
    selftestUsdt = new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, p);
  } catch (e) { }
}
mgr.onRotate(bindSelftest);

// ---------------- 出块共享状态缓存 ----------------
// 同一个区块内，所有房间/所有账号共用一份查询结果 -> 请求量从 O(账号数×房间×3) 降到 O(房间×3)
const sharedCache = { height: -1, at: 0, rooms: null };
// 票价/容量/开关这类配置几乎不变，缓存 60s；否则每个块都要为每个房间多打一次 RPC
const roomCfgCache = new Map();
async function getRoomCfg(room, fresh = false) {
  const c = roomCfgCache.get(room);
  if (!fresh && c && Date.now() - c.at < 60000) return c.cfg;
  const cfg = await readConsensus(p => queueOf(p).roomConfigs(room), 'roomConfigs').catch(() => null);
  if (cfg) roomCfgCache.set(room, { at: Date.now(), cfg });
  return cfg || (c ? c.cfg : null);   // fresh 刷新失败时退回旧缓存(仅用于只读字段)
}
// v1.10.0: 官方 V9 每日场次上限（与官网前端同一公式，日界按 UTC+8）：
//   dailyRoundLimit > 0 && todayRoundsDay === floor((nowSec + 8*3600) / 86400) && todayRounds >= dailyRoundLimit
// 达到上限后再入场必然被合约 revert "daily round limit"，提前跳过可省下一次许可申请和一笔注定失败的 gas。
function v9DailyLimitReached(cfg, nowSec = Math.floor(Date.now() / 1000)) {
  if (!cfg) return false;
  const limit = Number(cfg.dailyRoundLimit) || 0;
  if (limit <= 0) return false;
  const day = Math.floor((nowSec + 8 * 3600) / 86400);
  return Number(cfg.todayRoundsDay) === day && Number(cfg.todayRounds) >= limit;
}
// v1.13.0 官网对齐: 用链上 roomCount() 自动纳入全部房间。
// 2026-12-23 官方把 V9 主房切到 Room 3 (10U·200席)，Room 0/2 停用；旧版默认 ROOMS=[0,1,2] 会永远看不到
// 正在开场的 Room 3 → 表现为"脚本完全识别不到入场信息"。官网大厅本身按 roomCount() 遍历所有房间，
// 这里采用同样口径：ROOMS = 用户配置 ∪ [0..roomCount-1]。
async function alignRoomsWithChain(tag = 'startup') {
  if (!CFG.ROOMS_AUTO) return null;
  try {
    const rc = Number(await readConsensus(p => queueOf(p).roomCount(), 'roomCount'));
    if (!Number.isInteger(rc) || rc <= 0) return null;
    const n = Math.min(rc, CFG.ROOM_COUNT_MAX);
    const added = [];
    for (let r = 0; r < n; r++) if (!CFG.ROOMS.includes(r)) { CFG.ROOMS.push(r); added.push(r); }
    CFG.ROOMS.sort((a, b) => a - b);
    if (added.length) {
      info('SYS', `[官网对齐] 链上 roomCount()=${rc} → 自动纳入房间 ${added.join(',')}；当前参与房间=[${CFG.ROOMS.join(',')}] (官网大厅同样按 roomCount 遍历全部房间)`);
    } else if (tag === 'startup') {
      info('SYS', `[官网对齐] 链上 roomCount()=${rc} → 参与房间=[${CFG.ROOMS.join(',')}]`);
    }
    // 顺带把各房间的当前状态(启用/票价/今日场次)打一行摘要，便于一眼确认"看得到官方正在开的房"
    if (tag === 'startup' || added.length) try {
      const rows = await Promise.all(CFG.ROOMS.slice(0, n).map(async room => {
        try {
          const c = await readConsensus(p => queueOf(p).roomConfigs(room), 'roomConfigs');
          const price = Number(ethers.formatUnits(c.ticketPrice, 18));
          const enable = c.enabled !== false;
          const lim = Number(c.dailyRoundLimit) || 0;
          const used = Number(c.todayRounds) || 0;
          const today = Math.floor((Math.floor(Date.now() / 1000) + 8 * 3600) / 86400) === Number(c.todayRoundsDay);
          const remain = lim > 0 ? Math.max(0, lim - (today ? used : 0)) : '∞';
          return `房间${room}(${price}U ${enable ? '开放' : '停用'} 今日${today ? used : 0}/${lim || '∞'} 剩${remain})`;
        } catch (e) { return `房间${room}(读取失败)`; }
      }));
      if (rows.length) info('SYS', `[官网对齐] 房间状态: ${rows.join(' | ')}`);
    } catch (e) { /* 摘要失败不影响主流程 */ }
    return { roomCount: rc, added };
  } catch (e) {
    warnOnce('SYS', `[官网对齐] 读取 roomCount() 失败(不影响运行): ${formatError(e).slice(0, 120)}`, 300000);
    return null;
  }
}

async function getSharedState(height) {
  if (sharedCache.rooms && sharedCache.height === height && Date.now() - sharedCache.at < 3000) return sharedCache.rooms;
  // 房间之间并行查(串行 3 房间 = 6 个 RTT，BSC 0.75s 出块根本来不及)
  const pairs = await Promise.all(CFG.ROOMS.map(async room => {
    try {
      // v1.9.0: V9 入场许可绑定 expectedRound(room)，不再是 currentRound。
      // roundInfo(expectedRound) 才是本轮入场人数/状态/开始时间；expected=0 说明尚无开放轮次。
      const rId = Number(await readConsensus(p => queueOf(p).expectedRound(room), 'expectedRound'));
      if (rId === 0) return null;
      const [info2, cfg0] = await Promise.all([
        readConsensus(p => queueOf(p).roundInfo(room, rId), 'roundInfo').catch(() => null),
        getRoomCfg(room)
      ]);
      if (!info2) {
        warnOnce('SYS', `房间${room} expectedRound=${rId} 的 roundInfo 返回空，本轮跳过该房间`, 30000);
        return null;
      }
      const count = Number(info2.count);
      // 进入抢位区间后，roomConfigs 里 todayRounds/dailyRoundLimit 是动态字段：
      // 不能拿 60s 的旧缓存做 "今日是否已满" 的判断。窗口内最多每 3 秒刷新一次配置。
      let cfg = cfg0;
      if (count >= CFG.SNIPE_MIN_COUNT && count < CFG.SNIPE_MAX_COUNT) {
        const c = roomCfgCache.get(room);
        if (!c || Date.now() - c.at > 3000) cfg = (await getRoomCfg(room, true)) || cfg0;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return [room, {
        rId,
        count,
        state: Number(info2.state),
        startTime: Number(info2.startTime),
        enabled: cfg ? cfg.enabled !== false : true,
        ticketPrice: cfg ? cfg.ticketPrice : null,
        dailyLimit: cfg ? Number(cfg.dailyRoundLimit) || 0 : 0,
        todayRounds: cfg ? Number(cfg.todayRounds) || 0 : 0,
        todayRoundsDay: cfg ? Number(cfg.todayRoundsDay) || 0 : 0,
        dailyLimitReached: v9DailyLimitReached(cfg, nowSec)
      }];
    } catch (e) {
      warnOnce('SYS', `读取房间${room} 状态失败: ${formatError(e).slice(0, 140)}`, 30000);
      return null;
    }
  }));
  const rooms = {};
  for (const p of pairs) if (p) rooms[p[0]] = p[1];
  // 一个房间都没读出来就别写缓存，否则接下来 3 秒会一直返回"空状态"
  if (Object.keys(rooms).length) {
    sharedCache.height = height; sharedCache.at = Date.now(); sharedCache.rooms = rooms;
  }
  return rooms;
}

// ---------------- v1.9.0: V9/FStar 风控熔断 ----------------
// 官方风控的 circuitTripped()=true 时禁止新入场。读取失败时按“已熔断”处理(fail-closed)，
// 宁可错过一轮也不绕过官方风控。缓存 4 秒，避免每个账号每个房间重复读。
const __riskCache = {
  v9: { at: 0, tripped: null },
  fstar: { at: 0, tripped: null }
};
async function isCircuitTripped(star = 'v9') {
  const key = star === 'fstar' ? 'fstar' : 'v9';
  const c = __riskCache[key];
  if (c.at && Date.now() - c.at < 4000) return c.tripped;
  try {
    const tripped = Boolean(await readConsensus(p => (key === 'fstar' ? fstarRiskOf(p) : riskOf(p)).circuitTripped(), 'circuitTripped'));
    c.at = Date.now(); c.tripped = tripped;
    if (tripped) warnOnce('SYS', `${key === 'fstar' ? 'FStar' : 'V9'} 风控熔断(circuitTripped=true)，暂停新入场并等待官方恢复`, 60000);
    return tripped;
  } catch (e) {
    c.at = Date.now(); c.tripped = true;
    warnOnce('SYS', `${key === 'fstar' ? 'FStar' : 'V9'} 风控状态读取失败，按熔断处理(不入场): ${formatError(e).slice(0, 140)}`, 60000);
    return true;
  }
}

// ---------------- v1.9.0: FStar（FTS STAR 星辰计划）入场状态 ----------------
// 与 V9 的 getSharedState 分开缓存：FStar 有自己的 expectedRound/getRoundInfo/roomConfigs。
const FSTAR_ROOM_NAMES = { 0: '微光启星厅', 1: '星辉初耀厅', 2: '流星聚能厅', 3: '炽星熔炉厅', 4: '曜金恒星厅', 5: '永恒天星殿' };
const fstarSharedCache = { height: -1, at: 0, rooms: null };
// v1.14.0: FStar 官方每日场次状态(用于"达到官方每日限制 → 钱包标记仅当天")
const fstarRuntimeState = { at: 0, exhausted: false, allExhausted: false, exhaustedRooms: 0, activeRooms: 0 };
const fstarRoomCfgCache = new Map();
function fstarRoomLabel(room, ticketFts) {
  const nm = FSTAR_ROOM_NAMES[room] ? `${FSTAR_ROOM_NAMES[room]}` : `房间${room}`;
  if (ticketFts === null || ticketFts === undefined) return `FStar·${nm}`;
  const fts = Number(ethers.formatUnits(ticketFts, 18));
  return `FStar·${nm}(${Number.isFinite(fts) ? fts : '?'} FTS)`;
}
async function getFStarRoomCfg(room) {
  const c = fstarRoomCfgCache.get(room);
  if (c && Date.now() - c.at < 60000) return c.cfg;
  try {
    const cfg = await readConsensus(p => fstarQueueOf(p).roomConfigs(room), 'fstarRoomConfigs');
    if (cfg) { fstarRoomCfgCache.set(room, { at: Date.now(), cfg }); return cfg; }
  } catch (e) { /* room not configured / RPC jitter: 下面按不可用跳过 */ }
  return null;
}
async function getFStarSharedState(height) {
  if (fstarSharedCache.rooms && fstarSharedCache.height === height && Date.now() - fstarSharedCache.at < 3000) return fstarSharedCache.rooms;
  let exhaustedRooms = 0, activeRooms = 0;
  const pairs = await Promise.all(CFG.FSTAR_ROOMS.map(async room => {
    try {
      const [expectedRaw, remainingRaw] = await Promise.all([
        readConsensus(p => fstarQueueOf(p).expectedRound(room), 'fstarExpectedRound'),
        mgr.rpc(p => fstarQueueOf(p).roundsRemainingToday(room)).catch(() => null)
      ]);
      const expected = Number(expectedRaw);
      if (!(expected > 0)) return null;
      // 官方每日 3 个波次；今日额度用完时直接跳过，避免每块重复读必然 revert 的 getRoundInfo。
      if (remainingRaw !== null && Number(remainingRaw) <= 0) { exhaustedRooms++; return null; }
      const [info, cfg, remaining2] = await Promise.all([
        readConsensus(p => fstarQueueOf(p).getRoundInfo(room, expected), 'fstarRoundInfo').catch(() => null),
        getFStarRoomCfg(room),
        Promise.resolve(remainingRaw)
      ]);
      if (!info || !cfg) return null;
      if (cfg.enabled === false) return null;
      activeRooms++;
      return [room, {
        rId: expected,
        count: Number(info.entryCount),
        state: Number(info.state),
        startTime: Number(info.startTime),
        enabled: true,
        ticketFts: cfg.ticketFts,
        maxCapacity: Number(cfg.maxCapacity),
        remaining: remaining2 === null ? null : Number(remaining2),
        cfg
      }];
    } catch (e) {
      warnOnce('SYS', `读取 FStar 房间${room} 状态失败: ${formatError(e).slice(0, 140)}`, 30000);
      return null;
    }
  }));
  const rooms = {};
  for (const pair of pairs) if (pair) rooms[pair[0]] = pair[1];
  fstarRuntimeState.at = Date.now();
  fstarRuntimeState.exhaustedRooms = exhaustedRooms;
  fstarRuntimeState.activeRooms = activeRooms;
  fstarRuntimeState.exhausted = exhaustedRooms > 0 && activeRooms === 0;
  fstarRuntimeState.allExhausted = exhaustedRooms > 0 && activeRooms === 0;
  if (Object.keys(rooms).length) {
    fstarSharedCache.height = height; fstarSharedCache.at = Date.now(); fstarSharedCache.rooms = rooms;
  }
  return rooms;
}

// ---------------- 启动排水: 解决重启后 nonce 脏数据 ----------------
// 崩溃/重启后内存中维护的 nonce 丢失，若上一笔交易还在 mempool，
// RPC 的 pending nonce 可能尚未更新 -> 直接发会 nonce too low 或覆盖前一笔。
// 这里在启动(或重启)后先等 pending == latest，确认没有在途交易再开始。
async function drainPending(inst) {
  const t0 = Date.now();
  try {
    let latest = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'latest')));
    let pending = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
    if (pending <= latest) { inst.nonce = pending; return; }
    warn(inst.address, `检测到 ${pending - latest} 笔在途交易，等待其确认后再开始(最多 ${Math.round(CFG.STARTUP_DRAIN_MS / 1000)}s)...`);
    while (Date.now() - t0 < CFG.STARTUP_DRAIN_MS) {
      await sleep(2000);
      latest = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'latest')));
      pending = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
      if (pending <= latest) {
        inst.nonce = pending;
        ok(inst.address, `在途交易已清空，起始 nonce=${pending}`);
        return;
      }
    }
    warn(inst.address, `排水超时，仍有 ${pending - latest} 笔在途；改用 pending nonce=${pending} 并继续(失败会自动重试)`);
    inst.nonce = pending;
  } catch (e) {
    warn(inst.address, `排水检查失败，按运行时获取 nonce 处理: ${formatError(e).slice(0, 140)}`);
    inst.nonce = null;
  }
}

// ---------------- 每日场次限制 ----------------
// 计数持久化到 entry-counter.json，按本地日期切天，重启不清零。
// 全局 DAILY_ENTRY_LIMIT 限制所有账号总和；账号 conf.DAILY_ENTRY_LIMIT 单独限制该账号(0=不额外限制)。
const ENTRY_COUNTER_FILE = path.join(ROOT, 'entry-counter.json');
// v1.14.0: 日界统一为 UTC+8(与官方 dailyRoundLimit 的 todayRoundsDay 一致)，并记录时间戳用于每日限制追踪。
// 保持函数自包含(不依赖外部常量)，单测按函数名抽取时可独立运行。
function todayKey() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function readEntryCounter() {
  const today = todayKey();
  try {
    const o = JSON.parse(fs.readFileSync(ENTRY_COUNTER_FILE, 'utf8'));
    if (o && o.date === today && typeof o.total === 'number' && o.accounts && typeof o.accounts === 'object') return o;
  } catch (e) { /* 文件不存在/损坏 -> 从零开始 */ }
  return { date: today, total: 0, accounts: {} };
}
function writeEntryCounter(c) {
  const tmp = ENTRY_COUNTER_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, ENTRY_COUNTER_FILE);
  } catch (e) {
    // 写失败不能影响抢单，但不能让计数丢失导致超限 -> 至少在内存里记住
    warnOnce('SYS', '每日场次计数写入失败: ' + formatError(e).slice(0, 100), 60000);
    try { fs.unlinkSync(tmp); } catch (e2) { }
  }
}
// v1.11.0 每日场次语义: 数值 0 就是 0 场(不允许入场)；"不限"必须通过 *_ENABLED=false 关闭限制。
// 每账号(wallets.json): DAILY_ENTRY_LIMIT_ENABLED = undefined 跟随全局 / false 该账号不限 / true 用 DAILY_ENTRY_LIMIT(0 合法)
// 兼容旧 wallets.json: 只有 DAILY_ENTRY_LIMIT>0 且没写 ENABLED 时，视为该账号独立上限。
// 返回 {allowed, reason, used, limit}；限制关闭时直接放行，零开销。
function checkEntryLimit(inst) {
  const gOn = CFG.DAILY_ENTRY_LIMIT_ENABLED === true;
  const global = gOn ? Math.max(0, Math.floor(Number(CFG.DAILY_ENTRY_LIMIT) || 0)) : 0;
  const conf = (inst && inst.conf) || {};
  let aOn = false, acct = 0;
  if (conf.DAILY_ENTRY_LIMIT_ENABLED !== undefined && conf.DAILY_ENTRY_LIMIT_ENABLED !== null) {
    aOn = conf.DAILY_ENTRY_LIMIT_ENABLED === true;
    if (aOn) acct = Math.max(0, Math.floor(Number(conf.DAILY_ENTRY_LIMIT) || 0));
  } else if (conf.DAILY_ENTRY_LIMIT !== undefined && conf.DAILY_ENTRY_LIMIT !== null && conf.DAILY_ENTRY_LIMIT !== '' && Number(conf.DAILY_ENTRY_LIMIT) > 0) {
    aOn = true; acct = Math.max(0, Math.floor(Number(conf.DAILY_ENTRY_LIMIT)));
  }
  if (!gOn && !aOn) return { allowed: true, global: 0, acct: 0 };
  const c = readEntryCounter();
  const aUsed = inst ? (c.accounts[inst.address] || 0) : 0;
  if (gOn && c.total >= global) {
    return { allowed: false, reason: global === 0 ? '全局每日场次限制为 0 场(不允许入场；要不限请关闭每日场次限制)' : `全局每日 ${global} 场已用完(今日 ${c.total})`, used: c.total, limit: global };
  }
  if (aOn && aUsed >= acct) {
    return { allowed: false, reason: acct === 0 ? '本账号每日场次限制为 0 场(不允许入场；要跟随全局请清除账号限制)' : `本账号每日 ${acct} 场已用完(今日 ${aUsed})`, used: aUsed, limit: acct };
  }
  return { allowed: true, global, acct, used: c.total, aUsed };
}
// 入场成功后调用(确认 status=1)；写入失败也不阻断，仅告警。
function recordEntry(inst) {
  if (DRY_RUN) return null;   // 演练不上链，不计入真实场次
  const c = readEntryCounter();
  c.total = (c.total || 0) + 1;
  const nowIso = new Date().toISOString();
  c.updatedAt = nowIso; c.lastEntryAt = nowIso;
  c.accountsAt = c.accountsAt || {};
  c.accounts = c.accounts || {};
  if (inst && inst.address) { c.accounts[inst.address] = (c.accounts[inst.address] || 0) + 1; c.accountsAt[inst.address] = nowIso; }
  c.entries = Array.isArray(c.entries) ? c.entries : [];
  c.entries.push({ at: nowIso, day: todayKey(), address: inst && inst.address ? inst.address : null, scope: 'v9' });
  if (c.entries.length > 500) c.entries = c.entries.slice(-200);
  writeEntryCounter(c);
  return c;
}

// v1.9.0: FStar 每日场次是独立计数（不占母币 V9 的 DAILY_ENTRY_LIMIT，也不受其限制）。
// 0 = 不额外限制（FStar 链上每日放场额度、每地址每轮 1 席、官方熔断始终有效）。
const FSTAR_COUNTER_FILE = path.join(ROOT, 'fstar-entry-counter.json');
function readFStarEntryCounter() {
  const today = todayKey();
  try {
    const o = JSON.parse(fs.readFileSync(FSTAR_COUNTER_FILE, 'utf8'));
    if (o && o.date === today && typeof o.total === 'number' && o.accounts && typeof o.accounts === 'object') return o;
  } catch (e) { /* 不存在/损坏 -> 从零开始 */ }
  return { date: today, total: 0, accounts: {} };
}
function writeFStarEntryCounter(c) {
  const tmp = FSTAR_COUNTER_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, FSTAR_COUNTER_FILE);
  } catch (e) {
    warnOnce('SYS', 'FStar 每日场次计数写入失败: ' + formatError(e).slice(0, 100), 60000);
    try { fs.unlinkSync(tmp); } catch (e2) { }
  }
}
// v1.11.0: FSTAR_DAILY_ENTRY_LIMIT_ENABLED=false 才是不限；开启时数值 0 就是 0 场(不允许入场)。
function checkFStarEntryLimit(inst) {
  if (CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED !== true) return { allowed: true, limit: 0 };
  const limit = Math.max(0, Math.floor(Number(CFG.FSTAR_DAILY_ENTRY_LIMIT) || 0));
  const c = readFStarEntryCounter();
  if (c.total >= limit) return { allowed: false, reason: limit === 0 ? 'FStar 每日场次限制为 0 场(不允许入场；要不限请关闭限制)' : `FStar 每日 ${limit} 场已用完(今日 ${c.total})`, used: c.total, limit };
  return { allowed: true, used: c.total, limit };
}
function recordFStarEntry(inst) {
  if (DRY_RUN) return null;
  const c = readFStarEntryCounter();
  c.total = (c.total || 0) + 1;
  const nowIso = new Date().toISOString();
  c.updatedAt = nowIso; c.lastEntryAt = nowIso;
  c.accountsAt = c.accountsAt || {};
  if (inst && inst.address) { c.accounts[inst.address] = (c.accounts[inst.address] || 0) + 1; c.accountsAt[inst.address] = nowIso; }
  c.entries = Array.isArray(c.entries) ? c.entries : [];
  c.entries.push({ at: nowIso, day: todayKey(), address: inst && inst.address ? inst.address : null, scope: 'fstar' });
  if (c.entries.length > 500) c.entries = c.entries.slice(-200);
  writeFStarEntryCounter(c);
  return c;
}

// ---------------- 抢单 ----------------
async function getExpectedRound(inst, room) {
  try {
    const r = BigInt(await readConsensus(p => queueOf(p).expectedRound(room), 'expectedRound', inst.node));
    if (r <= 0n) {
      warnOnce(inst.address, `[房间${room}] expectedRound=0（本轮尚未开放），跳过`, 60000);
      return null;
    }
    return r;
  } catch (e) {
    warnOnce(inst.address, `[房间${room}] 读取 V9 expectedRound 失败，跳过: ${formatError(e).slice(0, 140)}`, 30000);
    return null;
  }
}
// V9 母币分支(独立函数: 由 snipeWithState 与 FStar 分支并行执行)
async function snipeV9WithState(inst, rooms) {
  for (const room of CFG.ROOMS) {
    const st = rooms[room];
    if (!st) continue;
    const count = st.count;
    if (st.state !== 0) continue;                    // 0=进行中
    if (count < inst.min || count >= inst.max) continue;

    const now = Math.floor(Date.now() / 1000);
    if (now < st.startTime + inst.delayMs / 1000) continue;

    const key = `${room}:${st.rId}`;
    if (inst.acted.has(key)) continue;
    if (!st.enabled) { warnOnce(inst.address, `${roomLabel(room, st.ticketPrice)} 已停用，跳过`, 300000); continue; }
    // v1.14.0 #3: 钱包被标记"达到官方每日限制"(仅标记当天，次日 UTC+8 自动取消)期间跳过入场，第二天自动恢复
    if (isWalletDailyLimited(inst, 'v9')) {
      warnOnce(inst.address, `[${roomLabel(room, st.ticketPrice)}] 跳过入场: 钱包每日限制标记中(V9 官方每日限制, 至 ${inst.dailyLimited ? new Date(inst.dailyLimited.until).toISOString() : '次日'} UTC+8 自动取消)`, 300000);
      continue;
    }
    // v1.10.0: 官方 V9 每日场次上限已满(UTC+8 日界)：不再申请许可，也不发必然 revert 的交易
    if (st.dailyLimitReached) {
      warnOnce(inst.address, `[${roomLabel(room, st.ticketPrice)}] V9 官方每日场次已用完(${st.todayRounds}/${st.dailyLimit})，跳过本轮，次日(UTC+8)自动重置`, 300000);
      // v1.14.0 #3: 达到官方每日限制 → 钱包标记为不可用(只标记一天，第二天 UTC+8 00:00 自动取消)
      markWalletDailyLimited(inst, { scope: 'v9', reason: `V9 官方每日场次已用完(${st.todayRounds}/${st.dailyLimit})` });
      continue;
    }
    // 注意不能用 !st.ticketPrice 判断: 0n 在 JS 里是 falsy，票价真为 0 时会被误判成"读不到票价"
    if (st.ticketPrice === null || st.ticketPrice === undefined) {
      errOnce(inst.address, `[房间${room}] 读不到票价(roomConfigs 返回空)，跳过本轮。排查: 该房间是否已在链上配置`, 300000);
      continue;
    }
    const tag = roomLabel(room, st.ticketPrice);

    // v1.9.0: 官方 V9 风控熔断期间不发起新入场（读取失败按熔断处理）。
    if (await isCircuitTripped('v9')) continue;

    // v1.11.0: 每日场次限制提前到资金/授权之前检查 —— 达到上限(含 0 场)时不再白白发授权交易，零交易跳过。
    const lim = checkEntryLimit(inst);
    if (!lim.allowed) {
      warnOnce(inst.address, `[${tag}] 跳过入场: ${lim.reason}`, 300000);
      continue;
    }

    if (!(await ensureFunds(inst, st.ticketPrice, room))) { continue; }

    // v1.9.0: V9 入场必须先取得官方一次性许可。许可绑定 expectedRound(room)；
    // 任何失败都只跳过本轮，不提交不带许可的旧 enterQueue 交易。
    const expRound = await getExpectedRound(inst, room);
    if (expRound === null) continue;
    let v9permit = null;
    // v1.12.0: 代理容量闸门 + 经代理出口 + 证据归因（未配置代理池时 = 旧行为直连）
    const pr = await acquirePermitViaOps(inst, { profile: 'v9', room, expectedRound: expRound.toString(), tag });
    if (pr.queued) continue;   // 代理容量已满 → 本轮排队等待冷却/轮换（不会在同一 IP 超额发证）
    if (!pr.ok) {
      if (V9OPS && typeof V9OPS.isDailyLimitError === 'function' && V9OPS.isDailyLimitError(pr.error)) {
        markWalletDailyLimited(inst, { scope: 'v9', reason: 'V9 许可接口返回官方每日限制: ' + formatError(pr.error).slice(0, 120) });
        warnOnce(inst.address, `[${tag}] V9 官方每日限制(许可接口) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`, 300000);
        continue;
      }
      warnOnce(inst.address, `[${tag}] V9 许可申请失败，本轮跳过(未发交易): ${formatError(pr.error).slice(0, 200)}`, 30000);
      continue;
    }
    v9permit = pr;
    if (!v9permit || !v9permit.permit || !v9permit.signature) {
      warnOnce(inst.address, `[${tag}] V9 许可响应不完整，本轮跳过`, 30000);
      continue;
    }
    inst.acted.add(key);
    const txRes = await sendTxResult(inst, {
      label: `[${tag}] V9 许可入场(当前 ${count} 人, 轮次 ${expRound})`,
      contract: inst.queue,
      method: 'enterQueueWithPermit',
      args: [
        room,
        inst.referrer,
        [v9permit.permit.player, v9permit.permit.room, BigInt(v9permit.permit.round), BigInt(v9permit.permit.expiry), BigInt(v9permit.permit.nonce)],
        v9permit.signature
      ]
    });
    if (txRes.ok) recordEntry(inst);       // 确认上链成功才计场次
    else if (txRes.failure === 'daily-limit') {
      // v1.14.0 #3: 链上 revert "daily round limit" → 官方每日限制 → 钱包标记仅当天
      markWalletDailyLimited(inst, { scope: 'v9', reason: `V9 链上 revert: daily round limit (${tag})` });
      info(inst.address, `[${tag}] V9 入场被链上每日限制拒绝(daily round limit) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`);
    } else if (txRes.failure === 'business-permanent') {
      // v1.10.0: 链上业务规则明确拒绝(已入场/已满/每日上限等) —— 保留 acted，本轮不再重复申请许可
      info(inst.address, `[${tag}] V9 入场被链上业务规则拒绝，本轮不再重试(不重复申请许可)`);
    } else inst.acted.delete(key);     // 其他失败(许可/网络/超时)允许下一块重试
  }
}
async function snipeWithState(inst, rooms, fstarRooms = null) {
  // v1.13.0 (2.txt): 只有游戏钱包参与入场；资金账户(列表账号)只出资，严禁直接用于游戏。
  // 日终已归集(swept)/被隔离(quarantined)的钱包在重新注资前也不入场。
  if (!inst || inst.busy || !inst.canPlay || inst.quarantined || inst.swept) return;
  inst.busy = true;
  try {
    // v1.11.0: 子母币同时开场时【并行处理】，不再先跑完 V9 再跑 FStar。
    // 许可申请/浏览器页面请求等网络等待两路同时进行；真正发交易时由 inst.mutex 串行，nonce 仍安全。
    const runV9 = (async () => {
      if (!rooms) return;
      try { await snipeV9WithState(inst, rooms); }
      catch (e) {
        err(inst.address, '抢单流程异常: ' + formatError(e));
        err(inst.address, '抢单流程排查: 若持续报错，先用 --selftest 检查合约地址/ABI/余额/授权');
      }
    })();
    // v1.9.0: 子币 FStar（星辰计划）在同一账号/同一脚本/同一受管浏览器中联动入场。
    // 它使用自己的房间、FTS 门票、FStar 许可 API 与 FStar 风控；失败不阻塞母币 V9。
    const runFstar = (async () => {
      if (!(CFG.FSTAR_ENABLED && fstarRooms)) return;
      try { await snipeFStarWithState(inst, fstarRooms); }
      catch (e) { err(inst.address, 'FStar 抢场异常(不影响 V9): ' + formatError(e)); }
    })();
    await Promise.all([runV9, runFstar]);
  } finally {
    inst.busy = false;
    if (inst.acted.size > 300) inst.acted = new Set([...inst.acted].slice(-100));
    if (inst.fstarActed && inst.fstarActed.size > 300) inst.fstarActed = new Set([...inst.fstarActed].slice(-100));
  }
}

// ---------------- v1.9.0: FStar（FTS STAR 星辰计划）入场 ----------------
// 官方流程（2026-12-19 从 /fstar/ bundle 核对）：
//   /api/fstar-permit challenge → personal_sign → session(24h) → permit(403 CAPTCHA_REQUIRED/FAILED)
//   → 校验 expectedRound(room) → FStar lotteryQueue.enterQueueWithPermit(room, permitTuple, signature)
// 门票是用母币 FTS 支付，需先把**恰好本轮票价**的 FTS 授权给 FStar 队列；FStar 无 referrer 参数。
async function ensureFStarFunds(inst, ticketFts, room) {
  const tag = fstarRoomLabel(room, ticketFts);
  let bal = 0n;
  try {
    bal = BigInt(await readConsensus(p => fstarFtsOf(p).balanceOf(inst.address), 'ftsBalance', inst.node));
  } catch (e) {
    warnOnce(inst.address, `[${tag}] 读取 FTS(母币门票)余额失败: ${formatError(e).slice(0, 140)}`, 60000);
    return false;
  }
  if (bal < ticketFts) {
    // v1.13.0 (2.txt): 游戏钱包缺 FTS 门票 → 先由所属资金账户(列表账号)按需补足差额
    if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
      const short = ticketFts - bal;
      const topped = await funderTopUp(inst, { fts: short, reason: `FStar 门票 ${tag}` });
      if (topped) { try { bal = BigInt(await readConsensus(p => fstarFtsOf(p).balanceOf(inst.address), 'ftsBalance', inst.node)); } catch (e) { } }
    }
    // v1.11.0: 灵活资金决策覆盖子币 FTS 流转 —— 打 FStar 缺 FTS 时同样从富余账号凑
    if (bal < ticketFts && CFG.FLEX_ENABLED) {
      await tryFlexTopUp(inst, 0n, 0n, ticketFts);
      try { bal = BigInt(await readConsensus(p => fstarFtsOf(p).balanceOf(inst.address), 'ftsBalance', inst.node)); } catch (e) { }
    }
    if (bal < ticketFts) {
      warnOnce(inst.address, `[${tag}] FTS 余额不足: 本轮需要 ${ethers.formatUnits(ticketFts, 18)} FTS，当前 ${ethers.formatUnits(bal, 18)} -> 跳过 FStar 本轮（不影响 V9 母币）`, 300000);
      return false;
    }
  }
  // BNB gas 只用于发交易；沿用 V9 的 60s 缓存。不足时同样走灵活决策匀 gas。
  try {
    if (!inst.bnbCache || Date.now() - inst.bnbCache.at > 60000) {
      inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
    }
    const gasNeed = ethers.parseEther(String(CFG.MIN_BNB_GAS));
    if (inst.bnbCache.v < gasNeed) {
      if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
        const shortB = gasNeed - inst.bnbCache.v;
        const wantB = shortB + shortB / 5n;
        const topped = await funderTopUp(inst, { bnb: wantB, reason: `gas ${tag}` });
        if (topped) inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
      if (inst.bnbCache.v < gasNeed && CFG.FLEX_ENABLED) {
        await tryFlexTopUp(inst, 0n, gasNeed, 0n);
        inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
    }
    if (inst.bnbCache.v < gasNeed) warnOnce(inst.address, `[${tag}] BNB 余额偏低(gas): ${ethers.formatEther(inst.bnbCache.v)} BNB（建议 > ${CFG.MIN_BNB_GAS}）`, 300000);
  } catch (e) { /* 非致命 */ }
  let allowance = 0n;
  try {
    allowance = BigInt(await readConsensus(p => fstarFtsOf(p).allowance(inst.address, CFG.FSTAR_QUEUE_ADDR), 'ftsAllowance', inst.node));
  } catch (e) {
    warnOnce(inst.address, `[${tag}] 读取 FTS 授权失败: ${formatError(e).slice(0, 140)}`, 60000);
    return false;
  }
  if (allowance >= ticketFts) return true;
  // v1.11.0: 与 V9 统一授权策略 —— 默认无限授权 MaxUint256；被拒回落官网页面默认档位(10 场票价)
  const ok = await approveEntryAllowance(inst, {
    tag, label: 'FTS', tokenContract: inst.ftsToken, spender: CFG.FSTAR_QUEUE_ADDR,
    ticketPrice: ticketFts, bal, need: ticketFts, allowance, isFstar: true
  });
  if (!ok) warnOnce(inst.address, `[${tag}] FTS 授权失败，本轮跳过 FStar（不影响 V9）`, 60000);
  return ok;
}

async function snipeFStarWithState(inst, rooms) {
  if (!inst || !CFG.FSTAR_ENABLED || !rooms) return;
  if (!inst.fstarActed) inst.fstarActed = new Set();
  // v1.14.0 #3: 钱包处于 FStar 官方每日限制标记中(仅标记当天，次日 UTC+8 自动取消) → 今日不再尝试
  if (isWalletDailyLimited(inst, 'fstar')) {
    warnOnce(inst.address, `[FStar] 跳过 FStar 入场: 钱包每日限制标记中(FStar 官方每日限制, 至 ${inst.dailyLimited ? new Date(inst.dailyLimited.until).toISOString() : '次日'} UTC+8 自动取消)`, 300000);
    return;
  }
  // 官方每日场次已用完(所有启用房间 roundsRemainingToday=0) → 钱包标记每日限制，仅标记一天
  if (!Object.keys(rooms).length && fstarRuntimeState.allExhausted && Date.now() - fstarRuntimeState.at < 15000) {
    markWalletDailyLimited(inst, { scope: 'fstar', reason: 'FStar 官方每日场次已用完(roundsRemainingToday=0)' });
    warnOnce(inst.address, '[FStar] 官方每日场次已用完(roundsRemainingToday=0) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)', 300000);
    return;
  }
  for (const room of CFG.FSTAR_ROOMS) {
    const st = rooms[room];
    if (!st) continue;
    if (st.state !== 0) continue;                         // 0=开放入场
    if (st.maxCapacity && st.count >= st.maxCapacity) continue;
    if (st.count < inst.min || st.count >= inst.max) continue;   // 与 V9 共用抢位区间
    const now = Math.floor(Date.now() / 1000);
    if (now < st.startTime + inst.delayMs / 1000) continue;      // 与 V9 共用延迟设置
    const key = `${room}:${st.rId}`;
    if (inst.fstarActed.has(key)) continue;
    if (st.ticketFts === null || st.ticketFts === undefined) continue;
    const ticketFts = BigInt(st.ticketFts);
    if (ticketFts <= 0n) continue;
    const tag = fstarRoomLabel(room, ticketFts);

    if (await isCircuitTripped('fstar')) continue;
    const lim = checkFStarEntryLimit(inst);
    if (!lim.allowed) {
      warnOnce(inst.address, `[${tag}] 跳过 FStar 入场: ${lim.reason}`, 300000);
      continue;
    }
    // 每轮每地址 1 席：开奖前先链上确认未参加过本轮，避免把普通 revert 当故障刷屏。
    try {
      const joined = await mgr.rpc(p => fstarQueueOf(p).getUserRoundStatus(room, st.rId, inst.address), null, inst.node);
      if (joined && joined.joined) { inst.fstarActed.add(key); continue; }
    } catch (e) {
      warnOnce(inst.address, `[${tag}] 读取 FStar 本轮参与状态失败，本轮跳过: ${formatError(e).slice(0, 140)}`, 60000);
      continue;
    }

    if (!(await ensureFStarFunds(inst, ticketFts, room))) continue;

    let permit = null;
    // v1.12.0: 代理容量闸门 + 经代理出口 + 证据归因（与 V9 共用同一代理池/容量计数）
    const fpr = await acquirePermitViaOps(inst, { profile: 'fstar', room, expectedRound: String(st.rId), tag });
    if (fpr.queued) continue;
    if (!fpr.ok) {
      if (V9OPS && typeof V9OPS.isDailyLimitError === 'function' && V9OPS.isDailyLimitError(fpr.error)) {
        markWalletDailyLimited(inst, { scope: 'fstar', reason: 'FStar 许可接口返回官方每日限制: ' + formatError(fpr.error).slice(0, 120) });
        warnOnce(inst.address, `[${tag}] FStar 官方每日限制(许可接口) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`, 300000);
        continue;
      }
      warnOnce(inst.address, `[${tag}] FStar 许可申请失败，本轮跳过(未发交易): ${formatError(fpr.error).slice(0, 200)}`, 30000);
      continue;
    }
    permit = fpr;
    if (!permit || !permit.permit || !permit.signature) {
      warnOnce(inst.address, `[${tag}] FStar 许可响应不完整，本轮跳过`, 30000);
      continue;
    }
    inst.fstarActed.add(key);
    // FStar 的 enterQueueWithPermit 没有 referrer 参数；签名许可绑 player/room/round/expiry/nonce。
    const txRes = await sendTxResult(inst, {
      label: `[${tag}] FStar 许可入场(当前 ${st.count} 人, 轮次 ${st.rId})`,
      contract: inst.fstarQueue,
      method: 'enterQueueWithPermit',
      args: [
        room,
        [permit.permit.player, permit.permit.room, BigInt(permit.permit.round), BigInt(permit.permit.expiry), BigInt(permit.permit.nonce)],
        permit.signature
      ]
    });
    if (txRes.ok) recordFStarEntry(inst);
    else if (txRes.failure === 'daily-limit') {
      markWalletDailyLimited(inst, { scope: 'fstar', reason: `FStar 链上 revert: daily round limit (${tag})` });
      info(inst.address, `[${tag}] FStar 入场被链上每日限制拒绝(daily round limit) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`);
    } else if (txRes.failure === 'business-permanent') {
      info(inst.address, `[${tag}] FStar 入场被链上业务规则拒绝，本轮不再重试(不重复申请许可)`);
    } else inst.fstarActed.delete(key);
  }
}

// ---------------- 领取返利 ----------------
// roundInfo 全局缓存: 已结算轮次的信息永远不变，同一个 (房间,轮次) 只查一次。
// 多账号共享这份缓存，请求量从 O(账号 × 房间 × 轮次) 降到 O(房间 × 轮次)。
const roundInfoCache = new Map();
async function getRoundInfo(inst, room, r) {
  const key = `${room}:${r}`;
  const hit = roundInfoCache.get(key);
  // 已结算(state!=0) -> 永久复用；进行中 -> 10 秒内复用
  if (hit && (hit.settled || Date.now() - hit.at < 10000)) return hit;
  const info2 = await mgr.rpc(p => queueOf(p).roundInfo(room, r), null, inst && inst.node);
  const state = Number(info2.state);
  const rec = {
    at: Date.now(),
    count: Number(info2.count),
    state,
    winners: (info2.winners || []).map(w => String(w).toLowerCase()),
    settled: state !== 0
  };
  roundInfoCache.set(key, rec);
  if (roundInfoCache.size > 3000) {
    [...roundInfoCache.keys()].slice(0, 1000).forEach(k => roundInfoCache.delete(k));
  }
  return rec;
}

// 领取失败退避: 同一 (房间,轮次) 反复 revert 时，避免每 20 秒重发一笔交易白烧 gas。
// 连续失败次数越多，冷却越久(指数退避，封顶 30 分钟)。成功/业务终态会清除。
const claimFail = new Map();   // key = address:room:round -> {n, until}
function claimCooling(inst, ck) {
  const k = inst.address + ':' + ck;
  const v = claimFail.get(k);
  return v && v.until > Date.now();
}
function claimMarkFail(inst, ck) {
  const k = inst.address + ':' + ck;
  const v = claimFail.get(k) || { n: 0, until: 0 };
  v.n++;
  // 1次=30s, 2次=2min, 3次=8min... 封顶30min
  v.until = Date.now() + Math.min(30 * 60000, 30000 * Math.pow(4, v.n - 1));
  claimFail.set(k, v);
  if (claimFail.size > 3000) { const now = Date.now(); for (const [kk, vv] of claimFail) if (vv.until < now) claimFail.delete(kk); }
}
function claimClearFail(inst, ck) { claimFail.delete(inst.address + ':' + ck); }

async function claimLoop(inst) {
  while (true) {
    try {
      for (const room of CFG.ROOMS) {
        let rId = NaN;
        try {
          rId = Number(await mgr.rpc(p => queueOf(p).currentRound(room), null, inst.node));
        } catch (e) {
          // 读当前轮次失败(多半是 DNS/网络抖动)不能让整个领取流程中断，
          // 否则一个房间失败会把其他房间该领的钱也一起拖没。
          if (isNetworkErr(e)) warnOnce(inst.address, `[房间${room}] 读取当前轮次失败(网络)，本轮跳过稍后重试: ${formatError(e).slice(0, 120)}`, 60000);
          else err(inst.address, `[房间${room}] 读取当前轮次失败: ${formatError(e)}`);
          continue;
        }
        // v1.8.6: 轮次编号从 1 开始(currentRound=0 = 还没开过任何轮)。
        // 旧写法 rId=0 时仍会扫 round 0，roundInfo(room,0) 必然 revert，
        // 每 20 秒白打一次 RPC 还刷一条错误日志。
        if (!Number.isFinite(rId) || rId <= 0) continue;
        const start = Math.max(1, rId - CFG.CLAIM_LOOKBACK);
        // 重要: 不再用 state === 2 过滤。进行中(state 0)的轮次同样可能允许退款，
        // 只按 "本轮有人(count>0) 且 我不是中奖者" 粗筛，能不能领一律交给
        // staticCall 预检决定 —— 这样才不会漏掉任何一笔退款。
        // 注意用 <= : 当前轮次(rId)也要扫。
        let netErrs = 0;
        for (let r = start; r <= rId; r++) {
          const ck = `${room}:${r}`;
          // 已处理过的轮次直接跳过，连 roundInfo 都不查 —— 这是省掉绝大部分请求的关键
          if (inst.claimed.has(ck)) continue;
          // 连续 revert 的轮次在冷却期内跳过，避免每 20 秒重发交易白烧 gas
          if (claimCooling(inst, ck)) continue;
          let rec;
          try { rec = await getRoundInfo(inst, room, r); }
          catch (e) {
            // 网络断了就别硬扫剩下的几十轮了，换节点、本轮房间直接跳过
            if (isNetworkErr(e)) {
              netErrs++;
              if (netErrs >= 2) { warnOnce(inst.address, `[房间${room}] 连续读取轮次失败(网络)，本轮跳过`, 60000); break; }
            }
            continue;
          }
          netErrs = 0;
          if (rec.count <= 0) continue;         // 空轮次，无人可退
          const isWinner = rec.winners.includes(inst.address.toLowerCase());

          // 中奖者: v8 的奖励是"矿机额度"(claimWin)，不再是退款。
          // 注意: 中奖与否由 Chainlink VRF 随机决定，客户端无法干预，只能决定领不领。
          if (isWinner) {
            if (!CFG.CLAIM_WIN) {
              if (rec.state !== 0) inst.claimed.add(ck);
              continue;
            }
            // v1.11.0: minFtsOut 不再固定 0 —— 与官网一致取 max(协议下限 winClaimFloorFts, USDT→FTS 报价×(1-滑点))
            let cfgRoom = null;
            try { cfgRoom = await getRoomCfg(room); } catch (e) { }
            const minFtsOut = await computeV9ClaimWinMinOut(inst, room, cfgRoom && cfgRoom.ticketPrice ? BigInt(cfgRoom.ticketPrice) : 0n);
            let canWin = true;
            try {
              await mgr.rpc(p => queueOf(p).claimWin.staticCall(room, r, minFtsOut, { from: inst.address }), null, inst.node);
            } catch (e) {
              canWin = false;
              const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
              // 仅当 revert 明确是终态(already claimed / 不在本轮 / 非中奖者)才永久跳过；
              // 窗口未开、资金不足、未知原因一律保留，等条件恢复后重试(否则钱到位也永远不领)。
              if (hardFail && rec.state !== 0 && isTerminalClaimSkipReason(e)) inst.claimed.add(ck);
              else if (hardFail) warnOnce(inst.address, `[房间${room}] 轮次${r} 中奖暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e).slice(0, 120)}`, 120000);
              else warnOnce(inst.address, `[房间${room}] 轮次${r} 中奖预检遇到网络问题，稍后重试: ${formatError(e).slice(0, 120)}`, 60000);
            }
            if (!canWin) continue;
            const okWin = await sendTx(inst, {
              label: `[房间${room}] 领取中奖额度 轮次${r}(minFts=${minFtsOut})`,
              contract: inst.queue,
              method: 'claimWin',
              args: [room, r, minFtsOut],
              noWait: true,
              onFailed: () => { inst.claimed.delete(ck); claimMarkFail(inst, ck); }
            });
            if (okWin) { inst.claimed.add(ck); claimClearFail(inst, ck); }
            continue;
          }

          // 预检: 不报错就说明可领。报错(Queue: not in round / claimed 等)静默跳过
          let claimable = true;
          let method = 'claimRefundAndAirdrop';
          try {
            await mgr.rpc(p => queueOf(p).claimRefundAndAirdrop.staticCall(room, r, { from: inst.address }), null, inst.node);
          } catch (e) {
            const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
            if (!hardFail) {
              claimable = false;
              warnOnce(inst.address, `[房间${room}] 轮次${r} 预检遇到网络问题，稍后重试(不标记已领): ${formatError(e).slice(0, 120)}`, 60000);
            } else if (rec.state !== 0 && isTerminalClaimSkipReason(e)) {
              // v1.8.6: 终态短路。第一个方法的 revert 已是终态(not in round / already claimed /
              // not eligible…)，claimRefundOnly 必然同样失败 —— 旧逻辑仍会再打一次 staticCall，
              // 100 账号首轮扫描风暴里这类注定失败的调用占一半(真实链压测 ≈4000 次冗余请求，
              // 是公共节点限流的直接诱因)。终态判定与下方 claimRefundOnly 分支完全同一套正则，
              // 语义不变: 可恢复 revert(如超时轮的 "not refunding")仍会走 claimRefundOnly。
              claimable = false;
              inst.claimed.add(ck);
            } else {
              // "退款+空投"不可用时，可能是超时全员退款轮次(只能退本金) -> 再试 claimRefundOnly
              try {
                await mgr.rpc(p => queueOf(p).claimRefundOnly.staticCall(room, r, { from: inst.address }), null, inst.node);
                method = 'claimRefundOnly';
              } catch (e2) {
                claimable = false;
                const hard2 = e2.code === 'CALL_EXCEPTION' || decodeRevert(e2) !== null;
                // 只有终态(already claimed / 不在本轮 / 无可退)才永久标记；
                // 资金不足、窗口未开、未知 revert 全部保留，钱到位后重试 —— 修复漏领主因。
                if (hard2 && rec.state !== 0 && isTerminalClaimSkipReason(e2)) inst.claimed.add(ck);
                else if (hard2) warnOnce(inst.address, `[房间${room}] 轮次${r} 退款暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e2).slice(0, 120)}`, 120000);
                else warnOnce(inst.address, `[房间${room}] 轮次${r} 退款预检遇到网络问题，稍后重试(不标记已领): ${formatError(e2).slice(0, 120)}`, 60000);
              }
            }
          }
          if (!claimable) continue;

          // 领取不等上链: 广播成功即返回，确认在后台进行。
          // 这样领取不会占用 nonce 锁长达数十秒，抢单雷达始终在线。
          const okTx = await sendTx(inst, {
            label: method === 'claimRefundOnly'
              ? `[房间${room}] 领取退款 轮次${r}(state=${rec.state})`
              : `[房间${room}] 领取返利 轮次${r}(state=${rec.state})`,
            contract: inst.queue,
            method,
            args: [room, r],
            noWait: true,
            // 上链失败撤标记+退避: 撤标记保证不漏领，退避避免连续 revert 每 20 秒白烧 gas
            onFailed: () => { inst.claimed.delete(ck); claimMarkFail(inst, ck); }
          });
          if (okTx) { inst.claimed.add(ck); claimClearFail(inst, ck); }
          else errOnce(inst.address, `[房间${room}] 轮次${r} 预检通过但广播未成功，已保留标记会在下一轮重试(不会漏领)`, 60000);
        }
      }
    } catch (e) {
      if (isNetworkErr(e)) {
        // DNS 掉线/节点全挂: 属于网络层问题，换节点后继续，不要用"合约变了"误导排查
        warnOnce(inst.address, '领取流程遇到网络问题，已换节点，稍后自动重试: ' + formatError(e), 60000);
        await mgr.rotate();
      } else {
        err(inst.address, '领取流程异常: ' + formatError(e));
        errOnce(inst.address, '领取流程排查: currentRound/roundInfo 是否为预期格式; 合约地址或房间号是否变更', 60000);
      }
    }
    if (inst.claimed.size > 500) inst.claimed = new Set([...inst.claimed].slice(-200));
    // 纯定时扫描: 默认 20 秒一轮，随机抖动避免多账号同时打节点
    await sleep(CFG.CLAIM_INTERVAL_MS + Math.random() * 5000);
  }
}

// ---------------- v1.11.0: 领取(母币 V9 + 子币 FStar 统一机制) ----------------
// V9 中奖 claimWin 的 minFtsOut(与官网当前实现一致):
//   max(winClaimFloorFts(room) 协议下限, router.getAmountsOut(ticketPrice,[USDT,FTS]) 报价 × (1 - 滑点))
// 任何一步失败时降级: 只剩协议下限 → 用下限；全失败 → 0(旧行为，至少不阻断领取)。
async function computeV9ClaimWinMinOut(inst, room, ticketPrice) {
  const bps = BigInt(Math.min(5000, Math.max(0, Math.floor(Number(CFG.CLAIM_WIN_SLIPPAGE_BPS) || 300))));
  let floor = 0n, quote = 0n;
  try { floor = BigInt(await mgr.rpc(p => queueOf(p).winClaimFloorFts(room), null, inst.node)); } catch (e) { floor = 0n; }
  try {
    if (ticketPrice > 0n) {
      const router = await mgr.rpc(p => queueOf(p).router(), null, inst.node);
      if (router && String(router).toLowerCase() !== ZERO_ADDR) {
        const amounts = await mgr.rpc(p => contractFor(p, router, ROUTER_ABI).getAmountsOut(ticketPrice, [CFG.USDT_ADDR, CFG.FTS_TOKEN_ADDR]), null, inst.node);
        const out = BigInt((amounts && amounts[amounts.length - 1]) || 0n);
        quote = (out * (10000n - bps)) / 10000n;
      }
    }
  } catch (e) { quote = 0n; }
  if (floor > 0n && quote > 0n) return floor > quote ? floor : quote;
  if (floor > 0n) return floor;
  if (quote > 0n) return quote;
  return 0n;
}
// FStar 中奖 claimWin 的 minFstarBought(与官网实现一致):
//   buybackBps() → ftsIn = ticketFts × buybackBps / 10000 → router.getAmountsOut(ftsIn,[FTS,FSTAR]) × (1 - 滑点)
// 失败时与官网一样回落 1n(最小正值，不阻断领取)。
async function computeFStarClaimMinOut(inst, ticketFts) {
  const bps = BigInt(Math.min(5000, Math.max(0, Math.floor(Number(CFG.CLAIM_WIN_SLIPPAGE_BPS) || 300))));
  try {
    let buyback = 6000n;
    try {
      const b = BigInt(await mgr.rpc(p => fstarQueueOf(p).buybackBps(), null, inst.node));
      if (b > 0n && b <= 10000n) buyback = b;
    } catch (e) { buyback = 6000n; }
    const ftsIn = (BigInt(ticketFts) * buyback) / 10000n;
    if (ftsIn <= 0n) return 1n;
    const router = await mgr.rpc(p => fstarQueueOf(p).router(), null, inst.node);
    if (!router || String(router).toLowerCase() === ZERO_ADDR) return 1n;
    const amounts = await mgr.rpc(p => contractFor(p, router, ROUTER_ABI).getAmountsOut(ftsIn, [CFG.FSTAR_FTS_ADDR, CFG.FSTAR_TOKEN_ADDR]), null, inst.node);
    const out = BigInt((amounts && amounts[amounts.length - 1]) || 0n);
    const min = (out * (10000n - bps)) / 10000n;
    return min > 0n ? min : 1n;
  } catch (e) { return 1n; }
}
// FStar 轮次信息缓存: getRoundInfo → state 0=开放中 1=开奖中 2=已开奖 3=退款中
const fstarRoundInfoCache = new Map();
async function getFStarRoundInfo(inst, room, r) {
  const key = `${room}:${r}`;
  const hit = fstarRoundInfoCache.get(key);
  if (hit && (hit.settled || Date.now() - hit.at < 10000)) return hit;
  const info = await mgr.rpc(p => fstarQueueOf(p).getRoundInfo(room, r), null, inst && inst.node);
  const state = Number(info.state);
  const rec = {
    at: Date.now(), state,
    entryCount: Number(info.entryCount),
    startTime: Number(info.startTime),
    winnerClaimDeadline: Number(info.winnerClaimDeadline),
    winners: (info.winners || []).map(w => String(w).toLowerCase()),
    settled: state !== 0 && state !== 1
  };
  fstarRoundInfoCache.set(key, rec);
  if (fstarRoundInfoCache.size > 3000) [...fstarRoundInfoCache.keys()].slice(0, 1000).forEach(k => fstarRoundInfoCache.delete(k));
  return rec;
}
// FStar 子币自动领取(v1.11.0): 与母币 claimLoop 同一套机制(定时扫描/节流冷却/终态短路/staticCall 预检/广播后后台确认)。
// 按官网前端逻辑:
//   state=2 已开奖 & 中奖 → claimWin(room, roundId, minFstarBought)；state=2 & 未中奖 → claimRefundAndAirdrop(room, roundId)
//   state=3 退款中 → claimRefundOnly(room, roundId)；state=0/1 未结算 → 跳过
//   结合 getUserRoundStatus 判断 joined / isWinner / refundClaimed / winClaimed，避免重复领取。
async function fstarClaimLoop(inst) {
  if (!inst.fstarClaimed) inst.fstarClaimed = new Set();
  while (true) {
    try {
      for (const room of CFG.FSTAR_ROOMS) {
        let latest = NaN;
        try {
          latest = Number(await mgr.rpc(p => fstarQueueOf(p).roundCount(room), null, inst.node));
        } catch (e) {
          try { latest = Number(await mgr.rpc(p => fstarQueueOf(p).expectedRound(room), null, inst.node)); }
          catch (e2) {
            if (isNetworkErr(e2)) warnOnce(inst.address, `[FStar·房间${room}] 读取轮次数失败(网络)，本轮跳过: ${formatError(e2).slice(0, 120)}`, 60000);
            else errOnce(inst.address, `[FStar·房间${room}] 读取轮次数失败: ${formatError(e2)}`, 60000);
            continue;
          }
        }
        if (!Number.isFinite(latest) || latest <= 0) continue;
        // roundCount 等于"下一个轮次号"(= expectedRound)；最新一轮可能尚未创建(getRoundInfo 会 revert，自动跳过)
        const start = Math.max(1, latest - CFG.CLAIM_LOOKBACK);
        let netErrs = 0;
        for (let r = start; r <= latest; r++) {
          const ck = `fstar:${room}:${r}`;
          if (inst.fstarClaimed.has(ck)) continue;
          if (claimCooling(inst, ck)) continue;
          let rec;
          try { rec = await getFStarRoundInfo(inst, room, r); }
          catch (e) {
            // 尚未创建的轮次 getRoundInfo 必然 revert(ARRAY_RANGE_ERROR): 正常，不计网络错误
            const hard = e && (e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null || /ARRAY_RANGE|revert/i.test(rpcDetail(e)));
            if (!hard) { netErrs++; if (netErrs >= 2) { warnOnce(inst.address, `[FStar·房间${room}] 连续读取轮次失败(网络)，本轮跳过`, 60000); break; } }
            continue;
          }
          netErrs = 0;
          if (rec.state !== 2 && rec.state !== 3) continue;   // 0 开放中 / 1 开奖中: 未结算
          let status;
          try { status = await mgr.rpc(p => fstarQueueOf(p).getUserRoundStatus(room, r, inst.address), null, inst.node); }
          catch (e) { if (isNetworkErr(e)) { netErrs++; if (netErrs >= 2) break; } continue; }
          const joined = Boolean(status && status.joined);
          const isWinner = Boolean(status && status.isWinner);
          const refundClaimed = Boolean(status && status.refundClaimed);
          const winClaimed = Boolean(status && status.winClaimed);
          if (!joined) { inst.fstarClaimed.add(ck); continue; }
          if (rec.state === 2 && isWinner) {
            if (winClaimed) { inst.fstarClaimed.add(ck); continue; }
            if (!CFG.CLAIM_WIN) { inst.fstarClaimed.add(ck); continue; }   // 与 V9 一致: 关闭中奖领取时放弃该奖励
            const nowSec = Math.floor(Date.now() / 1000);
            if (rec.winnerClaimDeadline > 0 && nowSec > rec.winnerClaimDeadline) { inst.fstarClaimed.add(ck); continue; }
            let cfgRoom = null;
            try { cfgRoom = await getFStarRoomCfg(room); } catch (e) { }
            const ticketFts = cfgRoom && cfgRoom.ticketFts ? BigInt(cfgRoom.ticketFts) : 0n;
            const minOut = await computeFStarClaimMinOut(inst, ticketFts);
            let canWin = true;
            try {
              await mgr.rpc(p => fstarQueueOf(p).claimWin.staticCall(room, r, minOut, { from: inst.address }), null, inst.node);
            } catch (e) {
              canWin = false;
              const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
              if (hardFail && isTerminalClaimSkipReason(e)) inst.fstarClaimed.add(ck);
              else if (hardFail) warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 中奖暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e).slice(0, 120)}`, 120000);
              else warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 中奖预检遇到网络问题，稍后重试: ${formatError(e).slice(0, 120)}`, 60000);
            }
            if (!canWin) continue;
            const okWin = await sendTx(inst, {
              label: `[FStar·房间${room}] 领取中奖奖励 轮次${r}(minOut=${minOut})`,
              contract: inst.fstarQueue, method: 'claimWin', args: [room, r, minOut], noWait: true,
              onFailed: () => { inst.fstarClaimed.delete(ck); claimMarkFail(inst, ck); }
            });
            if (okWin) { inst.fstarClaimed.add(ck); claimClearFail(inst, ck); }
            continue;
          }
          if (refundClaimed) { inst.fstarClaimed.add(ck); continue; }
          let method = rec.state === 3 ? 'claimRefundOnly' : 'claimRefundAndAirdrop';
          let claimable = true;
          try {
            if (method === 'claimRefundOnly') await mgr.rpc(p => fstarQueueOf(p).claimRefundOnly.staticCall(room, r, { from: inst.address }), null, inst.node);
            else await mgr.rpc(p => fstarQueueOf(p).claimRefundAndAirdrop.staticCall(room, r, { from: inst.address }), null, inst.node);
          } catch (e) {
            const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
            if (!hardFail) { claimable = false; warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 预检遇到网络问题，稍后重试(不标记已领): ${formatError(e).slice(0, 120)}`, 60000); }
            else if (isTerminalClaimSkipReason(e)) { claimable = false; inst.fstarClaimed.add(ck); }
            else if (method === 'claimRefundAndAirdrop') {
              try {
                await mgr.rpc(p => fstarQueueOf(p).claimRefundOnly.staticCall(room, r, { from: inst.address }), null, inst.node);
                method = 'claimRefundOnly';
              } catch (e2) {
                claimable = false;
                const hard2 = e2.code === 'CALL_EXCEPTION' || decodeRevert(e2) !== null;
                if (hard2 && isTerminalClaimSkipReason(e2)) inst.fstarClaimed.add(ck);
                else if (hard2) warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 退款暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e2).slice(0, 120)}`, 120000);
                else warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 退款预检遇到网络问题，稍后重试(不标记已领): ${formatError(e2).slice(0, 120)}`, 60000);
              }
            } else {
              claimable = false;
              warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 退款暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e).slice(0, 120)}`, 120000);
            }
          }
          if (!claimable) continue;
          // 与母币一致: 广播成功即返回，确认在后台进行；上链失败撤标记+退避
          const okTx = await sendTx(inst, {
            label: method === 'claimRefundOnly'
              ? `[FStar·房间${room}] 领取退款 轮次${r}(state=${rec.state})`
              : `[FStar·房间${room}] 领取返利 轮次${r}(state=${rec.state})`,
            contract: inst.fstarQueue, method, args: [room, r], noWait: true,
            onFailed: () => { inst.fstarClaimed.delete(ck); claimMarkFail(inst, ck); }
          });
          if (okTx) { inst.fstarClaimed.add(ck); claimClearFail(inst, ck); }
          else errOnce(inst.address, `[FStar·房间${room}] 轮次${r} 预检通过但广播未成功，已保留标记会在下一轮重试(不会漏领)`, 60000);
        }
      }
    } catch (e) {
      if (isNetworkErr(e)) { warnOnce(inst.address, 'FStar 领取流程遇到网络问题，稍后自动重试: ' + formatError(e), 60000); await mgr.rotate(); }
      else err(inst.address, 'FStar 领取流程异常: ' + formatError(e));
    }
    if (inst.fstarClaimed.size > 500) inst.fstarClaimed = new Set([...inst.fstarClaimed].slice(-200));
    await sleep(CFG.CLAIM_INTERVAL_MS + Math.random() * 5000);
  }
}

// ---------------- 组矿机(老额度固定100U / 新版按额度) ----------------
// 背景: 新版矿机额度只能靠中奖(VRF 随机)累积，脚本无法操控。
//   old : 老系统 formLP，老额度 >= 阈值后固定支付 MINER_USD(默认 100U)，与额度多少无关
//   new : 新队列 formLP，USDT 腿按当前额度实额支付(额度多少付多少) + 等值 FTS
//   both: 先新版、再老版(老矿机运行中会挡住新机组装)
function minerTargets() {
  const list = [];
  if (CFG.MINER_MODE === 'new' || CFG.MINER_MODE === 'both') {
    list.push({ key: 'new', label: '新版(按额度实付)', addr: CFG.QUEUE_ADDR, fixed: false });
  }
  if (CFG.MINER_MODE === 'old' || CFG.MINER_MODE === 'both') {
    list.push({ key: 'old', label: `老系统(固定${CFG.MINER_USD}U)`, addr: CFG.MINER_QUEUE_ADDR, fixed: true });
  }
  return list;
}

async function minerLoop(inst) {
  if (!CFG.MINER_ENABLED) return;
  const room = CFG.MINER_ROOM;
  const fixedUsd = ethers.parseUnits(String(CFG.MINER_USD), 18);
  const minBnb = ethers.parseEther(String(CFG.MIN_BNB_GAS));
  const targets = minerTargets().map(t => ({
    ...t,
    done: false,
    lastLogAt: 0,
    contract: t.key === 'new' ? inst.queue : inst.miner
  }));
  if (!targets.length) return;

  while (true) {
    for (const t of targets) {
      if (t.done) continue;
      try {
        const [rc, quota] = await Promise.all([
          mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).roomConfigs(room), null, inst.node),
          mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).pendingQuotaUsd(inst.address), null, inst.node)
        ]);
        const threshold = BigInt(rc.quotaThreshold);
        if (BigInt(quota) < threshold) {
          if (Date.now() - t.lastLogAt > 1800000) {
            t.lastLogAt = Date.now();
            info(inst.address, `[矿机/${t.label}] 额度 ${ethers.formatUnits(quota, 18)}U / 需要 ${ethers.formatUnits(threshold, 18)}U，还差 ${ethers.formatUnits(threshold - quota, 18)}U，暂不组机`);
          }
          continue;
        }
        // 老系统固定 MINER_USD；新版按当前额度实额支付
        const pay = t.fixed ? fixedUsd : BigInt(quota);
        let [usdtBal, allowance, bnb] = await Promise.all([
          mgr.rpc(p => usdtOf(p).balanceOf(inst.address), null, inst.node),
          mgr.rpc(p => usdtOf(p).allowance(inst.address, t.addr), null, inst.node),
          mgr.rpc(p => p.getBalance(inst.address), null, inst.node)
        ]);
        // 仅资金不足时才触发灵活决策(默认关闭=no-op): 凑 USDT / 匀 BNB，补后重读
        if ((usdtBal < pay || bnb < minBnb) && CFG.FLEX_ENABLED) {
          await tryFlexTopUp(inst, usdtBal < pay ? pay : 0n, bnb < minBnb ? minBnb : 0n);
          [usdtBal, allowance, bnb] = await Promise.all([
            mgr.rpc(p => usdtOf(p).balanceOf(inst.address), null, inst.node),
            mgr.rpc(p => usdtOf(p).allowance(inst.address, t.addr), null, inst.node),
            mgr.rpc(p => p.getBalance(inst.address), null, inst.node)
          ]);
        }
        if (usdtBal < pay) {
          warnOnce(inst.address, `[矿机/${t.label}] USDT 不足: 需要 ${ethers.formatUnits(pay, 18)}U，当前 ${ethers.formatUnits(usdtBal, 18)}U，跳过`, 600000);
          continue;
        }
        if (bnb < minBnb) {
          warnOnce(inst.address, `[矿机/${t.label}] BNB 不足以付 gas(${ethers.formatEther(bnb)} < ${CFG.MIN_BNB_GAS})，跳过`, 600000);
          continue;
        }
        if (allowance < pay) {
          info(inst.address, `[矿机/${t.label}] 授权不足(${ethers.formatUnits(allowance, 18)}U)，先授权 ${ethers.formatUnits(pay, 18)} USDT`);
          const okApprove = await sendTx(inst, {
            label: `[矿机/${t.label}] USDT 授权 ${ethers.formatUnits(pay, 18)}`,
            contract: inst.usdt,
            method: 'approve',
            args: [t.addr, pay]
          });
          if (!okApprove) {
            err(inst.address, `[矿机/${t.label}] 授权失败，稍后重试`);
            continue;
          }
        }
        info(inst.address, `[矿机/${t.label}] 额度 ${ethers.formatUnits(quota, 18)}U 已达标，发起 formLP(房间${room}, 另付 ${ethers.formatUnits(pay, 18)}U + 等值 FTS)`);
        const okTx = await sendTx(inst, {
          label: `[矿机/${t.label}] formLP(房间${room}, ${ethers.formatUnits(pay, 18)}U)`,
          contract: t.contract,
          method: 'formLP',
          args: [room],
          noWait: true
        });
        if (okTx) {
          t.done = true;
          ok(inst.address, `[矿机/${t.label}] 组机交易已广播，矿机开始 100 天释放；需要再组请重启脚本`);
        }
      } catch (e) {
        errOnce(inst.address, `[矿机/${t.label}] 流程异常: ` + formatError(e), 120000);
      }
    }
    await sleep(CFG.MINER_CHECK_MS + Math.random() * 8000);
  }
}

async function readMiningPending(inst, v) {
  try {
    return BigInt(await mgr.rpc(p => contractFor(p, v.addr, v.abi)[v.fn](inst.address), null, inst.node));
  } catch (e) {
    // 没矿机时老版合约会直接 revert(无 revert data)，属正常状态，按 0 处理
    if (e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null) return 0n;
    throw e;
  }
}

// ---------------- 矿机产出领取 ----------------
// 原则: 只要 pending > 0 就立刻领，绝不等"释放完/攒到最后一块"再领。
// 规则随时可能调整、私钥可能丢、gas 可能涨——早领早落袋。
async function miningClaimLoop(inst) {
  if (!CFG.MINING_CLAIM) return;
  // v1.8.6: 存地址+ABI 而不是固化的合约对象，读取时绑定到节点池选中的 provider，
  // 换节点/冷却切换后请求真正落到健康节点(写交易 claim 仍走账号钱包)。
  const vaults = [
    { key: 'v8', label: '新版矿机', addr: CFG.MINING_VAULT_ADDR, abi: MINING_V8_ABI, fn: 'pendingOf', w: inst.mining },
    { key: 'legacy', label: '老版矿机', addr: CFG.LEGACY_MINING_ADDR, abi: MINING_LEGACY_ABI, fn: 'pendingReward', w: inst.legacyMining }
  ];
  const lastAt = { v8: 0, legacy: 0 };
  const minBnb = ethers.parseEther(String(CFG.MIN_BNB_GAS));
  while (true) {
    for (const v of vaults) {
      try {
        const pending = await readMiningPending(inst, v);
        if (BigInt(pending) <= 0n) continue;
        const now = Date.now();
        // 同一笔产出 90 秒内不重复提交(交易未上链时 pendingOf 仍是旧值)
        if (now - lastAt[v.key] < 90000) continue;
        const bnb = await mgr.rpc(p => p.getBalance(inst.address), null, inst.node);
        if (bnb < minBnb) {
          warnOnce(inst.address, `[${v.label}] 可领 ${ethers.formatUnits(pending, 18)} FTS，但 BNB 不足付 gas，跳过`, 600000);
          continue;
        }
        info(inst.address, `[${v.label}] 检测到可领取 ${ethers.formatUnits(pending, 18)} FTS，立即领取`);
        const okTx = await sendTx(inst, {
          label: `[${v.label}] 领取矿机产出 ${ethers.formatUnits(pending, 18)} FTS`,
          contract: v.w,
          method: 'claim',
          args: [],
          noWait: true
        });
        if (okTx) lastAt[v.key] = now;
      } catch (e) {
        errOnce(inst.address, `[${v.label}] 领取产出失败: ` + formatError(e), 120000);
      }
    }
    await sleep(CFG.MINING_CLAIM_MS + Math.random() * 6000);
  }
}

// ---------------- 运行期自动更新(空闲窗口) ----------------
// v1.7.1: 启动即检测一次，之后每 UPDATE_CHECK_MS 查一次；发现新版先记下来，
// 等到"没有轮次接近满员 / 没有交易在途 / 没有结算中"的空闲窗口，
// 才替换脚本并 exit 90，由外壳脚本原地重启。
// 超过 UPDATE_MAX_DEFER_MS 仍等不到空闲窗口时只告警，绝不强制打断抢单。
let updatePendingTag = null;
let updatePendingSince = 0;
let updateBusy = false;

function runUpdateCli(args) {
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, 'update.js'), ...args], {
      cwd: __dirname,
      timeout: 45000,
      windowsHide: true
    }, (err, stdout) => resolve(String(stdout || '').trim()));
  });
}

function isBusyForRestart() {
  // unconfirmed>0: 有 noWait 领取已广播但后台确认未完成，此时重启会中断确认(虽可重扫自愈，但多烧 gas)，保守不重启
  if (instances.some(i => (i.inflight || 0) > 0 || i.busy || (i.unconfirmed || 0) > 0)) return true;
  const rooms = sharedCache.rooms;
  if (!rooms) return true;                       // 状态还没读到，保守不重启
  // v1.7.1: 抢位窗口内也视为忙(人数已进入可入场区间)，结算/开轮中同样不重启
  const need = Math.max(1, CFG.SNIPE_MIN_COUNT - CFG.UPDATE_IDLE_MARGIN);
  for (const k of Object.keys(rooms)) {
    const st = rooms[k];
    if (!st.enabled) continue;
    if (st.state !== 0) return true;                                // 结算/开轮中
    if (st.count >= need) return true;                              // 快满员或已在抢位区间
  }
  return false;
}

async function tryApplyUpdate(asset, force) {
  // v1.7.1: 无论是否超时都先问 isBusyForRestart —— 旧版 force=true 会跳过忙碌判断，
  // 在"正在抢单/有交易在途"时强制替换并 exit 90，与"不会打断抢单"的承诺冲突。
  if (isBusyForRestart()) {
    warnOnce('SYS', force
      ? `新版 v${updatePendingTag} 已推迟超过 ${Math.round(CFG.UPDATE_MAX_DEFER_MS / 3600000)} 小时仍等不到空闲窗口；不会强制打断抢单，可择机手动执行 --update`
      : `有新版本 v${updatePendingTag}，当前正在抢单/有交易在途，暂缓更新`, 300000);
    return false;
  }
  info('SYS', `进入空闲窗口，开始更新到 v${updatePendingTag} ...`);
  const out = await runUpdateCli(['--apply', '--current=' + APP_VERSION, '--asset=' + asset]);
  if (/UPDATED\s+(\S+)/.test(out)) {
    ok('SYS', `已更新到 v${RegExp.$1}，准备原地重启...`);
    await sleep(500);
    process.exit(90);
  }
  err('SYS', '自动更新失败: ' + (out || '无输出'));
  return false;
}

async function updateLoop() {
  const asset = process.platform === 'win32' ? 'autofts.ps1' : 'autofts.sh';
  // 启动即检测一次(用户要求): 立刻知道有没有新版本，不用等一个周期。
  // 注意只是"检测+标记"，真正应用仍等空闲窗口(tryApplyUpdate 忙则返回)，不会打断抢单。
  info('SYS', '启动自动检测更新...');
  while (true) {
    try {
      if (updatePendingTag) {
        const force = updatePendingSince && Date.now() - updatePendingSince > CFG.UPDATE_MAX_DEFER_MS;
        await tryApplyUpdate(asset, force);       // 忙就返回 false，按 UPDATE_RETRY_MS 再看
        await sleep(CFG.UPDATE_RETRY_MS);
        continue;
      }
      if (!updateBusy) {
        updateBusy = true;
        const out = await runUpdateCli(['--check', '--current=' + APP_VERSION, '--asset=' + asset]);
        updateBusy = false;
        if (/NEWER\s+(\S+)/.test(out)) {
          updatePendingTag = RegExp.$1;
          updatePendingSince = Date.now();
          info('SYS', `发现新版本 v${updatePendingTag}，将等空闲窗口自动更新(不打断抢单)`);
        } else if (/SKIP_RATE_LIMIT/.test(out)) {
          // 公开仓库未认证请求也会撞 403，提示"需要 token"是误导；这里明确是限流并已退避
          warnOnce('SYS', '自动更新检查遇到 GitHub API 限流，已自动退避；公开仓库无需 token', 3600000);
        } else if (/SKIP_AUTH/.test(out)) {
          warnOnce('SYS', '自动更新跳过: 该仓库需要 GitHub 只读 token（仅私有仓库需要）', 3600000);
        } else if (/SKIP_PRIVATE/.test(out)) {
          warnOnce('SYS', '自动更新跳过: 仓库不存在或无权访问', 3600000);
        }
      }
    } catch (e) {
      updateBusy = false;
      warnOnce('SYS', '自动更新检查异常: ' + formatError(e), 1800000);
    }
    await sleep(CFG.UPDATE_CHECK_MS + Math.random() * 60000);
  }
}

// ---------------- 自检 ----------------
let selftestWallets = [];
async function selftest() {
  console.log(C.b + '\n========== FTS 自检报告 ==========' + C.d);
  console.log(`引擎版本: ${VERSION} | node: ${process.version} | ethers: ${ethers.version}`);
  console.log(`WS 可用: ${ensureWebSocket()} | 队列合约: ${CFG.QUEUE_ADDR} | USDT: ${CFG.USDT_ADDR}`);

  console.log('\n--- 1. RPC 节点探测 ---');
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', formatError(e)); exitFlush(1); return; }
  // v1.13.0: 体检测试也按链上 roomCount() 对齐房间清单(否则看不到官方正在开的 Room 3)
  try { await alignRoomsWithChain('selftest'); } catch (e) { }

  console.log('\n--- 2. 合约存在性 ---');
  for (const [name, addr] of [['QUEUE', CFG.QUEUE_ADDR], ['USDT', CFG.USDT_ADDR], ['MINER_QUEUE', CFG.MINER_QUEUE_ADDR]]) {
    const code = await mgr.rpc(p => p.getCode(addr));
    console.log(`  ${name} ${addr}: ${code && code !== '0x' ? '有合约代码 (长度 ' + code.length + ')' : '❌ 无合约代码，地址可能错误'}`);
  }

  console.log('\n--- 3. 合约方法探测 ---');
  const probe = async (label, fn) => {
    // 每次重试都用 mgr.rpc 传入的 provider 重绑合约，让换节点真正生效
    // (原来 fn() 闭包用固化 provider，重试打的都是同一个坏节点)
    try {
      const v = await mgr.rpc(p => { bindSelftest(p); return withTimeout(fn(), 10000, label); });
      console.log(`  ✅ ${label}: ${String(v).slice(0, 120)}`); return v;
    } catch (e) { console.log(`  ❌ ${label}: ${formatError(e)}`); return null; }
  };
  // 用可随节点轮换重建的合约对象：rotate 后 onRotate 会重绑，避免一直打失效节点
  bindSelftest(mgr.provider);
  await probe('QUEUE.currentRound(0)', () => selftestQueue.currentRound(0));
  await probe('QUEUE.roomCount()', () => selftestQueue.roomCount());
  // 逐个房间体检(0=10U 1=50U 2=100U)，房间不存在/未启用要能一眼看出
  const roomOk = {};
  for (const room of CFG.ROOMS) {
    // 注意: probe 返回的是格式化后的字符串，这里另外取一次原始对象用于判断。
    // 读取失败会重试 3 次，避免一次网络抖动被误判成"房间不存在"
    await probe(`QUEUE.roomConfigs(${room})`, () => selftestQueue.roomConfigs(room).then(c =>
      `ticketPrice=${ethers.formatUnits(c.ticketPrice, 18)} max=${c.maxCapacity} winners=${c.winnerCount} enabled=${c.enabled} daily=${c.dailyRoundLimit}/已开${c.todayRounds}`));
    let cfg = null, lastCfgErr = null;
    for (let a = 0; a < 3 && !cfg; a++) {
      // v1.8.6: 走 mgr.rpc + 选中节点的 provider(原来是固化在 selftestQueue 上的直连，
      // 主节点失效时重试 3 次打的还是同一个坏节点)
      try { cfg = await mgr.rpc(p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI).roomConfigs(room)); } catch (e) { lastCfgErr = e; await sleep(600); }
    }
    if (cfg && cfg.ticketPrice !== undefined && cfg.ticketPrice !== null) {
      const enabled = cfg.enabled;
      const price = Number(ethers.formatUnits(cfg.ticketPrice, 18));
      roomOk[room] = enabled;
      const expect = { 0: 10, 1: 50, 2: 100 }[room];
      if (expect && price !== expect) console.log(`  ⚠️ 房间${room} 链上票价 ${price}U 与预设 ${expect}U 不符，以链上为准`);
      if (!enabled) console.log(`  ⚠️ 房间${room} 链上标记为停用(enabled=false)，脚本会自动跳过`);
      await probe(`QUEUE.currentRound(${room})`, () => selftestQueue.currentRound(room));
      const rid = await mgr.rpc(p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI).currentRound(room)).catch(() => null);
      // currentRound 为 0 表示这个房间还没开过任何一轮，此时查 roundInfo(room,0)
      // 会 revert(ARRAY_RANGE_ERROR)，那是正常的，不该报成 ❌
      if (rid !== null && BigInt(rid) > 0n) {
        await probe(`QUEUE.roundInfo(${room}, ${rid})`, () => selftestQueue.roundInfo(room, rid).then(i =>
          `count=${i.count} state=${i.state} start=${i.startTime} deadline=${i.deadline} winners=${i.winners.length}`));
      } else if (rid !== null) {
        console.log(`  ○ 房间${room} 尚无任何轮次(currentRound=0)，跳过 roundInfo 查询`);
      }
      // 每日轮次上限: 用完后再入场必然 revert，提前说清楚，别让人以为是脚本坏了
      const dLimit = Number(cfg.dailyRoundLimit), dUsed = Number(cfg.todayRounds);
      if (dLimit > 0 && dUsed >= dLimit) {
        console.log(`  ⚠️ 房间${room} 今日轮次已用完 (${dUsed}/${dLimit})，现在入场会 revert "Queue: daily round limit"，需等次日重置`);
      }
    } else {
      roomOk[room] = false;
      console.log(`  ⚠️ 房间${room} 读取失败(已重试 3 次): ${lastCfgErr ? formatError(lastCfgErr) : '返回空'}`);
      console.log(`     含义: 该房间可能未在链上配置，或合约不支持 roomConfigs(${room})。脚本会自动跳过，其他房间不受影响`);
    }
  }
  // 队列合约没有 allowance，这是"兼容性探测"，失败才是预期结果，不该报 ❌
  try {
    await mgr.rpc(p => queueOf(p).allowance(CFG.QUEUE_ADDR, CFG.QUEUE_ADDR));
    console.log('  ✅ QUEUE.allowance 可调用(意外: 该合约本不该有 allowance)');
  } catch (e) {
    console.log('  ○ QUEUE.allowance 不可调用(符合预期: 授权额度以 USDT 合约为准)');
  }
  await probe('USDT.decimals', () => selftestUsdt.decimals());
  await probe('USDT.symbol', () => selftestUsdt.symbol());

  console.log('\n--- 4. 账号检查 ---');
  // 复用 main 已经加载好的钱包列表，不再重复 loadWallets()(否则校验失败信息会打印两遍)
  const wallets = selftestWallets;
  if (!wallets.length) { fatal('CFG', 'wallets.json 中没有有效账号'); exitFlush(1); return; }
  // selftest 是"合约+主账号体检"，不是"全账号余额审计"。
  // 全部账号做本地校验(私钥/地址，零RPC)；只有第 1 个账号做链上余额/授权详细检查。
  // 这样 100 账号也能秒级完成，而不是几分钟(每个账号 3+ 次 RPC)。
  const roomCfgs = {};
  for (const room of CFG.ROOMS) {
    if (!roomOk[room]) continue;
    roomCfgs[room] = await mgr.rpc(p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI).roomConfigs(room)).catch(() => null);
  }
  const minBnb = ethers.parseEther(String(CFG.MIN_BNB_GAS));
  console.log(`  （${wallets.length} 个账号：全部做本地校验，仅第 1 个做链上余额体检，避免几百次 RPC 拖慢自检）`);
  const results = await Promise.all(wallets.map(async (w, wi) => {
    const lines = [];
    let ready = true;
    lines.push(`\n  账号 ${w.ADDRESS}`);
    if (w.wallet.address.toLowerCase() !== w.ADDRESS.toLowerCase()) {
      lines.push('   ❌ 私钥与地址不匹配，跳过');
      return { lines, ready: false };
    }
    if (wi > 0) {
      lines.push('   ✅ 本地校验通过（私钥/地址匹配；余额体检见第 1 个账号，运行时逐账号处理）');
      return { lines, ready };
    }
    try {
      const [bnb, usdt, allow] = await Promise.all([
        mgr.rpc(p => p.getBalance(w.ADDRESS)),
        mgr.rpc(p => new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, p).balanceOf(w.ADDRESS)),
        mgr.rpc(p => new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, p).allowance(w.ADDRESS, CFG.QUEUE_ADDR))
      ]);
      lines.push(`   BNB=${ethers.formatEther(bnb)} | USDT=${ethers.formatUnits(usdt, 18)} | 已授权=${ethers.formatUnits(allow, 18)} (单轮授权模式)`);
      if (bnb < minBnb) {
        lines.push(`   ❌ BNB 不足(当前 ${ethers.formatEther(bnb)} < 阈值 ${CFG.MIN_BNB_GAS})，无法支付 gas，所有交易都会失败`);
        ready = false;
      } else if (bnb < minBnb * 3n) {
        lines.push(`   ⚠️ BNB 偏低(当前 ${ethers.formatEther(bnb)}，阈值 ${CFG.MIN_BNB_GAS})，建议多留一点，否则拥堵时可能不够 gas`);
      }
      for (const room of CFG.ROOMS) {
        const cfg = roomCfgs[room];
        if (!cfg) continue;
        const price = cfg.ticketPrice;
        const okBal = usdt >= price;
        lines.push(`   房间${room}(${ethers.formatUnits(price, 18)}U): USDT ${okBal ? '✅ 够' : '❌ 不够(差 ' + ethers.formatUnits(price - usdt, 18) + ')'}` +
          ` | 授权 ${allow >= price ? '✅ 够' : '⚠️ 需先授权 ' + ethers.formatUnits(price, 18)}`);
        if (!okBal) ready = false;
      }
      if (allow === 0n) lines.push('   ⚠️ 授权为 0，首次入场会自动发起"单轮票价"授权交易');
      if (CFG.MINING_CLAIM) {
        try {
          const [pv, pl] = await Promise.all([
            mgr.rpc(p => contractFor(p, CFG.MINING_VAULT_ADDR, MINING_V8_ABI).pendingOf(w.ADDRESS)),
            mgr.rpc(p => contractFor(p, CFG.LEGACY_MINING_ADDR, MINING_LEGACY_ABI).pendingReward(w.ADDRESS)).catch(e => {
              if (e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null) return 0n;
              throw e;
            })
          ]);
          lines.push(`   矿机产出: 新版可领 ${ethers.formatUnits(pv, 18)} FTS / 老版可领 ${ethers.formatUnits(pl, 18)} FTS` +
            (BigInt(pv) + BigInt(pl) > 0n ? '（>0 会立即领取）' : ''));
        } catch (e) { lines.push('   矿机产出读取失败: ' + formatError(e)); }
      }
      if (CFG.MINER_ENABLED) {
        for (const t of minerTargets()) {
          try {
            const [q, rc] = await Promise.all([
              mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).pendingQuotaUsd(w.ADDRESS)),
              mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).roomConfigs(CFG.MINER_ROOM))
            ]);
            const canForm = BigInt(q) >= BigInt(rc.quotaThreshold);
            const payDesc = t.fixed ? `固定 ${CFG.MINER_USD}U` : `按额度 ${ethers.formatUnits(q, 18)}U`;
            lines.push(`   矿机组装[${t.label}]: 额度 ${ethers.formatUnits(q, 18)}U / 阈值 ${ethers.formatUnits(rc.quotaThreshold, 18)}U -> ` +
              (canForm ? `✅ 可组机(${payDesc})` : '⏳ 额度不足，暂不可组机'));
          } catch (e) { lines.push(`   矿机组装[${t.label}] 读取失败: ` + formatError(e)); }
        }
      }
    } catch (e) {
      lines.push('   ❌ 账号检查失败: ' + formatError(e));
      ready = false;
    }
    return { lines, ready };
  }));
  let allReady = true;
  for (const r of results) { r.lines.forEach(l => console.log(l)); if (!r.ready) allReady = false; }

  console.log('\n--- 5. 交易预演 (不上链，一分钱不花) ---');
  // 预演只验证"合约能否调通、账号是否满足业务规则"，同一合约对任何账号结果一致，
  // 抽查前 3 个即可；100 账号全跑既慢又白费节点请求。
  const PREVIEW_N = Math.min(3, wallets.length);
  console.log(`  （合约预演是全局性的，抽查前 ${PREVIEW_N} 个账号即可，避免 100 账号逐个预演太慢）`);
  for (const w of wallets.slice(0, PREVIEW_N)) {
    for (const room of CFG.ROOMS) {
      let cfg = null;
      try { cfg = await mgr.rpc(p => new ethers.Contract(CFG.QUEUE_ADDR, QUEUE_ABI, p).roomConfigs(room)); } catch (e) { }
      if (!cfg || !cfg.ticketPrice) {
        console.log(`  ○ ${short(w.ADDRESS)} 房间${room} 未启用/未配置，跳过预演(运行时也会自动跳过)`);
        continue;
      }
      if (cfg.enabled === false) {
        console.log(`  ○ ${short(w.ADDRESS)} 房间${room}(${ethers.formatUnits(cfg.ticketPrice, 18)}U) 链上已停用，跳过预演`);
        continue;
      }
      const tag = roomLabel(room, cfg.ticketPrice);
      // v1.9.0: V9 入场必须携带官方一次性许可，selftest 不申请许可、不发交易，因此不再用
      // 旧的 enterQueue staticCall 做“预演”（在 V9 上它必然以 entry permit required revert，
      // 会把正常配置误报成阻塞项）。这里只读 expectedRound/风控，把许可留给运行时。
      try {
        const exp = BigInt(await mgr.rpc(p => queueOf(p).expectedRound(room)));
        const risk = await isCircuitTripped('v9');
        if (exp <= 0n) console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 尚无开放轮次(expectedRound=0)，运行时自动跳过`);
        else if (risk) console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 正在风控熔断，运行时不会入场(等待官方恢复)`);
        else {
          const expInfo = await mgr.rpc(p => queueOf(p).roundInfo(room, exp)).catch(() => null);
          const stateDesc = expInfo ? `state=${expInfo.state} count=${expInfo.count}` : '本轮暂未开放/今日已满';
          console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 expectedRound=${exp} (${stateDesc})；许可与入场不在此预演，将以运行时官方许可为准`);
        }
      } catch (e) {
        console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 预演读取 expectedRound/风控失败(不代表许可失败): ${formatError(e).slice(0, 140)}`);
      }
    }
    for (const room of CFG.ROOMS) {
      if (roomOk[room] === false) continue;
      try {
        const rId = Number(await mgr.rpc(p => queueOf(p).currentRound(room)));
        if (rId <= 0) continue;
        const data = selftestQueue.interface.encodeFunctionData('claimRefundAndAirdrop', [room, rId - 1]);
        await mgr.rpc(p => withTimeout(p.call({ to: CFG.QUEUE_ADDR, from: w.ADDRESS, data }), 10000, 'claim.call'));
        console.log(`  ✅ ${short(w.ADDRESS)} [房间${room}] claimRefundAndAirdrop 预演通过`);
      } catch (e) {
        console.log(`  ℹ️ ${short(w.ADDRESS)} [房间${room}] claim 预演不可用(多为当前无可领轮次，属正常): ${formatError(e).slice(0, 160)}`);
      }
    }
  }

  console.log('\n========== 自检结论 ==========');
  console.log(allReady ? C.g + '✅ 基础只读检查通过，可先执行: ' + LAUNCH + ' --dry-run（V9/FStar 实际入场需运行时申请官方许可、受管浏览器与验证码；--run 会发真实交易）' + C.d : C.y + '⚠️ 存在阻塞项，请根据上方 ❌ 修复后再运行' + C.d);
  exitFlush(allReady ? 0 : 1);
}

// ---------------- 网页自动探测合约地址(v1.11.0: 母币 + 子币 + 市场 + 入场许可方式) ----------------
// 用户只需要设置 GAME_URL(主域名或该域名下任意网页)。探测会从该域名的页面与 JS bundle 中解析:
//   母币 V9: 队列 / 风控 / 入口验证器 / USDT / FTS 代币 / 市场合约 / entry-permit API
//   子币 FStar: 门户 /fstar/、lotteryQueue / FStar 代币 / FTS / 风控 / 验证器 / fstar-permit API
//   入场许可方式: 由 API 路径与 enterQueueWithPermit 的 ABI 签名判定(V9 4 参数含 referrer / FStar 3 参数)
// 所有地址都做链上代码存在性校验，避免抓到假地址；派生 URL 只接受与 GAME_URL 同源的地址。
const WEB_CONTRACT_MAP = {
  QUEUE_ADDR: ['VITE_P2_V9_QUEUE', 'VITE_P2_QUEUE'],
  RISK_CONTROL_ADDR: ['VITE_P2_V9_RISK_CONTROL'],
  ENTRY_VERIFIER_ADDR: ['VITE_P2_V9_ENTRY_VERIFIER'],
  MINER_QUEUE_ADDR: ['VITE_P2_LEGACY_QUEUE', 'VITE_P2_LEGACY_QUEUE_V7'],
  MINING_VAULT_ADDR: ['VITE_P2_MINING'],
  LEGACY_MINING_ADDR: ['VITE_P2_LEGACY_MINING'],
  USDT_ADDR: ['VITE_P2_USDT', 'VITE_USDT_TOKEN', 'VITE_USDT_ADDRESS'],
  FTS_TOKEN_ADDR: ['VITE_P2_TOKEN'],
  MARKET_ADDR: ['VITE_MARKET_ESCROW'],
  // ---- 子币 FStar(官方 /fstar/ 门户 bundle 的 VITE_* 键) ----
  FSTAR_QUEUE_ADDR: ['VITE_LOTTERY_QUEUE'],
  FSTAR_TOKEN_ADDR: ['VITE_FSTAR_TOKEN'],
  FSTAR_FTS_ADDR: ['VITE_FTS_TOKEN'],
  FSTAR_RISK_CONTROL_ADDR: ['VITE_RISK_CONTROL'],
  FSTAR_ENTRY_VERIFIER_ADDR: ['VITE_ENTRY_VERIFIER']
};
// 派生字段(API 路径 / 子币门户): 不是地址，按同源 URL 规则校验。键名来自 bundle 的 VITE_* API 配置。
const WEB_DERIVED_MAP = {
  PERMIT_API_BASE: { keys: ['VITE_ENTRY_PERMIT_API'], literal: '/api/entry-permit', kind: 'api' },
  FSTAR_API_BASE: { keys: ['VITE_FSTAR_PERMIT_API'], literal: '/api/fstar-permit', kind: 'api' },
  FSTAR_GAME_URL: { kind: 'portal', path: '/fstar/' }
};
// 资金相关字段: USDT approve 的 spender、代币合约、老队列、市场合约、FTS 授权 spender(FStar 队列)都直接触达资金。
// 默认禁止网页自动写回 config.json；必须 VITE 映射命中 + 链上校验通过 + 用户显式允许三者同时成立。
// (v1.11.0 运行时自动探测 SITE_DISCOVERY 是另一层: 只内存覆盖，不写 config.json。)
const WEB_FUNDS_KEYS = ['QUEUE_ADDR', 'USDT_ADDR', 'MINER_QUEUE_ADDR', 'MARKET_ADDR', 'FTS_TOKEN_ADDR', 'FSTAR_QUEUE_ADDR', 'FSTAR_FTS_ADDR'];
// ABI 特征 -> 合约字段。VITE 映射缺失/改名时的兜底识别：
// 地址附近(上下文窗口)出现这组函数名，就认定是该类合约。
// v1.7.1: 兜底只用于"提示"，绝不用于写回资金相关字段（见 filterSyncCandidates）。
const ABI_FINGERPRINTS = [
  { field: 'QUEUE_ADDR', need: ['enterQueue', 'roomConfigs'] },
  { field: 'MARKET_ADDR', need: ['nextOrderId', 'fillOrder'] },
  { field: 'MINING_VAULT_ADDR', need: ['pendingOf', 'trancheCount'] },
  { field: 'LEGACY_MINING_ADDR', need: ['pendingReward', 'machineOf'] },
  { field: 'PAIR_ADDR', need: ['getReserves', 'token0'] }
];
// v1.13.0: 站点探测/合约同步统一用普通 Chrome UA(旧版 'FTS-Bot-Contract-Sync' 自我标识为机器人，易被官方风控针对)
const SITE_FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
async function fetchText(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 15000);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: {
        'User-Agent': SITE_FETCH_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(timer); }
}
function absoluteUrl(base, path) {
  try { return new URL(path, base).href; } catch (e) { return null; }
}
// 探测网页返回 {found:{configKey:addr}, all:{VITE_*:addr}, jsUrls}
// 同时抓游戏页和市场页(市场合约 VITE_MARKET_ESCROW 只在市场页 bundle 里)，以及同域的子币门户 /fstar/
// 并发受限的批量抓取: 同一域名下 JS 很多，一次全抓会打爆站点也会拖慢启动
async function fetchMany(urls, limit, timeoutMs) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, urls.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= urls.length) return;
      try { out[idx] = { url: urls[idx], body: await fetchText(urls[idx], timeoutMs || 20000) }; }
      catch (e) { out[idx] = { url: urls[idx], body: null }; }
    }
  });
  await Promise.all(workers);
  return out.filter(x => x && x.body);
}
// 从 HTML 里提取同域链接(页面 + JS)，用于"整个站点都扫一遍"
function extractLinks(html, baseUrl, origin) {
  const pages = [], scripts = [];
  for (const m of html.matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)) {
    const u = absoluteUrl(baseUrl, m[1]);
    if (u && u.startsWith(origin) && !/\.(png|jpg|jpeg|gif|svg|css|ico|woff2?|ttf|pdf|zip)$/i.test(u)) pages.push(u);
  }
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
    const u = absoluteUrl(baseUrl, m[1]);
    if (u && u.startsWith(origin) && /\.js(\?|$)/i.test(u)) scripts.push(u);
  }
  return { pages: [...new Set(pages)], scripts: [...new Set(scripts)] };
}
// 从 JS 正文里提取它 import 的 chunk。
// Vite 产物既可能是 "assets/Xxx-hash.js" 也可能是 "./Xxx-hash.js"，
// 统一按"相对该 JS 自身 URL"解析，再只保留同域结果。
function extractChunks(js, jsUrl, origin) {
  const out = [];
  for (const m of js.matchAll(/["']([^"']+\.js)["']/g)) {
    const raw = m[1];
    if (/^(https?:)?\/\//i.test(raw)) continue;   // 外站绝对地址
    if (/vendor/i.test(raw)) continue;            // 第三方库，无业务地址
    // 路径解析: 以 / 或 assets/ 开头 -> 站根；否则相对当前 JS 所在目录。
    // 不能一律用 jsUrl 解析，否则 assets/X.js 会变成 /assets/assets/X.js(404)。
    let u;
    if (raw.startsWith('/') || raw.startsWith('assets/')) u = absoluteUrl(origin + '/', raw);
    else u = absoluteUrl(jsUrl, raw);
    if (u && u.startsWith(origin)) out.push(u);
  }
  return [...new Set(out)];
}
// 从 bundle 正文里解析: VITE_* 地址映射、API 路径、子币门户路径、入场许可方式(enterQueueWithPermit 参数形态)
function extractViteAddresses(body, found, all) {
  const re = /(VITE_[A-Z0-9_]+)\s*:\s*["'](0x[a-fA-F0-9]{40})["']/g;
  let m;
  while ((m = re.exec(body))) {
    all[m[1]] = m[2];
    for (const [field, keys] of Object.entries(WEB_CONTRACT_MAP)) {
      if (!found[field] && keys.includes(m[1])) found[field] = m[2];
    }
  }
}
function extractDerivedAndPermitInfo(body, jsUrl, origin, acc) {
  // API 路径: 优先 VITE_*_PERMIT_API 配置值，其次 bundle 中直接出现的标准路径字面量
  for (const [field, spec] of Object.entries(WEB_DERIVED_MAP)) {
    if (!spec.keys) continue;
    for (const key of spec.keys) {
      const re = new RegExp(key + "\\s*:\\s*[\"']([^\"']+)[\"']");
      const m = re.exec(body);
      if (m && m[1]) {
        const raw = m[1].trim();
        if (raw.startsWith('/')) acc.apiPaths[field] = raw;
        else {
          try { const u = new URL(raw); if (u.origin === origin) acc.apiPaths[field] = u.pathname; } catch (e) { }
        }
      }
    }
    if (!acc.apiPaths[field] && spec.literal && body.includes('"' + spec.literal + '"')) acc.apiPaths[field] = spec.literal;
  }
  // 子币门户: bundle 位于 /fstar/ 路径下, 或正文出现 VITE_FSTAR_PERMIT_API / VITE_LOTTERY_QUEUE / fstar 门户路径
  try {
    const u = new URL(jsUrl);
    if (/^\/fstar(\/|$)/i.test(u.pathname)) acc.portal = '/fstar/';
  } catch (e) { }
  if (!acc.portal && /"VITE_FSTAR_PERMIT_API"|VITE_LOTTERY_QUEUE|"VITE_FSTAR_TOKEN"/.test(body)) {
    if (acc.fromFstarPage || /\/fstar\//i.test(jsUrl)) acc.portal = '/fstar/';
  }
  // 入场许可方式: 官方 V9 为 4 参数(含 address referrer)、FStar 为 3 参数
  if (/enterQueueWithPermit\s*\(\s*uint8\s+room\s*,\s*address\s+referrer/.test(body)) acc.permit.v9 = 'enterQueueWithPermit(uint8 room, address referrer, permit, bytes signature)';
  if (/enterQueueWithPermit\s*\(\s*uint8\s+room\s*,\s*\(\s*address\s+player/.test(body)) acc.permit.fstar = 'enterQueueWithPermit(uint8 room, permit, bytes signature)';
  if (!acc.permit.legacy && /enterQueue\s*\(\s*uint8\s+room\s*,\s*address\s+referrer\s*\)/.test(body)) acc.permit.legacy = 'enterQueue(uint8 room, address referrer)';
}
// 广域探测: 从用户配置的页面出发(主域名或域名下任意网页)，扫同域页面 + 递归扫 JS chunk，
// 汇总所有 VITE_* 映射；VITE 缺失时用 ABI 特征兜底识别。
// 返回 {found:{configField:addr}, all:{VITE_KEY:addr}, derived:{...}, apiPaths, permitMethods, portal, jsUrls, pagesScanned, viaAbi}
async function probeWebContracts(gameUrl, marketUrl, deep) {
  deep = deep !== false;   // 默认完整扫描；启动时传 false 走轻量(只抓主bundle+一层chunk)
  const startPages0 = [gameUrl, marketUrl].filter(Boolean);
  if (!startPages0.length) throw new Error('未配置游戏/市场网址');
  let origin;
  try { origin = new URL(startPages0[0]).origin; } catch (e) { throw new Error('网址格式错误: ' + startPages0[0]); }
  // 站点任意网页都能作为入口: 统一补全同域的已知入口(游戏页/市场页/子币门户)，去重保序
  // v1.13.0: 轻量模式(启动时)也必须扫子币门户 /fstar/ —— 2026-12-25 官方把 FStar 队列换成了新地址，
  // 只抓主站 bundle 发现不了 VITE_LOTTERY_QUEUE → FStar 会一直打已停用的旧队列(表现为完全没有 FStar 入场)。
  // 主站 /dapp/game 与 /dapp/market 是同一份 SPA 外壳(内容指纹相同，第二个会被去重)，所以轻量模式固定取 [入口页, /fstar/]。
  const startPages = deep
    ? [...new Set([...startPages0.map(u => absoluteUrl(u, u) || u), origin + '/fstar/', origin + '/dapp/game', origin + '/dapp/market'])]
    : [...new Set([absoluteUrl(startPages0[0], startPages0[0]) || startPages0[0], origin + '/fstar/'])];
  const isFstarStart = /\/fstar(\/|$)/i.test(String(gameUrl || '')) || /\/fstar(\/|$)/i.test(String(marketUrl || ''));

  const MAX_PAGES = deep ? 15 : 2, MAX_JS = deep ? 40 : 12;
  const pagesSeen = new Set(), jsSeen = new Set(), jsQueue = [];
  const found = {}, all = {};
  const acc = { apiPaths: {}, permit: {}, portal: isFstarStart ? '/fstar/' : null, fromFstarPage: isFstarStart };
  const addJs = u => { if (u && !jsSeen.has(u) && jsSeen.size + jsQueue.length < MAX_JS) jsQueue.push(u); };

  // 1) 抓起始页 + 同域链接页。SPA 各路由往往返回同一份 HTML，用内容指纹去重避免重复解析。
  const pageQueue = [...startPages];
  const htmlSeen = new Set();
  while (pageQueue.length && pagesSeen.size < MAX_PAGES) {
    const pageUrl = pageQueue.shift();
    if (pagesSeen.has(pageUrl)) continue;
    pagesSeen.add(pageUrl);
    let html;
    try { html = await fetchText(pageUrl, 15000); } catch (e) { continue; }
    if (/\/fstar(\/|$)/i.test(pageUrl)) acc.fromFstarPage = true;
    const fp = html.length + ':' + html.slice(0, 300);
    if (htmlSeen.has(fp)) continue;      // 同一份 SPA 外壳，已解析过
    htmlSeen.add(fp);
    const { pages, scripts } = extractLinks(html, pageUrl, origin);
    // 主 bundle 优先(vendor 太大且无业务地址，跳过)
    scripts.filter(s => !/vendor/i.test(s)).forEach(addJs);
    pages.filter(p => !pagesSeen.has(p)).forEach(p => pageQueue.push(p));
  }

  // 2) 逐层抓 JS，并从 JS 里继续发现 chunk(最多两轮，避免无限递归)
  for (let round = 0; round < 2 && jsQueue.length; round++) {
    const batch = jsQueue.splice(0, jsQueue.length).filter(u => !jsSeen.has(u));
    batch.forEach(u => jsSeen.add(u));
    const bodies = await fetchMany(batch, 10, 25000);
    for (const { url, body } of bodies) {
      extractViteAddresses(body, found, all);
      if (acc.fromFstarPage && !acc.portal) acc.portal = '/fstar/';
      extractDerivedAndPermitInfo(body, url, origin, acc);
      // 继续发现 chunk
      if (round === 0) extractChunks(body, url, origin).filter(u => !jsSeen.has(u)).forEach(addJs);
    }
  }

  // 2b) 从 JS 里提取站内路由(SPA 的导航写在 JS 里，HTML 的 <a> 抓不到)，
  // 再抓这些页面 —— 保证"同域名下任何链接"都覆盖到。
  if (deep && pagesSeen.size < MAX_PAGES) {
    const routeSet = new Set();
    const bodies = await fetchMany([...jsSeen].slice(0, 8), 4, 20000);
    for (const { body } of bodies) {
      for (const m of body.matchAll(/["'`](\/[a-z][a-z0-9/_-]{2,40})["'`]/g)) {
        const p = m[1];
        // 只保留像路由的(排除 assets/静态资源)
        if (/^\/(dapp|dashboard|market|game|claim|ranks|v9|fstar|relief|lp|operator|simulator)/i.test(p) && !/\.(js|css|png|svg|jpg)$/i.test(p)) {
          routeSet.add(p);
        }
      }
    }
    for (const p of routeSet) {
      if (pagesSeen.size >= MAX_PAGES) break;
      const u = absoluteUrl(origin + '/', p);
      if (!u || pagesSeen.has(u)) continue;
      pagesSeen.add(u);
      try {
        const html = await fetchText(u, 12000);
        const { scripts } = extractLinks(html, u, origin);
        scripts.filter(s => !/vendor/i.test(s)).forEach(addJs);
      } catch (e) { }
    }
    // 新发现的 chunk 也抓一遍(补全)
    const extra = jsQueue.splice(0, jsQueue.length).filter(u => !jsSeen.has(u));
    extra.forEach(u => jsSeen.add(u));
    if (extra.length) {
      const more = await fetchMany(extra, 10, 20000);
      for (const { url, body } of more) {
        extractViteAddresses(body, found, all);
        extractDerivedAndPermitInfo(body, url, origin, acc);
      }
    }
  }

  // 3) ABI 特征兜底: 对还没有值的字段，在 JS 里找"地址附近出现特征函数名"的
  const viaAbi = {};
  if (Object.keys(found).length < Object.keys(WEB_CONTRACT_MAP).length) {
    const missing = ABI_FINGERPRINTS.filter(fp => !found[fp.field]);
    if (missing.length) {
      const bodies = await fetchMany([...jsSeen].slice(0, 20), 10, 20000);
      for (const { body } of bodies) {
        for (const fp of missing) {
          if (found[fp.field]) continue;
          const addr = findAddressByFingerprint(body, fp.need);
          if (addr) { found[fp.field] = addr; viaAbi[fp.field] = addr; }
        }
      }
    }
  }
  // 派生字段(只接受同源地址): API 路径 → 绝对 URL；门户 → origin + /fstar/
  const derived = {};
  if (acc.apiPaths.PERMIT_API_BASE) derived.PERMIT_API_BASE = origin + acc.apiPaths.PERMIT_API_BASE;
  if (acc.apiPaths.FSTAR_API_BASE) derived.FSTAR_API_BASE = origin + acc.apiPaths.FSTAR_API_BASE;
  if (acc.portal) derived.FSTAR_GAME_URL = origin + acc.portal;
  const permitMethods = { v9: acc.permit.v9 || null, fstar: acc.permit.fstar || null, legacy: acc.permit.legacy || null };
  return { found, all, derived, apiPaths: acc.apiPaths, permitMethods, portal: acc.portal ? origin + acc.portal : null, origin, jsUrls: [...jsSeen], pagesScanned: pagesSeen.size, viaAbi };
}
// 在 JS 文本里找"上下文含指定函数名"的地址
// v1.7.1: 6000 字符窗口几乎必然命中特征函数名，返回的只是"文本顺序上第一个地址"。
// 收紧到 600 字符，并要求候选唯一；多个候选一律返回 null（宁可不认，不可认错）。
function findAddressByFingerprint(js, needFns) {
  const addrRe = /0x[a-fA-F0-9]{40}/g;
  const hits = [];
  let m;
  while ((m = addrRe.exec(js))) {
    const addr = m[0];
    if (/^0x0{40}$/.test(addr)) continue;
    const ctx = js.slice(Math.max(0, m.index - 600), m.index + 600);
    if (needFns.every(fn => ctx.includes(fn))) hits.push(addr.toLowerCase());
  }
  const uniq = [...new Set(hits)];
  return uniq.length === 1 ? uniq[0] : null;
}
// 校验地址在链上有代码；返回 {key:bool}。
// v1.7.1: 每个 key 都显式写入结果；RPC 失败一律 false（调用方据此拒绝全部写回）。
async function validateContractAddresses(addrs) {
  const out = {};
  await Promise.all(Object.entries(addrs).map(async ([k, a]) => {
    if (!/^0x[a-fA-F0-9]{40}$/.test(a)) { out[k] = false; return; }
    try {
      const code = await mgr.rpc(p => p.getCode(a));
      out[k] = !!(code && code !== '0x');
    } catch (e) { out[k] = false; }
  }));
  return out;
}
// 校验派生 URL(API 基址 / 子币门户): 必须 http(s) 且与 GAME_URL 同源(防网页污染把请求引去外站)。
function validateDerivedUrls(derived, origin) {
  const out = {};
  for (const [k, v] of Object.entries(derived || {})) {
    try {
      const u = new URL(String(v));
      out[k] = (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === origin;
    } catch (e) { out[k] = false; }
  }
  return out;
}

// v1.7.1: 决定哪些网页地址允许写回 config.json（纯函数，可回归测试）。
// 原则: 校验必须显式通过；RPC 不可用(valid 为空)一个都不写；ABI 启发式不碰资金字段；
// 资金字段默认冻结，只有显式配置 WEB_SYNC_ALLOW_FUNDS_KEYS 才放行。
// v1.11.0: 额外支持派生字段(derived/validDerived): 仅接受同源校验通过的 API 基址/子币门户。
function filterSyncCandidates(found, valid, viaAbi, cfg, derived = null, validDerived = null) {
  const accepted = {}, rejected = {};
  const allowFunds = !!(cfg && cfg.WEB_SYNC_ALLOW_FUNDS_KEYS);
  const v = valid || {}, abi = viaAbi || {};
  for (const [k, addr] of Object.entries(found || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) {
      rejected[k] = '非白名单字段'; continue;
    }
    if (v[k] !== true) { rejected[k] = '链上校验未通过或 RPC 不可用'; continue; }
    if (abi[k]) { rejected[k] = 'ABI 启发式结果不写回'; continue; }
    if (WEB_FUNDS_KEYS.includes(k) && !allowFunds) {
      rejected[k] = '资金相关字段默认冻结(WEB_SYNC_ALLOW_FUNDS_KEYS=false)'; continue;
    }
    accepted[k] = addr;
  }
  const vd = validDerived || {};
  for (const [k, val] of Object.entries(derived || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_DERIVED_MAP, k)) { rejected[k] = '非白名单派生字段'; continue; }
    if (vd[k] !== true) { rejected[k] = '站点不同源或 URL 无效'; continue; }
    accepted[k] = val;
  }
  return { accepted, rejected };
}
// 把探测到的地址与派生字段写回 config.json（保留其它配置，只改白名单字段）
function saveWebContracts(found, derived = null) {
  let cfg = {};
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '');
    cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  } catch (e) { /* 新文件 */ }
  let changed = 0;
  for (const [k, v] of Object.entries(found || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) continue;  // v1.7.1: 不写未知键
    if (/^0x[a-fA-F0-9]{40}$/.test(v) && cfg[k] !== v) { cfg[k] = v; changed++; }
  }
  for (const [k, v] of Object.entries(derived || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_DERIVED_MAP, k)) continue;
    if (typeof v === 'string' && v && cfg[k] !== v) { cfg[k] = v; changed++; }
  }
  if (changed) {
    const tmp = CONFIG_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, CONFIG_FILE);
    } finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (e) { } } }
  }
  return changed;
}
// 完整同步流程: 探测 -> 校验链上代码/同源 URL -> 写回(config)；返回报告(含子母币许可方式)
async function syncWebContracts(apply, deep) {
  info('SYS', `从网页广域探测合约: ${CFG.GAME_URL}`);
  const r = await probeWebContracts(CFG.GAME_URL, CFG.MARKET_URL, deep);
  const keys = Object.keys(r.found);
  if (!keys.length) throw new Error('未从网页解析到任何合约地址(JS 结构可能变化)');
  info('SYS', `扫描 ${r.pagesScanned} 个页面 / ${r.jsUrls.length} 个 JS，找到 ${keys.length} 个合约: ${keys.join(', ')}`);
  if (r.viaAbi && Object.keys(r.viaAbi).length) {
    info('SYS', `其中 ${Object.keys(r.viaAbi).join(', ')} 由 ABI 特征识别(VITE 映射缺失)`);
  }
  // v1.7.1: RPC 不可用 / 校验失败时一个地址都不写回（旧版 valid={} 会让所有地址无条件通过）。
  if (!mgr.provider) {
    try { await mgr.pickBest(); } catch (e) { warn('SYS', 'RPC 不可用，本次不写回任何合约地址: ' + formatError(e).slice(0, 100)); }
  }
  const valid = mgr.provider ? await validateContractAddresses(r.found) : {};
  const validDerived = validateDerivedUrls(r.derived, r.origin);
  const { accepted, rejected } = filterSyncCandidates(r.found, valid, r.viaAbi, CFG, r.derived, validDerived);
  for (const [k, why] of Object.entries(rejected)) {
    warn('SYS', `${k}=${(r.found[k] || (r.derived || {})[k])} 未写回: ${why}`);
  }
  if (!Object.keys(accepted).length) {
    warn('SYS', '没有任何合约地址通过校验，config.json 保持不变（不会因网页污染改授权对象）');
  }
  const accAddr = {}, accDerived = {};
  for (const [k, v] of Object.entries(accepted)) {
    if (Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) accAddr[k] = v; else accDerived[k] = v;
  }
  const changed = apply ? saveWebContracts(accAddr, accDerived) : 0;
  return { found: r.found, accepted, rejected, all: r.all, derived: r.derived, validDerived, apiPaths: r.apiPaths, permitMethods: r.permitMethods, portal: r.portal, origin: r.origin, jsUrls: r.jsUrls, pagesScanned: r.pagesScanned, viaAbi: r.viaAbi, changed };
}
// v1.11.0 运行时站点探测: 从 GAME_URL(主域名或任意页面)直接探测子母币合约、市场合约与入场许可方式，
// 链上校验通过/同源校验通过的字段直接覆盖到内存 CFG(不写 config.json)。探测失败保留内置/配置值。
async function discoverSiteConfig(opts = {}) {
  const r = await probeWebContracts(CFG.GAME_URL, CFG.MARKET_URL, opts.deep !== false);
  const applied = {}, rejected = {};
  let valid = {}, validDerived = {};
  if (opts.applyOverrides !== false && CFG.SITE_DISCOVERY) {
    valid = mgr.provider ? await validateContractAddresses(r.found) : {};
    validDerived = validateDerivedUrls(r.derived, r.origin);
    for (const [k, v] of Object.entries(r.found)) {
      if (!Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) continue;
      if (valid[k] === true) { if (CFG[k] !== v) { CFG[k] = v; applied[k] = v; } }
      else rejected[k] = '链上校验未通过或 RPC 不可用';
    }
    for (const [k, v] of Object.entries(r.derived || {})) {
      if (!Object.prototype.hasOwnProperty.call(WEB_DERIVED_MAP, k)) continue;
      if (validDerived[k] === true) { if (CFG[k] !== v) { CFG[k] = v; applied[k] = v; } }
      else rejected[k] = '站点不同源或 URL 无效';
    }
  }
  return { ...r, applied, rejected };
}

// ---------------- FTS 自动买卖 ----------------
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
  'function token1() view returns (address)'
];
// v1.7.1: token0 既不是 FTS 也不是 USDT 时必须拒绝，不能默默用错储备算出错误价格去挂单。
function computeFtsSpotPrice(r0, r1, token0, ftsAddr, usdtAddr, formatUnits) {
  const a = String(token0).toLowerCase();
  const fts = String(ftsAddr).toLowerCase(), usdt = String(usdtAddr).toLowerCase();
  if (a !== fts && a !== usdt) return null;
  const v0 = Number(formatUnits(r0, 18)), v1 = Number(formatUnits(r1, 18));
  if (!(v0 > 0) || !(v1 > 0)) return null;
  const vFts = a === fts ? v0 : v1;
  const vUsdt = a === usdt ? v0 : v1;
  if (!(vFts > 0) || !(vUsdt > 0)) return null;
  return vUsdt / vFts;
}
// 读 FTS 真实价格: 从 DEX pair 储备算 USDT/FTS，不读市场挂单价(用户要求)
async function getFtsSpotPrice(market) {
  const pairAddr = await mgr.rpc(p => market.pair());
  const ftsAddr = await mgr.rpc(p => market.fts());
  const usdtAddr = await mgr.rpc(p => market.usdt());
  const pair = new ethers.Contract(pairAddr, PAIR_ABI, mgr.provider);
  const [res, t0] = await Promise.all([
    mgr.rpc(p => pair.getReserves()),
    mgr.rpc(p => pair.token0())
  ]);
  const r0 = BigInt(res.reserve0 || res[0]);
  const r1 = BigInt(res.reserve1 || res[1]);
  if (r0 <= 0n || r1 <= 0n) return null;
  // v1.7.1: 交给纯函数统一校验 token0 归属与储备有效性
  return computeFtsSpotPrice(r0, r1, t0, ftsAddr, usdtAddr, ethers.formatUnits);
}
// 扫描活跃挂单(status=1)，返回 [{id, seller, ftsAmount, totalPriceU, unitPrice}]，按单价升序
async function scanMarketOrders(market, scanN) {
  const nextId = Number(await mgr.rpc(p => market.nextOrderId()));
  if (!Number.isFinite(nextId) || nextId <= 1) return [];
  const from = Math.max(1, nextId - scanN);
  const ids = Array.from({ length: nextId - from }, (_, i) => from + i);
  // v1.7.1: 多账号时任何一个自有账号的挂单都不能被自己吃掉
  const mine = new Set(instances.map(i => String(i.address || '').toLowerCase()));
  const results = await Promise.all(ids.map(async id => {
    try {
      const o = await mgr.rpc(p => market.orders(id));
      const status = Number(o.status !== undefined ? o.status : o[4]);
      if (status !== 1) return null;                       // 只关心活跃挂单
      const seller = String(o.seller !== undefined ? o.seller : o[0]);
      if (mine.has(seller.toLowerCase())) return null;      // 不吃任何一个自有账号的单
      const ftsAmount = BigInt(o.ftsAmount !== undefined ? o.ftsAmount : o[1]);
      const totalPriceU = BigInt(o.totalPriceU !== undefined ? o.totalPriceU : o[2]);
      if (ftsAmount <= 0n) return null;
      const unitPrice = Number(ethers.formatUnits(totalPriceU, 18)) / Number(ethers.formatUnits(ftsAmount, 18));
      return { id, seller, ftsAmount, totalPriceU, unitPrice };
    } catch (e) { return null; }
  }));
  return results.filter(Boolean).sort((a, b) => a.unitPrice - b.unitPrice);
}
// v1.7.1: 买单"今日已花费"必须跨重启累计，否则重启即清零、上限形同虚设。
function readDailySpent(stateFile, addr, fsMod) {
  try {
    const d = JSON.parse(fsMod.readFileSync(stateFile, 'utf8'));
    const day = new Date().toISOString().slice(0, 10);
    const v = d && d[day] && d[day][String(addr).toLowerCase()];
    return Number(v) > 0 ? Number(v) : 0;
  } catch (e) { return 0; }
}
function writeDailySpent(stateFile, addr, spent, fsMod) {
  try {
    let d = {};
    try { d = JSON.parse(fsMod.readFileSync(stateFile, 'utf8')) || {}; } catch (e) { }
    const day = new Date().toISOString().slice(0, 10);
    if (!d[day] || typeof d[day] !== 'object') d[day] = {};
    d[day][String(addr).toLowerCase()] = spent;
    const days = Object.keys(d).sort();
    while (days.length > 7) delete d[days.shift()];
    fsMod.writeFileSync(stateFile, JSON.stringify(d, null, 2), { mode: 0o600 });
  } catch (e) { /* 状态写不了就退化为进程内计数，不阻断交易 */ }
}
// v1.7.1: 查自己名下仍活跃的挂单，避免同一价位反复 createOrder
async function scanMyActiveOrders(market, addr, scanN) {
  const nextId = Number(await mgr.rpc(p => market.nextOrderId()));
  if (!Number.isFinite(nextId) || nextId <= 1) return [];
  const from = Math.max(1, nextId - scanN);
  const mine = String(addr).toLowerCase();
  const ids = Array.from({ length: nextId - from }, (_, i) => from + i);
  const out = await Promise.all(ids.map(async id => {
    try {
      const o = await mgr.rpc(p => market.orders(id));
      const status = Number(o.status !== undefined ? o.status : o[4]);
      const seller = String(o.seller !== undefined ? o.seller : o[0]);
      return status === 1 && seller.toLowerCase() === mine ? id : null;
    } catch (e) { return null; }
  }));
  return out.filter(x => x !== null);
}
// 买单循环: 单价低于阈值时吃单，总额不超上限
// v1.8.6: market 合约每轮循环重建 —— 旧实现把 Contract 固化在启动时的 wallet 上，
// 节点轮换(onRotate 重绑 inst.wallet)后交易循环仍打失效旧节点，且永不恢复。
async function tradeBuyLoop(inst) {
  let spent = readDailySpent(CFG.TRADE_STATE_FILE, inst.address, fs);
  while (true) {
    const market = new ethers.Contract(CFG.MARKET_ADDR, MARKET_ABI, inst.wallet);
    try {
      if (CFG.TRADE_BUY_MAX_PRICE === null || CFG.TRADE_BUY_MAX_TOTAL === null) {
        warnOnce(inst.address, '买单已开启但未配置阈值(TRADE_BUY_MAX_PRICE/TRADE_BUY_MAX_TOTAL)，跳过', 300000);
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      if (spent >= CFG.TRADE_BUY_MAX_TOTAL) {
        warnOnce(inst.address, `买单今日已花费 ${spent.toFixed(2)}U 达到上限 ${CFG.TRADE_BUY_MAX_TOTAL}U，停止`, 300000);
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      const orders = await scanMarketOrders(market, CFG.TRADE_BUY_SCAN_N);
      const affordable = orders.filter(o => o.unitPrice <= CFG.TRADE_BUY_MAX_PRICE);
      for (const o of affordable) {
        const cost = Number(ethers.formatUnits(o.totalPriceU, 18));
        if (spent + cost > CFG.TRADE_BUY_MAX_TOTAL) continue;
        // 用 sendTx 走统一的 nonce/gas 管理，避免撞号
        const okTx = await sendTx(inst, {
          label: `[买单] 吃单#${o.id} 单价${o.unitPrice.toFixed(4)}U`,
          contract: market, method: 'fillOrder', args: [o.id]
        });
        if (okTx) {
          spent += cost;
          writeDailySpent(CFG.TRADE_STATE_FILE, inst.address, spent, fs);
          info(inst.address, `[买单] 已吃单#${o.id} 花费 ${cost.toFixed(2)}U，今日累计 ${spent.toFixed(2)}U`);
        }
        if (spent >= CFG.TRADE_BUY_MAX_TOTAL) break;
      }
    } catch (e) {
      warnOnce(inst.address, '买单循环异常: ' + formatError(e).slice(0, 120), 60000);
    }
    await sleep(CFG.TRADE_CHECK_MS);
  }
}
// 卖单循环: 读真实价，满足条件时挂单(createOrder)
async function tradeSellLoop(inst) {
  let listed = 0;
  let lastAt = 0;
  while (true) {
    const market = new ethers.Contract(CFG.MARKET_ADDR, MARKET_ABI, inst.wallet);
    try {
      const spot = await getFtsSpotPrice(market);
      if (!spot) { warnOnce(inst.address, '卖单: 读不到 FTS 真实价格(pair 储备异常)，跳过', 300000); await sleep(CFG.TRADE_CHECK_MS); continue; }
      let shouldSell = false, targetPrice = 0;
      if (CFG.TRADE_SELL_MODE === 'fixed') {
        if (CFG.TRADE_SELL_PRICE !== null && spot >= CFG.TRADE_SELL_PRICE) { shouldSell = true; targetPrice = CFG.TRADE_SELL_PRICE; }
      } else if (CFG.TRADE_SELL_MODE === 'spotminus') {
        // 时价减差值: 只要价差参数有效就挂(挂单价=真实价-差值)
        if (CFG.TRADE_SELL_PRICE !== null && spot > CFG.TRADE_SELL_PRICE) { shouldSell = true; targetPrice = spot - CFG.TRADE_SELL_PRICE; }
      } else {
        warnOnce(inst.address, '卖单模式无效(应设 fixed 或 spotminus)，跳过', 300000);
      }
      // v1.7.1: 三道闸门 —— 累计上限 / 冷却 / 已有活跃挂单，杜绝条件满足时无限重复挂单
      const maxOrders = Math.max(1, Number(CFG.TRADE_SELL_MAX_ORDERS) || 1);
      if (listed >= maxOrders) {
        warnOnce(inst.address, `卖单累计已挂 ${listed} 单达到上限 ${maxOrders}，不再重复挂单`, 300000);
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      if (Date.now() - lastAt < (Number(CFG.TRADE_SELL_COOLDOWN_MS) || 300000)) {
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      if (shouldSell && targetPrice > 0 && CFG.TRADE_SELL_AMOUNT !== null) {
        const mine = await scanMyActiveOrders(market, inst.address, CFG.TRADE_BUY_SCAN_N);
        if (mine.length) {
          warnOnce(inst.address, `已有 ${mine.length} 个自己的活跃挂单，跳过本次挂单`, 300000);
          await sleep(CFG.TRADE_CHECK_MS); continue;
        }
        const ftsAmount = ethers.parseUnits(String(CFG.TRADE_SELL_AMOUNT), 18);
        const totalPriceU = ethers.parseUnits((targetPrice * CFG.TRADE_SELL_AMOUNT).toFixed(6), 18);
        const okTx = await sendTx(inst, {
          label: `[卖单] 挂 ${CFG.TRADE_SELL_AMOUNT} FTS @${targetPrice.toFixed(4)}U(真实价${spot.toFixed(4)})`,
          contract: market, method: 'createOrder', args: [ftsAmount, totalPriceU]
        });
        if (okTx) { listed++; lastAt = Date.now(); info(inst.address, `[卖单] 已挂单 ${CFG.TRADE_SELL_AMOUNT} FTS @${targetPrice.toFixed(4)}U (累计 ${listed}/${maxOrders})`); }
      }
    } catch (e) {
      warnOnce(inst.address, '卖单循环异常: ' + formatError(e).slice(0, 120), 60000);
    }
    await sleep(CFG.TRADE_CHECK_MS);
  }
}
function startTrading(inst) {
  if (!CFG.TRADE_BUY_ENABLED && !CFG.TRADE_SELL_ENABLED) return;
  const addr = CFG.MARKET_ADDR;
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr || '')) {
    // v1.8.6: --sync-web 命令自 v1.8.2 起已并入 --probe，提示不能再指向不存在的命令
    warn(inst.address, 'FTS 买卖已开启但市场合约地址无效，请先运行 --probe 重新探测，或在 config.json 配置 MARKET_ADDR');
    return;
  }
  if (CFG.TRADE_BUY_ENABLED) { info(inst.address, `买单循环启动(阈值≤${CFG.TRADE_BUY_MAX_PRICE}U, 上限${CFG.TRADE_BUY_MAX_TOTAL}U)`); tradeBuyLoop(inst); }
  if (CFG.TRADE_SELL_ENABLED) { info(inst.address, `卖单循环启动(模式${CFG.TRADE_SELL_MODE}, 阈值${CFG.TRADE_SELL_PRICE})`); tradeSellLoop(inst); }
}

// ---------------- 钱包加载 / 自动加密(v1.11.0: 免密码) ----------------
// 设计要求(v1.11.0):
//   - 加密由脚本自动完成，不再要求用户手动设置 FTS_WALLET_PASSWORD，也没有任何"输入密码"的交互。
//   - 只加密敏感内容: 私钥、钱包地址(wallets.json 整体) 与 GitHub 更新 Token(config.json 的 UPDATE_TOKEN_ENC)。
//   - 自动密钥保存在脚本目录 secret.key (32 随机字节, 0600)；加解密对调用方完全透明。
//   - 兼容旧版 v1 密码加密文件: 若环境里恰好有旧密码 FTS_WALLET_PASSWORD, 读取后自动迁移为 v2 自动加密。
function loadWallets() {
  if (!fs.existsSync(WALLETS_FILE)) {
    fatal('CFG', `找不到 ${WALLETS_FILE}，请先运行配置向导`);
    return [];
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8').replace(/^﻿/, '')); }
  catch (e) { fatal('CFG', `wallets.json 解析失败: ${e.message}`); return []; }
  let plain = data;
  if (data && data.encrypted === true) {
    try { plain = decryptWalletsObject(data); }
    catch (e) { fatal('CFG', '钱包解密失败: ' + e.message); return []; }
  } else {
    warn('CFG', '⚠️ wallets.json 是明文存储，将在启动时自动加密');
  }
  const list = (plain && plain.wallets) || [];
  const out = [];
  for (const c of list) {
    try {
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(c.PRIVATE_KEY || '')) { fatal('CFG', `私钥格式错误(需64位hex): ${short(c.ADDRESS)}`); continue; }
      const pk = c.PRIVATE_KEY.startsWith('0x') ? c.PRIVATE_KEY : '0x' + c.PRIVATE_KEY;
      const wallet = new ethers.Wallet(pk);
      if (!/^0x[a-fA-F0-9]{40}$/.test(c.ADDRESS || '')) { fatal('CFG', `地址格式错误: ${c.ADDRESS}`); continue; }
      if (wallet.address.toLowerCase() !== c.ADDRESS.toLowerCase()) { fatal('CFG', `私钥与地址不匹配: 配置=${c.ADDRESS} 实际=${wallet.address}`); continue; }
      if (!/^0x[a-fA-F0-9]{40}$/.test(c.REFERRER || '')) { fatal('CFG', `推荐人地址格式错误: ${c.REFERRER}`); continue; }
      out.push({ ...c, pk, wallet });
    } catch (e) {
      fatal('CFG', `账号加载失败: ${formatError(e)}`);
    }
  }
  return out;
}

const CRYPTO = require('crypto');
const WALLET_ENC_VERSION = 1;        // 旧版: 用户密码(scrypt)派生的 AES-256-GCM
const AUTO_ENC_VERSION = 2;          // v1.11.0: secret.key 自动加密(免密码)
const SECRET_KEY_FILE = path.join(ROOT, 'secret.key');
const TOKEN_ENC_PREFIX = 'ftssec1:';

function deriveKey(secret, salt) {
  return CRYPTO.scryptSync(String(secret), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
function encryptWalletsFile(plainObj, password) {
  const salt = CRYPTO.randomBytes(16);
  const iv = CRYPTO.randomBytes(12);
  const key = deriveKey(password, salt);
  const cipher = CRYPTO.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0); plaintext.fill(0);
  return {
    v: WALLET_ENC_VERSION, encrypted: true,
    salt: salt.toString('hex'), iv: iv.toString('hex'),
    tag: tag.toString('hex'), data: enc.toString('hex')
  };
}
function decryptWalletsFile(obj, password) {
  if (!obj || obj.encrypted !== true) throw new Error('不是加密格式');
  if (obj.v !== WALLET_ENC_VERSION && obj.v !== AUTO_ENC_VERSION) throw new Error('不支持的加密版本: ' + obj.v);
  const salt = Buffer.from(obj.salt, 'hex'), iv = Buffer.from(obj.iv, 'hex');
  const tag = Buffer.from(obj.tag, 'hex'), enc = Buffer.from(obj.data, 'hex');
  const key = deriveKey(password, salt);
  const decipher = CRYPTO.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  let dec;
  try { dec = Buffer.concat([decipher.update(enc), decipher.final()]); }
  catch (e) { key.fill(0); throw new Error('解密失败: 密钥错误或文件被篡改'); }
  key.fill(0);
  const txt = dec.toString('utf8'); dec.fill(0);
  return JSON.parse(txt);
}
function encryptWalletsAuto(plainObj, secret) {
  const salt = CRYPTO.randomBytes(16);
  const iv = CRYPTO.randomBytes(12);
  const key = deriveKey(secret, salt);
  const cipher = CRYPTO.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0); plaintext.fill(0);
  return {
    v: AUTO_ENC_VERSION, encrypted: true, auto: true, cipher: 'aes-256-gcm', kdf: 'scrypt(secret.key)',
    salt: salt.toString('hex'), iv: iv.toString('hex'),
    tag: tag.toString('hex'), data: enc.toString('hex')
  };
}
// 旧版密码只从环境变量读(用于一次性迁移 v1 文件)；脚本任何地方都不会向用户索要密码。
function getWalletPassword() {
  return process.env.FTS_WALLET_PASSWORD || null;
}
function readSecretKey() {
  try {
    const raw = fs.readFileSync(SECRET_KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64,}$/.test(raw) && raw.length % 2 === 0) return raw.toLowerCase();
  } catch (e) { }
  return null;
}
function getOrCreateSecretKey() {
  const existing = readSecretKey();
  if (existing) return existing;
  const key = CRYPTO.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_KEY_FILE, key + '\n', { mode: 0o600 });
    try { fs.chmodSync(SECRET_KEY_FILE, 0o600); } catch (e) { }
    return key;
  } catch (e) {
    warnOnce('CFG', '无法写入自动加密密钥 secret.key，将退回明文存储: ' + formatError(e).slice(0, 120), 60000);
    return null;
  }
}
function decryptWalletsObject(data) {
  if (!data || data.encrypted !== true) return data;
  if (data.auto === true || data.v === AUTO_ENC_VERSION) {
    const secret = readSecretKey();
    if (!secret) { const e = new Error('缺少自动加密密钥 secret.key，无法解密 wallets.json（请恢复/备份该文件，或用旧版密码重新导入）'); e.code = 'SECRET_KEY_MISSING'; throw e; }
    return decryptWalletsFile(data, secret);
  }
  // 旧版 v1(用户密码): 只读环境变量，不交互索要
  const pwd = getWalletPassword();
  if (!pwd) {
    const e = new Error('wallets.json 是旧版密码加密(v1)。设置一次旧密码环境变量 FTS_WALLET_PASSWORD 后运行脚本即可自动迁移为免密码自动加密(之后不再需要)');
    e.code = 'LEGACY_PASSWORD_REQUIRED';
    throw e;
  }
  return decryptWalletsFile(data, pwd);
}
function readWalletsPlain() {
  if (!fs.existsSync(WALLETS_FILE)) return { exists: false, plain: { wallets: [] }, encrypted: false };
  const data = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8').replace(/^﻿/, ''));
  const plain = decryptWalletsObject(data);
  if (!plain || typeof plain !== 'object' || !Array.isArray(plain.wallets)) throw new Error('wallets.json 结构无效(缺少 wallets 数组)');
  return { exists: true, plain, encrypted: data.encrypted === true };
}
// 统一写盘: 只要 secret.key 可用就写成 v2 加密(私钥 + 地址都在密文里)；写前自检解密。
function writeWalletsPlain(plain, opts) {
  opts = opts || {};
  const obj = { wallets: Array.isArray(plain.wallets) ? plain.wallets : [] };
  const secret = getOrCreateSecretKey();
  let out = null, encrypted = false;
  if (secret) {
    try {
      const enc = encryptWalletsAuto(obj, secret);
      const back = decryptWalletsFile(enc, secret);
      if (!back || !Array.isArray(back.wallets) || back.wallets.length !== obj.wallets.length) throw new Error('解密后账号数不符');
      out = enc; encrypted = true;
    } catch (e) { warn('CFG', '钱包加密自检失败，改为明文写入: ' + e.message); out = null; }
  }
  if (!out) out = obj;
  const tmp = WALLETS_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { }
    fs.renameSync(tmp, WALLETS_FILE);
    try { fs.chmodSync(WALLETS_FILE, 0o600); } catch (e) { }
  } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { } }
  if (!opts.quiet && encrypted) ok('CFG', 'wallets.json 已自动加密保存(私钥、钱包地址；密钥为本目录 secret.key，无需密码)');
  return encrypted;
}
// config.json 里的敏感值(GitHub 更新 Token)用同一把自动密钥加密成字符串。
function encryptConfigSecret(text) {
  const secret = getOrCreateSecretKey();
  if (!secret) return '';
  const salt = CRYPTO.randomBytes(16), iv = CRYPTO.randomBytes(12);
  const key = deriveKey(secret, salt);
  const cipher = CRYPTO.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(String(text), 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag(); key.fill(0);
  const env = { v: AUTO_ENC_VERSION, auto: true, salt: salt.toString('hex'), iv: iv.toString('hex'), tag: tag.toString('hex'), data: enc.toString('hex') };
  return TOKEN_ENC_PREFIX + Buffer.from(JSON.stringify(env), 'utf8').toString('base64');
}
function decryptConfigSecret(blob) {
  if (typeof blob !== 'string' || !blob.startsWith(TOKEN_ENC_PREFIX)) return '';
  const secret = readSecretKey();
  if (!secret) return '';
  try {
    const env = JSON.parse(Buffer.from(blob.slice(TOKEN_ENC_PREFIX.length), 'base64').toString('utf8'));
    const key = deriveKey(secret, Buffer.from(env.salt, 'hex'));
    const decipher = CRYPTO.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(env.tag, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'hex')), decipher.final()]);
    key.fill(0);
    return dec.toString('utf8');
  } catch (e) { return ''; }
}
// 自动加密(v1.11.0): 明文 -> 立即加密；旧版 v1 密码密文 + 环境里有旧密码 -> 迁移为自动加密；v2 -> 无需处理。
function autoEncryptWallets(opts) {
  opts = opts || {};
  const quiet = !!opts.quiet;
  if (!fs.existsSync(WALLETS_FILE)) { if (!quiet) warn('CFG', '找不到 ' + WALLETS_FILE + '，跳过加密'); return false; }
  let obj;
  try { obj = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8').replace(/^﻿/, '')); }
  catch (e) { if (!quiet) warn('CFG', 'wallets.json 解析失败，跳过加密: ' + e.message); return false; }
  if (obj && obj.encrypted === true) {
    if (obj.auto === true || obj.v === AUTO_ENC_VERSION) return false;    // 已是自动加密
    const pwd = getWalletPassword();
    if (!pwd) {
      if (!quiet) warnOnce('CFG', 'wallets.json 是旧版密码加密(v1)；设置一次 FTS_WALLET_PASSWORD 运行即可自动迁移为免密码自动加密(之后不再需要)', 60000);
      return false;
    }
    let plain;
    try { plain = decryptWalletsFile(obj, pwd); } catch (e) { warn('CFG', '旧版 wallets.json 解密失败: ' + e.message); return false; }
    try { writeWalletsPlain(plain, { quiet: true }); } catch (e) { warn('CFG', '迁移自动加密失败: ' + formatError(e)); return false; }
    if (!quiet) ok('CFG', '旧版密码加密已迁移为自动加密(secret.key，不再需要 FTS_WALLET_PASSWORD)');
    return true;
  }
  if (!obj || !Array.isArray(obj.wallets) || !obj.wallets.length) { if (!quiet) info('CFG', 'wallets.json 没有账号，跳过加密'); return false; }
  try { writeWalletsPlain(obj, { quiet: true }); } catch (e) { warn('CFG', '自动加密写入失败: ' + formatError(e)); return false; }
  if (!quiet) ok('CFG', `wallets.json 已自动加密(${obj.wallets.length} 个账号: 私钥与钱包地址；密钥为脚本目录 secret.key，无需手动设环境变量)`);
  return true;
}
// 内部命令: 向导保存/启动时调用(自动，不交互)。
function cmdAutoEncrypt() { autoEncryptWallets(); exitFlush(0); }

// ---- v1.14.0: config.json 读写 + 代理管理(wadmin proxy-*) ----
function readConfigObj() {
  try {
    const o = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  } catch (e) { return {}; }
}
function writeConfigObj(cfg) {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  try { fs.renameSync(tmp, CONFIG_FILE); } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { } }
}
function proxyConfigEntries() {
  const cfg = readConfigObj();
  const raw = cfg.PROXY_POOL;
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') { try { const p = JSON.parse(raw); if (Array.isArray(p)) return p; } catch (e) { } return raw.split(',').map(s => s.trim()).filter(Boolean); }
  return [];
}
function proxyEntrySummary(entry) {
  let norm = null;
  try { norm = (V9OPS && typeof V9OPS.normalizeProxyEntry === 'function') ? V9OPS.normalizeProxyEntry(entry) : null; } catch (e) { norm = null; }
  const isObj = entry && typeof entry === 'object';
  if (!norm) {
    const raw = isObj ? String(entry.url || '') : String(entry || '');
    return { valid: false, label: raw.replace(/\/\/[^/@]*@/, '//***@').slice(0, 80), type: isObj ? entry.type || 'unknown' : 'unknown', region: isObj ? entry.region || null : null, name: isObj ? entry.name || null : null, rpcNodes: isObj && Array.isArray(entry.rpcNodes) ? entry.rpcNodes : null, rotateUrl: !!(isObj && entry.rotateUrl), rotateDelayMs: isObj && entry.rotateDelayMs != null ? entry.rotateDelayMs : null, timeoutMs: isObj && entry.timeoutMs != null ? entry.timeoutMs : null, tlsInsecure: !!(isObj && entry.tlsInsecure), sni: isObj && entry.sni ? entry.sni : null };
  }
  if (norm.error) return { valid: false, error: norm.error, label: norm.label, type: norm.type, region: norm.region || null, name: null, rpcNodes: null, rotateUrl: false, rotateDelayMs: null, timeoutMs: null, tlsInsecure: false, sni: null };
  return { valid: true, id: norm.id, label: norm.label, type: norm.type, region: norm.region, name: norm.name, rpcNodes: norm.rpcNodes, rotateUrl: !!norm.rotateUrl, rotateDelayMs: norm.rotateDelayMs, timeoutMs: norm.timeoutMs, tlsInsecure: norm.tlsInsecure, sni: norm.sni, hasCredentials: norm.hasCredentials };
}
function proxyTypeLabel(t) { return t === 'residential' ? '住宅' : (t === 'datacenter' ? '机房' : (t === 'mobile' ? '移动' : '未知')); }

// ---------------- 钱包管理子命令(供向导调用; 统一经这里读写加密的 wallets.json) ----------------
async function cmdWalletAdmin() {
  const sub = String(process.argv[3] || '').toLowerCase();
  const out = s => process.stdout.write(String(s) + '\n');
  const die = (code, msg) => { const e = new Error(msg); e.cliExit = code; throw e; };
  const load = () => { try { return readWalletsPlain(); } catch (e) { die(1, e.message); } };
  const save = plain => { try { writeWalletsPlain(plain, { quiet: true }); } catch (e) { die(1, '写入 wallets.json 失败: ' + e.message); } };
  try {
    if (sub === 'count') { out(load().plain.wallets.length); return; }
    if (sub === 'check') {
      const r = load();
      const n = r.plain.wallets.length;
      if (!n) die(1, 'wallets.json 中没有账号');
      out(`已加载 ${n} 个账号配置`);
      return;
    }
    if (sub === 'list') {
      const r = load();
      out(JSON.stringify(r.plain.wallets.map((w, i) => ({
        index: i, address: w.ADDRESS, referrer: w.REFERRER,
        role: walletRoleOf(w),
        status: w.STATUS || null, fundedBy: w.FUNDED_BY || w.SOURCE || null,
        dailyLimitEnabled: w.DAILY_ENTRY_LIMIT_ENABLED, dailyLimit: w.DAILY_ENTRY_LIMIT,
        enabled: w.ENABLED !== false, reserve: isReserveWalletRecord(w),
        minerActive: w.MINER_ACTIVE === true, minerUntil: w.MINER_UNTIL || null,
        minerLastScanAt: w.MINER_LAST_SCAN_AT || null,
        dailyLimited: w.DAILY_LIMITED === true || String(w.STATUS || '').toLowerCase() === 'daily_limited',
        dailyLimitedUntil: w.DAILY_LIMITED_UNTIL || null,
      }))));
      return;
    }
    if (sub === 'list-text') {
      const r = load();
      const allW = r.plain.wallets || [];
      if (!allW.length) { out('    (还没有账号)'); return; }
      let shown = 0;
      allW.forEach((w, i) => {
        if (isReserveWalletRecord(w)) return;   // v1.14.0: 储备账号(默认 1000 个)不逐条刷屏，下面汇总显示
        shown++;
        let lim;
        if (w.DAILY_ENTRY_LIMIT_ENABLED === true) lim = `${Math.max(0, Math.floor(Number(w.DAILY_ENTRY_LIMIT) || 0))} 场`;
        else if (w.DAILY_ENTRY_LIMIT_ENABLED === false) lim = '不限';
        else if (Number(w.DAILY_ENTRY_LIMIT) > 0) lim = `${Math.floor(Number(w.DAILY_ENTRY_LIMIT))} 场`;
        else lim = '跟随全局';
        const ref = /^0x[a-fA-F0-9]{40}$/.test(String(w.REFERRER || '')) ? w.REFERRER : '未设置';
        const roleTxt = walletRoleOf(w) === 'game' ? '游戏钱包(脚本生成·入场)' : '资金账户·列表账号(只出资不入场)';
        const stRaw = String(w.STATUS || '').toLowerCase();
        let extra = '';
        if (stRaw === 'daily_limited') extra += ` [每日限制标记中: ${w.DAILY_LIMITED_SCOPE || 'v9'}，至 ${w.DAILY_LIMITED_UNTIL || '次日'} UTC+8 自动取消]`;
        if (w.MINER_ACTIVE === true || (Date.parse(String(w.MINER_UNTIL || '')) || 0) > Date.now()) extra += ` [有矿机: 保护至 ${w.MINER_UNTIL || '-'}，严禁删除]`;
        if (stRaw === 'quarantined') extra += ' [已隔离: 不可进行游戏]';
        if (w.PENDING_SWEEP === true) extra += ' [待转出 PENDING_SWEEP]';
        out(`    [${i + 1}] ${w.ADDRESS}   推荐人 ${ref}   每日场次 ${lim}   角色 ${roleTxt}${extra}`);
      });
      const reserves = allW.filter(isReserveWalletRecord);
      if (reserves.length) out(`    [储备钱包] ${reserves.length} 个储备账号(ENABLED=false, STATUS=reserve，暂不调用、不注资；在岗钱包被封/删除时按需启用并保持储备稳定)`);
      if (!shown && !reserves.length) out('    (还没有账号)');
      return;
    }
    if (sub === 'inspect') {
      const idx = Number(process.argv[4]);
      const r = load();
      if (!Number.isInteger(idx) || idx < 0 || idx >= r.plain.wallets.length) die(2, '账号索引无效: ' + process.argv[4]);
      const w = r.plain.wallets[idx];
      const block = minerDeletionBlockReason(w);
      out(JSON.stringify({
        index: idx, address: w.ADDRESS, role: walletRoleOf(w), status: w.STATUS || null,
        reserve: isReserveWalletRecord(w), enabled: w.ENABLED !== false,
        minerActive: w.MINER_ACTIVE === true, minerUntil: w.MINER_UNTIL || null,
        minerLastScanAt: w.MINER_LAST_SCAN_AT || null, minerDeletionBlock: block,
        dailyLimited: w.DAILY_LIMITED === true || String(w.STATUS || '').toLowerCase() === 'daily_limited',
        dailyLimitedUntil: w.DAILY_LIMITED_UNTIL || null,
        pendingSweep: w.PENDING_SWEEP === true, lastFundedAt: w.LAST_FUNDED_AT || null, sweptAt: w.SWEPT_AT || null,
        hasMiner: block !== null || w.MINER_ACTIVE === true,
        protectedAddress: w.PROTECTED === true,
      }));
      return;
    }
    if (sub === 'proxy-list' || sub === 'proxy-list-text') {
      const entries = proxyConfigEntries();
      if (sub === 'proxy-list') {
        out(JSON.stringify(entries.map((e, i) => Object.assign({ index: i + 1 }, proxyEntrySummary(e)))));
        return;
      }
      if (!entries.length) { out('    (未配置代理，直连单出口)'); return; }
      entries.forEach((e, i) => {
        const s = proxyEntrySummary(e);
        if (!s.valid) { out(`    [${i + 1}] ${s.label}  ❌ 无效代理: ${s.error || 'URL 无效'}`); return; }
        out(`    [${i + 1}] ${s.label}  类型=${proxyTypeLabel(s.type)}  地域=${s.region || '未设置'}  ${s.name ? '名称=' + s.name + '  ' : ''}RPC=${s.rpcNodes && s.rpcNodes.length ? s.rpcNodes.join(',') : '按地域自动'}  同代理换IP=${s.rotateUrl ? '已配置' + (s.rotateDelayMs != null ? '(' + s.rotateDelayMs + 'ms)' : '') : '未配置'}  超时=${s.timeoutMs || '默认'}ms${s.tlsInsecure ? '  跳过TLS校验' : ''}${s.sni ? '  SNI=' + s.sni : ''}`);
      });
      return;
    }
    if (sub === 'proxy-add') {
      const rawIn = String(fs.readFileSync(0, 'utf8') || '').trim();
      if (!rawIn) die(4, '没有收到代理配置(请通过标准输入提供 JSON 或每行一个代理)');
      let items = [];
      try {
        const j = JSON.parse(rawIn);
        items = Array.isArray(j) ? j : [j];
      } catch (e) {
        items = rawIn.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => { try { const j = JSON.parse(l); return j; } catch (x) { return l; } });
      }
      const cfg = readConfigObj();
      const cur = proxyConfigEntries();
      let added = 0, updated = 0; const labels = [];
      for (const it of items) {
        const s = proxyEntrySummary(it);
        if (!s.valid) die(4, `代理无效(${s.label}): ${s.error || 'URL 格式不支持(支持 http/https/socks5 等)'}`);
        // 规范化对象: 保留用户字段但统一 URL 字符串; 字符串代理如无附加字段保持字符串
        const entry = (typeof it === 'object' && it !== null) ? Object.assign({}, it) : it;
        const id = s.id;
        const idx = cur.findIndex(x => { const xs = proxyEntrySummary(x); return xs.valid && xs.id === id; });
        if (idx >= 0) { cur[idx] = entry; updated++; } else { cur.push(entry); added++; }
        labels.push(s.label);
      }
      cfg.PROXY_POOL = cur;
      writeConfigObj(cfg);
      out(`已${added ? '添加' : ''}${added && updated ? '/' : ''}${updated ? '更新' : ''} ${added + updated} 个代理: ${labels.join(', ')}；当前 PROXY_POOL 共 ${cur.length} 个代理(凭证不落日志)`);
      return;
    }
    if (sub === 'proxy-del') {
      const idx = Number(process.argv[4]);
      const cfg = readConfigObj();
      const cur = proxyConfigEntries();
      if (!Number.isInteger(idx) || idx < 1 || idx > cur.length) die(2, `代理序号无效: ${process.argv[4]}(可用 1~${cur.length})`);
      const removed = cur.splice(idx - 1, 1)[0];
      cfg.PROXY_POOL = cur;
      writeConfigObj(cfg);
      out(proxyEntrySummary(removed).label || '');
      return;
    }
    if (sub === 'proxy-clear') {
      const cfg = readConfigObj();
      cfg.PROXY_POOL = [];
      writeConfigObj(cfg);
      out('已清空 PROXY_POOL(直连单出口)');
      return;
    }
    if (sub === 'proxy-edit') {
      const idx = Number(process.argv[4]);
      const field = String(process.argv[5] || '').trim();
      const valRaw = process.argv[6];
      const cfg = readConfigObj();
      const cur = proxyConfigEntries();
      if (!Number.isInteger(idx) || idx < 1 || idx > cur.length) die(2, `代理序号无效: ${process.argv[4]}(可用 1~${cur.length})`);
      const old = cur[idx - 1];
      const obj = (typeof old === 'object' && old !== null) ? Object.assign({}, old) : { url: String(old || '') };
      const val = valRaw === undefined ? '' : String(valRaw).trim();
      if (field === 'type') { obj.type = val || 'unknown'; }
      else if (field === 'region') { if (val) obj.region = val.toLowerCase(); else delete obj.region; }
      else if (field === 'name') { if (val) obj.name = val.slice(0, 40); else delete obj.name; }
      else if (field === 'rotateUrl') { if (val) obj.rotateUrl = val; else delete obj.rotateUrl; }
      else if (field === 'rotateDelayMs') { if (val === '' || val === '-') delete obj.rotateDelayMs; else { const n = Number(val); if (!Number.isFinite(n) || n < 0) die(2, 'rotateDelayMs 需为非负数字(毫秒)'); obj.rotateDelayMs = Math.floor(n); } }
      else if (field === 'timeoutMs') { if (val === '' || val === '-') delete obj.timeoutMs; else { const n = Number(val); if (!Number.isFinite(n) || n <= 0) die(2, 'timeoutMs 需为正数(毫秒)'); obj.timeoutMs = Math.floor(n); } }
      else if (field === 'rpcNodes') { const arr = val.split(',').map(s => s.trim()).filter(Boolean); if (arr.length) obj.rpcNodes = arr; else delete obj.rpcNodes; }
      else if (field === 'tlsInsecure') { const b = ['1', 'true', 'yes', 'on'].includes(val.toLowerCase()); if (b) obj.tlsInsecure = true; else delete obj.tlsInsecure; }
      else if (field === 'sni') { if (val) obj.sni = val; else delete obj.sni; }
      else die(2, '不支持的字段: ' + field + ' (可用: type/region/name/rotateUrl/rotateDelayMs/timeoutMs/rpcNodes/tlsInsecure/sni)');
      const s = proxyEntrySummary(obj);
      if (!s.valid) die(4, `修改后代理无效(${s.label}): ${s.error || ''}`);
      cur[idx - 1] = obj;
      cfg.PROXY_POOL = cur;
      writeConfigObj(cfg);
      out(`已更新代理 [${idx}] ${s.label}: ${field}=${field === 'rotateUrl' ? (val ? '已配置(不显示)' : '已清除') : (val || '(空)')}`);
      return;
    }
    if (sub === 'detect-referrer') {
      const addr = String(process.argv[4] || '').trim();
      if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) die(2, '地址格式错误');
      out(await detectReferrerFor(addr));
      return;
    }
    if (sub === 'add') {
      const lines = String(fs.readFileSync(0, 'utf8')).split(/\r?\n/);
      const pkRaw = (lines[0] || '').trim().replace(/^0x/i, '');
      const addr = (lines[1] || '').trim();
      const refRaw = (lines[2] || '').trim();
      if (!/^[0-9a-fA-F]{64}$/.test(pkRaw)) die(4, '私钥格式错误(需64位hex)');
      if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) die(4, '钱包地址格式错误(需0x+40位十六进制)');
      let derived;
      try { derived = new ethers.Wallet('0x' + pkRaw).address; } catch (e) { die(4, '私钥无效: ' + e.message); }
      if (derived.toLowerCase() !== addr.toLowerCase()) die(3, '私钥与地址不匹配(实际 ' + derived + ')，未写入');
      // 统一存 EIP-55 校验和地址；推荐人非法/留空时用零地址(无推荐人)
      const addrNorm = ethers.getAddress(addr.toLowerCase());
      const refNorm = /^0x[a-fA-F0-9]{40}$/.test(refRaw) ? ethers.getAddress(refRaw.toLowerCase()) : ZERO_ADDR;
      const r = load();
      if (r.plain.wallets.some(w => String(w.ADDRESS || '').toLowerCase() === addrNorm.toLowerCase())) die(2, '该地址已在列表中');
      // ROLE=list: 用户添加的列表账号 = 资金账户，只出资不入场(游戏钱包由脚本按代理数生成并添加)
      r.plain.wallets.push({ PRIVATE_KEY: pkRaw, ADDRESS: addrNorm, REFERRER: refNorm, ROLE: 'list' });
      save(r.plain);
      return;
    }
    if (sub === 'del') {
      const idx = Number(process.argv[4]);
      const force = process.argv.includes('--force');
      const r = load();
      if (!Number.isInteger(idx) || idx < 0 || idx >= r.plain.wallets.length) die(2, '账号索引无效: ' + process.argv[4]);
      const target = r.plain.wallets[idx];
      if (target && !force) {
        // v1.14.0 #6: 有矿机的账号在释放结束前严禁删除
        const block = minerDeletionBlockReason(target);
        if (block) die(5, `拒绝删除：该钱包存在矿机保护，${block}；矿机释放结束前严禁删除(可先用 core.js miners withdraw --select 序号 提前撤仓并复核)；(如确认已无矿机可用 --force 强制)`);
        // v1.14.0 #3: 脚本生成的钱包(含储备)必须走 core.js cleanup 链上核验(无任何矿机 + 所有币清零 + 已无法参加游戏)后才可删除
        if (isGameWalletRecord(target)) {
          const st = String(target.STATUS || '').toLowerCase();
          if (isReserveWalletRecord(target)) die(5, `拒绝删除：该地址是储备钱包(ENABLED=false, STATUS=reserve)，由脚本维持储备稳定；如需调整储备请改 WALLET_RESERVE_COUNT；确需强制删除用 --force`);
          die(5, `拒绝删除：脚本生成的游戏钱包(STATUS=${target.STATUS || 'active'})必须用 core.js cleanup 做链上核验安全删除(仅当已无法参加游戏 + 链上无任何矿机 + 所有币清零且转为灰尘)；如确认无误可用 --force 强制`);
        }
      }
      const removed = r.plain.wallets.splice(idx, 1)[0];
      save(r.plain);
      out((removed && removed.ADDRESS) || '');
      return;
    }
    // 清空不需要解密旧文件(旧版密码加密忘记密码时也能重录)
    if (sub === 'clear') {
      const force = process.argv.includes('--force');
      if (!force) {
        let r = null;
        try { r = load(); } catch (e) { r = null; }
        if (r) {
          const guarded = (r.plain.wallets || []).filter(w => minerDeletionBlockReason(w));
          if (guarded.length) die(5, `拒绝清空：列表中有 ${guarded.length} 个钱包存在矿机保护(如 ${guarded[0].ADDRESS} ${minerDeletionBlockReason(guarded[0])})；矿机释放结束前严禁删除(可先撤仓复核；或加 --force 强制)`);
          const generated = (r.plain.wallets || []).filter(w => isGameWalletRecord(w));
          if (generated.length) die(5, `拒绝清空：列表中有 ${generated.length} 个脚本生成的游戏钱包(含在岗/储备)；请用 core.js cleanup 做链上核验安全清理(仅删除无矿机+无币+不可参加游戏的钱包)，或加 --force 强制清空(风险自负)`);
        }
      }
      save({ wallets: [] });
      return;
    }
    if (sub === 'limit') {
      const idx = Number(process.argv[4]);
      const mode = String(process.argv[5] ?? '').trim().toLowerCase();
      const r = load();
      if (!Number.isInteger(idx) || idx < 0 || idx >= r.plain.wallets.length) die(2, '账号索引无效: ' + process.argv[4]);
      const w = r.plain.wallets[idx];
      if (mode === '' || mode === 'keep') { /* 保持不变 */ }
      else if (mode === 'off' || mode === 'unlimited' || mode === 'none') { w.DAILY_ENTRY_LIMIT_ENABLED = false; delete w.DAILY_ENTRY_LIMIT; }
      else if (/^\d{1,9}$/.test(mode)) { w.DAILY_ENTRY_LIMIT_ENABLED = true; w.DAILY_ENTRY_LIMIT = Math.floor(Number(mode)); }
      else die(2, '参数无效(应为数字 / off / keep): ' + mode);
      save(r.plain);
      return;
    }
    if (sub === 'set-update-token') {
      const tok = String(fs.readFileSync(0, 'utf8')).trim();
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')); } catch (e) { cfg = {}; }
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
      delete cfg.UPDATE_TOKEN;                     // 不再保留明文 Token
      if (tok) {
        const blob = encryptConfigSecret(tok);
        if (!blob) die(1, '无法创建自动加密密钥 secret.key，Token 未保存');
        cfg.UPDATE_TOKEN_ENC = blob;
      } else {
        delete cfg.UPDATE_TOKEN_ENC;
      }
      const tmp = CONFIG_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
      try { fs.renameSync(tmp, CONFIG_FILE); } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { } }
      return;
    }
    if (sub === 'token-status' || sub === 'get-update-token') {
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')); } catch (e) { cfg = {}; }
      let tok = '';
      if (cfg.UPDATE_TOKEN_ENC) tok = decryptConfigSecret(cfg.UPDATE_TOKEN_ENC);
      else if (cfg.UPDATE_TOKEN) tok = String(cfg.UPDATE_TOKEN);
      if (sub === 'token-status') out(tok ? 'configured' : '');
      else out(tok);
      return;
    }
    if (sub === 'legacy-snipe-count') {
      const r = load();
      out(r.plain.wallets.filter(w => w.SNIPE_MIN_COUNT !== undefined || w.SNIPE_MAX_COUNT !== undefined || w.SNIPE_DELAY_MS !== undefined).length);
      return;
    }
    if (sub === 'legacy-snipe-clear') {
      const r = load();
      r.plain.wallets.forEach(w => { delete w.SNIPE_MIN_COUNT; delete w.SNIPE_MAX_COUNT; delete w.SNIPE_DELAY_MS; });
      save(r.plain);
      return;
    }
    if (sub === 'encrypt' || sub === 'autoencrypt') { autoEncryptWallets(); return; }
    die(2, '未知子命令: ' + sub);
  } catch (e) {
    if (e && e.cliExit) { console.error(e.message); exitFlush(e.cliExit); }
    else { console.error('钱包管理失败: ' + formatError(e)); exitFlush(1); }
  }
}

// ---------------- v1.9.0: V9/FStar 许可引擎配置 ----------------
let v9Configured = false;
function v9EngineSettings() {
  const v9log = {
    debug: () => {},
    info: (event, msg) => { info('V9', String(msg)); },
    warn: (event, msg) => { warn('SYS', `[V9/FStar] ${String(msg)}`); },
    error: (event, msg) => { err('V9', String(msg)); }
  };
  return {
    root: ROOT,
    version: VERSION,
    gameUrl: CFG.GAME_URL,
    permitApiBase: CFG.PERMIT_API_BASE,
    fstarGameUrl: CFG.FSTAR_GAME_URL,
    fstarApiBase: CFG.FSTAR_API_BASE,
    browserAuto: CFG.BROWSER_AUTO,
    browserAutoInstall: CFG.BROWSER_AUTO_INSTALL,
    browserHeadless: CFG.BROWSER_HEADLESS,
    browserPath: CFG.BROWSER_PATH,
    browserProxy: CFG.BROWSER_PROXY,
    browserEnvVary: CFG.BROWSER_ENV_VARY,
    browserStaggerMs: CFG.BROWSER_STAGGER_MS,
    browserPageTimeoutMs: CFG.BROWSER_PAGE_TIMEOUT_MS,
    browserLaunchTimeoutMs: CFG.BROWSER_LAUNCH_TIMEOUT_MS,
    extensionMode: CFG.EXTENSION_MODE,
    extensionDir: CFG.EXTENSION_DIR,
    // v1.11.0: 验证码只有一个开关；求解器由 v9 引擎自动安装/调用(ddddocr 优先, tesseract.js 兜底)
    captchaAutoSolve: CFG.CAPTCHA_AUTO_SOLVE !== false,
    captchaMaxAttempts: CFG.CAPTCHA_MAX_ATTEMPTS,
    captchaPauseMs: CFG.CAPTCHA_PAUSE_MS,
    captchaBackoffMs: CFG.CAPTCHA_BACKOFF_MS,
    captchaSolverDir: path.join(ROOT, 'captcha-solver'),
    logger: v9log
  };
}
function initV9Engine() {
  if (v9Configured) return true;
  if (!V9ENGINE || typeof V9ENGINE.configure !== 'function' || typeof V9ENGINE.acquirePermit !== 'function') {
    warn('SYS', 'V9/FStar 许可引擎未加载（src/v9.js 缺失或未内嵌）；仍可 --selftest，但入场会被跳过。');
    return false;
  }
  V9ENGINE.configure(v9EngineSettings());
  v9Configured = true;
  return true;
}
let v9ShutdownHooked = false;
function hookV9Shutdown() {
  if (v9ShutdownHooked || !V9ENGINE || typeof V9ENGINE.close !== 'function') return;
  v9ShutdownHooked = true;
  // 正常退出时关闭受管浏览器；异常退出由 V9 模块自己的 exit hook 兜底 kill 子进程。
  process.once('beforeExit', () => { try { V9ENGINE.close(); } catch (e) { } });
}

// ---------------- 主流程 ----------------
async function main() {
  if (MODE === 'autoencrypt' || MODE === 'encrypt') return cmdAutoEncrypt();
  if (MODE === 'sweep') { await cmdSweep(); return; }   // v1.12.0: 手动日终归集（core.js sweep）
  if (MODE === 'cleanup') { await cmdCleanup(); return; } // v1.14.0: 安全清理不可用生成钱包（无矿机+无币+不可参加游戏）
  if (MODE === 'miners') { await cmdMiners(); return; }   // v1.14.0: 矿机扫描/提前撤仓/选择账号转出
  if (MODE === 'proxy-test') { await cmdProxyTest(); return; } // v1.14.0: 代理体检(延迟/出口IP/换IP能力)
  if (MODE === 'wadmin') return cmdWalletAdmin();
  if (MODE === 'sync-web') {
    try {
      const r = await syncWebContracts(true);
      ok('SYS', `网页合约同步完成: 写入 ${r.changed} 项; 抓取 ${r.jsUrls.length} 个 JS`);
      for (const [k, v] of Object.entries(r.accepted)) console.log(`  ${k} = ${v}`);
      if (r.permitMethods && (r.permitMethods.v9 || r.permitMethods.fstar || r.permitMethods.legacy)) {
        console.log(`  入场许可方式: V9=${r.permitMethods.v9 || '未识别'} | FStar=${r.permitMethods.fstar || '未识别'}${r.permitMethods.legacy ? ' | 旧版 enterQueue 仍在 bundle 中' : ''}`);
      }
      if (r.derived && Object.keys(r.derived).length) {
        for (const [k, v] of Object.entries(r.derived)) console.log(`  [探测] ${k} = ${v}`);
      }
      if (r.rejected && Object.keys(r.rejected).length) {
        warn('SYS', `以下字段按安全策略未写回: ${Object.entries(r.rejected).map(([k, v]) => k + '(' + v + ')').join(', ')}`);
      }
      exitFlush(0);
    } catch (e) { fatal('SYS', '网页合约同步失败: ' + formatError(e)); exitFlush(1); }
    return;
  }
  // 配置校验: 有问题就地修正并明确告知，不让它悄悄生效或让引擎崩掉
  const cfgIssues = validateCfg();
  if (cfgIssues.length) {
    warn('SYS', `配置发现 ${cfgIssues.length} 处问题，已按下列方式处理:`);
    cfgIssues.forEach(s => warn('SYS', '  - ' + s));
  }
  // v1.11.0: 钱包/Token 自动加密(免密码, secret.key)；旧版密码加密文件有旧密码环境变量时顺带迁移
  autoEncryptWallets();
  const allLoaded = loadWallets();
  // v1.14.0 #3: 储备账号(ENABLED=false / STATUS=reserve)只登记在 wallets.json，不创建运行时实例/循环/调用
  const reserveLoaded = allLoaded.filter(w => isReserveWalletRecord(w));
  const wallets = allLoaded.filter(w => !isReserveWalletRecord(w));
  if (reserveLoaded.length) info('SYS', `[储备钱包] 已登记储备账号 ${reserveLoaded.length} 个(ENABLED=false, STATUS=reserve；暂不调用、不注资、不创建运行时实例；仅在在岗钱包被封/删除时按需启用并保持储备稳定)`);
  if (!wallets.length) { fatal('SYS', '没有可用账号，退出(错误码 21)'); exitFlush(21); return; }
  for (const w of allLoaded) OPS.pkByAddr.set(w.wallet.address.toLowerCase(), w.pk);
  try { fs.chmodSync(WALLETS_FILE, 0o600); } catch (e) { }

  if (SELFTEST) { selftestWallets = wallets; return selftest(); }

  try { await mgr.pickBest(); }
  catch (e) { fatal('SYS', 'RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  // v1.11.0: 从 GAME_URL(主域名或域名下任意网页)自动探测子母币合约、市场合约与入场许可方式，
  // 链上校验通过/同源的字段直接覆盖到内存 CFG(不写 config.json)；探测失败保留内置/配置值。
  if (CFG.SITE_DISCOVERY) {
    try {
      const d = await withTimeout(discoverSiteConfig({ deep: false }), 45000, 'site-discovery');
      const applied = Object.entries(d.applied || {});
      if (applied.length) info('SYS', `站点自动探测(${CFG.GAME_URL}) 更新 ${applied.length} 项: ${applied.map(([k, v]) => k + '=' + v).join(', ')}`);
      if (d.permitMethods && (d.permitMethods.v9 || d.permitMethods.fstar)) info('SYS', `入场许可方式: V9=${d.permitMethods.v9 || '未识别'} | FStar=${d.permitMethods.fstar || '未识别'}`);
      const rej = Object.keys(d.rejected || {});
      if (rej.length) warnOnce('SYS', `站点探测有 ${rej.length} 项未采用(保留配置/默认值): ${rej.join(', ')}`, 300000);
    } catch (e) {
      warnOnce('SYS', `站点自动探测失败(不影响运行，使用内置/配置地址): ${formatError(e).slice(0, 140)}`, 300000);
    }
  }
  // v1.13.0: 官网对齐 —— 用链上 roomCount() 自动纳入全部房间（官方当前主房 Room 3 / Room 1 等）
  await alignRoomsWithChain('startup');
  // v1.9.0: 初始化 V9/FStar 许可与受管浏览器引擎(使用探测后的 CFG)。configure 不启动浏览器；首次入场时才懒加载。
  const v9Loaded = initV9Engine();
  hookV9Shutdown();
  // v1.12.0: 运维调度层(多代理池/归因/静默失败/Gas 统计) — 未配置 PROXY_POOL 时仅初始化统计与静默失败检测
  opsInit();

  const gasDesc = CFG.GAS_FIXED_GWEI
    ? `固定 ${CFG.GAS_FIXED_GWEI} gwei`
    : `自动 ×${CFG.GAS_MULT} (上限 ${CFG.GAS_MAX_GWEI} gwei)`;
  info('SYS', `FTS 引擎 v${VERSION} 启动 | 模式=${MODE} | 房间=${CFG.ROOMS.join(',')} | 抢位=[${CFG.SNIPE_MIN_COUNT},${CFG.SNIPE_MAX_COUNT}) | 延迟=${CFG.SNIPE_DELAY_MS}ms | 手续费=${gasDesc}`);
  info('SYS', `V9 入场=${v9Loaded ? '许可链(浏览器/CDP 可用时)' : '引擎未加载'} | 许可API=${CFG.PERMIT_API_BASE} | 风控=${CFG.RISK_CONTROL_ADDR}`);
  if (CFG.FSTAR_ENABLED) {
    info('SYS', `FStar 联动=开 | 房间=${CFG.FSTAR_ROOMS.join(',')} | 队列=${CFG.FSTAR_QUEUE_ADDR} | 门票=母币 FTS | 门户=${CFG.FSTAR_GAME_URL} | 许可API=${CFG.FSTAR_API_BASE} | 与 V9 共用浏览器/环境/错峰/验证码/抢位区间/领取/灵活资金`);
  } else {
    info('SYS', 'FStar 联动=关（可在设置 → 子币 / FStar 开启，或手改 config.json 的 FSTAR_ENABLED）');
  }
  info('SYS', `浏览器自动化=${CFG.BROWSER_AUTO ? `开(${CFG.BROWSER_HEADLESS ? '无头' : '有头'})` : '关(Node 最小请求头)'} | 自动安装=${CFG.BROWSER_AUTO_INSTALL ? '开' : '关'} | 扩展=${CFG.EXTENSION_MODE} | 验证码自动识别=${CFG.CAPTCHA_AUTO_SOLVE ? '开' : '关'}(最多${CFG.CAPTCHA_MAX_ATTEMPTS}次/暂停${Math.round(CFG.CAPTCHA_PAUSE_MS / 1000)}s)`);
  // 2026-12-26 真实环境观测: FStar 许可 API 在 Node 最小请求头通道返回 403 CLIENT_FORBIDDEN("请通过官方 DApp 浏览器页面参与")；
  // 受管浏览器页面上下文通道正常签发 → BROWSER_AUTO=false 时 FStar 拿不到许可，必须提醒
  if (CFG.FSTAR_ENABLED && !CFG.BROWSER_AUTO) warn('SYS', '[FStar] 真实环境观测(2026-12-26): FStar 许可 API 要求官方 DApp 浏览器页面上下文；BROWSER_AUTO=false 时 Node 最小请求头通道会得到 403 CLIENT_FORBIDDEN("请通过官方 DApp 浏览器页面参与")，FStar 将无法取得许可 → 请保持 BROWSER_AUTO=true(默认)，或关闭 FSTAR_ENABLED');
  info('SYS', `队列合约=${CFG.QUEUE_ADDR} | 授权模式=${CFG.APPROVE_MODE} | 中奖自动领取=${CFG.CLAIM_WIN ? '开' : '关'} | 组矿机=${CFG.MINER_ENABLED ? `${CFG.MINER_MODE}(固定${CFG.MINER_USD}U/老队列 ${CFG.MINER_QUEUE_ADDR})` : '关'} | 矿机产出领取=${CFG.MINING_CLAIM ? `开(每${Math.round(CFG.MINING_CLAIM_MS / 1000)}s检测)` : '关'}`);
  info('SYS', `每日场次限制: V9=${CFG.DAILY_ENTRY_LIMIT_ENABLED ? `开(${CFG.DAILY_ENTRY_LIMIT} 场)` : '关(不限)'} | FStar=${CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED ? `开(${CFG.FSTAR_DAILY_ENTRY_LIMIT} 场)` : '关(不限)'}`);
  info('SYS', `[v1.12.0] 多代理调度=${OPS.pool && OPS.pool.size ? '开(' + OPS.pool.size + ' 个代理, 每代理容量 C=' + CFG.PROXY_CAPACITY_C + ')' : '关(未配置 PROXY_POOL, 直连)'} | 封禁归因=${CFG.PROXY_ATTRIBUTION ? '开' : '关'} | 容量策略=${CFG.CAPACITY_POLICY} | 静默失败检测=${CFG.SILENT_FAIL_DETECT ? '开' : '关'} | Gas 统计=开 | 自动建钱包=${CFG.WALLET_AUTO_CREATE ? '开' : '关'} | 日终归集=${CFG.SWEEP_ENABLED ? '开(' + CFG.SWEEP_TIME + ' UTC+8)' : '关(可手动 core.js sweep)'}`);
  {
    const dw = desiredGameWalletCount();
    info('SYS', `[v1.13.0] 钱包角色: 列表账号(资金账户)=只出资不入场(严禁直接游戏) | 游戏钱包=脚本按代理数生成并添加: ${dw.direct ? '直连 P=1' : '可用代理 P=' + dw.P} × 每代理 ${dw.perProxy} 个 = 目标 ${dw.target} 个 | 自动生成=${CFG.WALLET_AUTO_CREATE && CFG.WALLET_PROVISION ? '开' : '关'} | 资金账户按需补足=${CFG.GAME_WALLET_TOPUP ? '开' : '关'} | 次日重新注资=${CFG.GAME_WALLET_DAILY_REACTIVATE ? CFG.GAME_WALLET_FUND_TIME + ' UTC+8' : '关'}`);
  }
  info('SYS', `[v1.14.0] 每日官方限制标记=${CFG.WALLET_DAILY_LIMIT_MARK ? '开(只标记当天, 次日 UTC+8 自动取消)' : '关'} | 储备钱包=${CFG.WALLET_RESERVE_COUNT} 个(ENABLED=false 暂不调用) | 安全删除=${CFG.WALLET_AUTO_DELETE ? '开(无矿机+无币+不可参加游戏)' : '关'} | 换IP=${CFG.IP_ROTATE_ENABLED ? '开(模式=' + CFG.IP_ROTATE_MODE + (String(CFG.VPN_ROTATE_COMMAND || '').trim() ? ', VPN已配置' : '') + ')' : '关'} | 矿机扫描与保护=${CFG.MINER_TRACK ? '开(释放 ' + CFG.MINER_RELEASE_DAYS + ' 天, 释放结束前严禁删除)' : '关'} | 隔日空闲补转出=${CFG.SWEEP_IDLE_RETRY ? '开' : '关'} | 转入/转出互斥=开`);
  // 网页合约写回(默认关闭 WEB_AUTO_SYNC=false): 开启后也只在链上校验通过且非资金字段时写回 config.json。
  if (CFG.WEB_AUTO_SYNC && MODE === 'run') {
    syncWebContracts(true, false)   // 启动用轻量扫描(不拖带宽)，--probe 开头的网页探测才是完整扫描
      .then(r => { if (r.changed) warn('SYS', `网页检测到 ${r.changed} 个合约地址变化，已写入 config.json，重启后生效`); })
      .catch(e => warnOnce('SYS', '网页合约同步失败(不影响本次运行): ' + formatError(e).slice(0, 120), 300000));
  }
  await detectEip1559();
  let acctIdx = 0;
  for (const w of wallets) {
    // 账号平摊到节点: 节点数=账号数时一对一，多账号轮转。每个账号的读写优先走专属节点。
    const inst = buildInstance(w);
    acctIdx++;
    instances.push(inst);
    ok(inst.address, `账号加载完成${inst.node ? ' → 节点 ' + inst.node.url.replace('https://', '') : ''} | ${inst.canPlay ? '游戏钱包(参与入场)' : '资金账户(列表账号, 只出资不入场)'}${inst.swept ? ' [昨日已归集, 待 ' + CFG.GAME_WALLET_FUND_TIME + '(UTC+8) 重新注资]' : ''}${inst.quarantined ? ' [已隔离, 不入场]' : ''}`);
  }

  // 排水并行做: 串行时 10 个账号最坏要等 5 分钟才能开始抢第一单
  // v1.13.0 (2.txt): 只有游戏钱包需要解析推荐人；资金账户(列表账号)不参与游戏
  await Promise.all(instances.filter(i => i.canPlay).map(i => resolveReferrer(i)));
  await Promise.all(instances.map(i => drainPending(i)));

  // v1.13.0: 启动时代理体检(经每个代理向许可 API 同源主机开隧道，失败只冷却不封禁)
  await healthCheckProxies();
  // v1.13.0: 恢复钱包→代理粘性绑定(重启后同一钱包仍走同一出口) + 代理↔RPC 同区亲和(地域匹配的 RPC 节点)
  if (OPS.affinity && OPS.pool && OPS.pool.size) {
    restoreProxyBindings();
    for (const inst of instances) applyProxyAffinity(inst, { bindNew: inst.canPlay });
    saveProxyBindings();
  }

  // v1.13.0 (2.txt): 昨日日终归集回列表账号的钱 → 到点(默认 08:50 UTC+8)由资金账户重新注资，游戏钱包重新进入今日调度
  try { await reactivateSweptGameWallets({ trigger: 'startup' }); } catch (e) { warn('SYS', '[回收注资] 启动检查异常: ' + formatError(e)); }
  // v1.13.0 (2.txt): 按可用代理数生成并添加游戏钱包(不是固定数值；列表账号只出资不入场；受资金账户余额约束)
  try { await provisionGameWallets('startup'); } catch (e) { warn('SYS', '[钱包生成] 异常: ' + formatError(e)); }
  // v1.14.0 #3: 每日限制标记到期取消(次日 UTC+8) + 维持 1000 个钱包储备(ENABLED=false 暂不调用；保持在岗钱包数量不变)
  try { clearExpiredDailyLimits({ trigger: 'startup' }); } catch (e) { warn('SYS', '[每日限制] 启动清理异常: ' + formatError(e)); }
  try { await ensureReserveWallets('startup'); } catch (e) { warn('SYS', '[储备钱包] 启动检查异常: ' + formatError(e)); }

  // v1.12.0: 启动前资源评估（P×C vs W）—— 按 CAPACITY_POLICY 告警 / 节流 / 阻止启动
  const capStart = reassessCapacity('startup');
  if (capStart && capStart.insufficient && CFG.CAPACITY_POLICY === 'block' && !CFG.CAPACITY_ACK) {
    fatal('SYS', `[CAPACITY] 资源不足，按策略阻止启动 (CAPACITY_POLICY=block)。${capStart.message}。请补充代理或减少钱包后重试；确需继续请设 CAPACITY_ACK=true`);
    try { logStream && logStream.end(); } catch (e) { }
    exitFlush(31);
    return;
  }
  if (OPS.pool && OPS.pool.size) {
    const pv = OPS.pool.snapshot();
    info('SYS', `[代理池] 当前可用 ${pv.usable}/${pv.total} 个代理 (每代理 C=${CFG.PROXY_CAPACITY_C}); 活跃游戏钱包 ${activeSchedWallets().length} 个`);
  }

  let loopIdx = 0;
  for (const inst of instances) {
    startGapFixer(inst);   // nonce 断档自愈
    // v1.8.6: 后台循环按账号错峰启动(间隔 ACCOUNT_STAGGER_MS)。真实链压测发现:
    // 100 账号同时开扫时，首轮领取扫描会瞬间打出数千个 staticCall，把公共节点打出
    // 偶发超时并触发连锁冷却。错峰把启动风暴摊平(100 账号约 12s 内陆续开扫)；
    // 领取窗口是分钟~48小时级，秒级错峰对时效零影响；单账号用户 delay=0 行为不变。
    // v1.13.0 (2.txt): 组矿机(minerLoop)只对游戏钱包启动；资金账户(列表账号)只出资不入场。
    //   领取循环(claimLoop/fstarClaimLoop/miningClaimLoop)对资金账户保留 —— 只领回账号自己的退款/空投，不算参与游戏。
    const loopDelay = loopIdx++ * CFG.ACCOUNT_STAGGER_MS;
    const startLoops = () => {
      claimLoop(inst);
      if (CFG.FSTAR_ENABLED) fstarClaimLoop(inst);   // v1.11.0: 子币自动领取(与母币同一套机制)
      if (inst.canPlay && CFG.MINER_ENABLED) minerLoop(inst);
      if (CFG.MINING_CLAIM) miningClaimLoop(inst);
    };
    if (loopDelay > 0) setTimeout(startLoops, loopDelay); else startLoops();
  }
  // FTS 买卖只用第一个游戏钱包跑，避免多账号重复吃同一笔单/重复挂单；列表账号(资金账户)不参与
  if (CFG.TRADE_BUY_ENABLED || CFG.TRADE_SELL_ENABLED) {
    const tradeInst = instances.find(i => i && i.canPlay) || null;
    if (tradeInst) startTrading(tradeInst);
    else warn('SYS', '[交易] 已开启 FTS 买卖但没有游戏钱包(只有列表账号/资金账户不参与交易)，交易循环未启动');
  }

  const au = userCfg.AUTO_UPDATE;
  const autoUpdateOn = !(au === false || au === 0 || au === '0' || au === 'false' || au === 'off');
  if (MODE === 'run' && autoUpdateOn) updateLoop();   // 仅正式运行：空闲窗口自动更新并重启

  const stream = new BlockStream();
  stream.start();
  // v1.12.0: 日终定时归集（SWEEP_ENABLED=true 时每日 SWEEP_TIME(UTC+8) 触发；手动: core.js sweep）
  startSweepScheduler();
  // v1.13.0: 每 5 分钟复核一次链上 roomCount（官方新增房间时自动纳入，不用改配置/重启）
  const roomAlignTimer = setInterval(() => { alignRoomsWithChain('periodic').catch(() => { }); }, 300000);
  if (roomAlignTimer && typeof roomAlignTimer.unref === 'function') roomAlignTimer.unref();

  // 崩溃自愈测试钩子
  if (process.env.FTS_CRASH_TEST === '1') {
    setTimeout(() => { console.error('[CRASH-TEST] 模拟崩溃退出'); process.exit(99); }, 5000);
  }

  // 状态心跳
  setInterval(() => {
    const s = instances.map(i => `${short(i.address)}(tx${i.stats.sent}/f${i.stats.failed})`).join(' ');
    // 带上块高/已处理块数，方便一眼看出"是不是卡住了"
    const nodeDesc = nodePool.enabled
      ? `节点池=${nodePool.nodes.filter(n => n.available).length}/${nodePool.nodes.length} [${nodePool.stats()}]`
      : `节点=${CFG.HTTP_POOL[mgr.index]}`;
    info('SYS', `心跳 | ${nodeDesc} | WS=${stream.wsOk ? '连接' : '轮询'} | 块高=${stream.lastHeight} 已处理=${stream.tickCount} 去重=${stream.dupSkipped} | ${s}`);
  }, 60000);

  // 未捕获异常: 单次异常继续跑(公共节点抖动很常见)，但短时间连续爆就退出，
  // 交给外壳重启 —— 状态机可能已经被搞坏了，硬撑着跑比重启更危险。
  let crashN = 0, crashAt = Date.now();
  process.on('uncaughtException', e => {
    const now = Date.now();
    if (now - crashAt > 60000) { crashN = 0; crashAt = now; }
    crashN++;
    err('SYS', `未捕获异常(${crashN}/20，进程继续): ` + formatError(e));
    if (crashN >= 20) {
      fatal('SYS', '60 秒内未捕获异常超过 20 次，主动退出让外壳重启');
      try { logStream && logStream.end(); } catch (x) { }
      exitFlush(24);
    }
  });
  process.on('unhandledRejection', e => {
    const d = formatError(e);
    if (isNetworkErr(e)) warnOnce('SYS', '网络类 Promise 拒绝(已忽略，会自动重试): ' + d, 60000);
    else errOnce('SYS', '未处理 Promise 拒绝: ' + d, 60000);
  });
}

main().catch(e => { fatal('SYS', '主流程致命错误: ' + formatError(e)); exitFlush(23); });
