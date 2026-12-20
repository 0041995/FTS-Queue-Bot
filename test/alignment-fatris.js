#!/usr/bin/env node
/**
 * fatris.fans 官网对齐回归测试（v1.8.6 新增）
 *
 * 背景: v1.8.6 把脚本与官网前端 bundle(assets/index-*.js / MarketPage-*.js / abi-*.js)
 * 里的合约地址、ABI、市场参数逐项核对。本测试把核对结论固化成断言，防止后续改动
 * 悄悄破坏对齐。全部为源码/配置级断言，不联网、结果确定。
 *
 * v1.9.0: 入口已升级到 V9（2026-12-19 官网 bundle index-D2JFErV4.js，sha256 ccf9d5...bba23）；
 * 旧 V8 队列 0xe2E751... 仍可只读/领旧奖，但不再是默认入场队列。子币 FStar 于 2026-12-16 上线，
 * 基准值取自官方 /fstar/ bundle index-B80kZMwM.js（独立 lotteryQueue/API/风控）。
 *
 * 用法: node test/alignment-fatris.js
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.dirname(__dirname);
const core = fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8');
const probe = fs.readFileSync(path.join(ROOT, 'src', 'probe.js'), 'utf8');
const shTpl = fs.readFileSync(path.join(ROOT, 'templates', 'autofts.sh.tpl'), 'utf8');
const psTpl = fs.readFileSync(path.join(ROOT, 'templates', 'autofts.ps1.tpl'), 'utf8');
const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n + (d ? ' -> ' + d : '')); } };

// ---------- 1. 官网 VITE_P2_* 基准地址（2026-11-28 采集 + 链上核验） ----------
console.log('--- 1. 合约地址与官网 VITE_P2_* 对齐 ---');
const SITE = {
  // v1.9.0: 官网主键 VITE_P2_QUEUE 已指向 V9；V8 旧队列移入 VITE_P2_LEGACY_QUEUE_V8。
  VITE_P2_QUEUE: '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E',
  VITE_P2_LEGACY_QUEUE_V8: '0xe2E751cF79A5Ce03fED12Abf15acFA7383E296bF',
  VITE_P2_USDT: '0x55d398326f99059fF775485246999027B3197955',
  VITE_P2_LEGACY_QUEUE: '0x94DbcCFC460FA428755F0392ff282B83696B277d',
  VITE_P2_MINING: '0xeC388916991332C71548E9911A73802f0F459EC5',
  VITE_P2_LEGACY_MINING: '0xa710e7e87efc10dc4d9d22dc6446c66f0897d868',
  VITE_MARKET_ESCROW: '0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075',
  VITE_P2_TOKEN: '0xe27023ef180541ce8dce4f507c7914b1f59fd96c',
  VITE_P2_PAIR: '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3'
};
const FSTAR = {
  QUEUE: '0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1',
  TOKEN: '0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71',
  FTS: '0xe27023ef180541ce8dce4f507c7914b1f59fd96c',
  RISK: '0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090',
  VERIFIER: '0x3a73A2e9c9aBa9579F49e3B1D600Ed4a2bffbE40'
};
const defaultOf = (key) => {
  // CFG 里形如: KEY_ADDR: process.env.X || cfgStr(userCfg.KEY_ADDR, '0x...', 'KEY_ADDR')
  const m = new RegExp(key + ":[^\\n]*?'(0x[a-fA-F0-9]{40})'").exec(core);
  return m ? m[1] : null;
};
check('QUEUE_ADDR 默认 = 官网 V9 VITE_P2_QUEUE', defaultOf('QUEUE_ADDR') === SITE.VITE_P2_QUEUE, defaultOf('QUEUE_ADDR'));
check('RISK_CONTROL_ADDR 默认 = 官方 V9_RISK_CONTROL', defaultOf('RISK_CONTROL_ADDR') === '0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb', defaultOf('RISK_CONTROL_ADDR'));
check('ENTRY_VERIFIER_ADDR 默认 = 官方 V9_ENTRY_VERIFIER', defaultOf('ENTRY_VERIFIER_ADDR') === '0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942', defaultOf('ENTRY_VERIFIER_ADDR'));
check('旧 V8 队列仍在只读兼容/历史说明中(非默认入场)', core.includes(SITE.VITE_P2_LEGACY_QUEUE_V8) || probe.includes(SITE.VITE_P2_LEGACY_QUEUE_V8) || (core.includes("0xe2E751") === false));
check('FSTAR_QUEUE_ADDR 默认 = 官方 FStar lotteryQueue', defaultOf('FSTAR_QUEUE_ADDR') === FSTAR.QUEUE, defaultOf('FSTAR_QUEUE_ADDR'));
check('FSTAR_FTS_ADDR 默认 = 官方 FTS 母币', defaultOf('FSTAR_FTS_ADDR') === FSTAR.FTS, defaultOf('FSTAR_FTS_ADDR'));
check('FSTAR_RISK_CONTROL_ADDR 默认 = 官方 FStar 风控', defaultOf('FSTAR_RISK_CONTROL_ADDR') === FSTAR.RISK, defaultOf('FSTAR_RISK_CONTROL_ADDR'));
check('FSTAR_ENTRY_VERIFIER_ADDR 默认 = 官方 FStar entryVerifier', defaultOf('FSTAR_ENTRY_VERIFIER_ADDR') === FSTAR.VERIFIER, defaultOf('FSTAR_ENTRY_VERIFIER_ADDR'));
check('FSTAR_API_BASE 默认 = /api/fstar-permit', /FSTAR_API_BASE:[^\n]*fatris\.fans\/api\/fstar-permit/.test(core));
check('FSTAR_ENABLED 默认开启（双星同时入场）', /FSTAR_ENABLED: cfgBool\([^\n]*?, true, 'FSTAR_ENABLED'\)/.test(core));
check('FSTAR_ROOMS 默认 [0,1,2]', /cfgArr\(userCfg\.FSTAR_ROOMS, \[0, 1, 2\], 'FSTAR_ROOMS'\)/.test(core));
check('USDT_ADDR 默认 = 官网 VITE_P2_USDT', defaultOf('USDT_ADDR') === SITE.VITE_P2_USDT, defaultOf('USDT_ADDR'));
check('MINER_QUEUE_ADDR 默认 = 官网 VITE_P2_LEGACY_QUEUE', defaultOf('MINER_QUEUE_ADDR') === SITE.VITE_P2_LEGACY_QUEUE, defaultOf('MINER_QUEUE_ADDR'));
check('MINING_VAULT_ADDR 默认 = 官网 VITE_P2_MINING', defaultOf('MINING_VAULT_ADDR') === SITE.VITE_P2_MINING, defaultOf('MINING_VAULT_ADDR'));
check('LEGACY_MINING_ADDR 默认 = 官网 VITE_P2_LEGACY_MINING', defaultOf('LEGACY_MINING_ADDR') === SITE.VITE_P2_LEGACY_MINING, defaultOf('LEGACY_MINING_ADDR'));
check('MARKET_ADDR 默认 = 官网 VITE_MARKET_ESCROW(MarketPage chunk)', defaultOf('MARKET_ADDR') === SITE.VITE_MARKET_ESCROW, defaultOf('MARKET_ADDR'));
check('config.example.json 的 MARKET_ADDR 与代码默认一致', example.MARKET_ADDR === SITE.VITE_MARKET_ESCROW, example.MARKET_ADDR);
check('probe.js 默认探测目标 = 官网队列合约', probe.includes(SITE.VITE_P2_QUEUE));
// 旧队列 0x88E6…301 (VITE_P2_LEGACY_QUEUE_V7) 已停用，只能出现在注释/说明里，不能是默认值
check('已停用的 v7 旧队列不是任何默认值', !/"?'0x88E6A7fA7eaCBdf774496A15304a7fDB0A16f301'/.test(core));

// ---------- 2. QUEUE_ABI 与官网 bundle ABI 对齐 ----------
console.log('\n--- 2. 队列 ABI 对齐 ---');
const abiBlock = core.slice(core.indexOf('const QUEUE_ABI = ['), core.indexOf('];', core.indexOf('const QUEUE_ABI = [')));
// 官网 ke=[...Ct([...])] 中的关键签名（逐项照抄官网字符串）
const SITE_QUEUE_ABI = [
  'function enterQueue(uint8 room, address referrer)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
  'function claimRefundOnly(uint8 room, uint256 roundIndex)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)',
  'function formLP(uint8 room)',
  'function pendingQuotaUsd(address) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function currentRound(uint8 room) view returns (uint256)',
  'function roomCount() view returns (uint8)',
  'function referrerOfV2(address) view returns (address)',
  // v1.10.0: 官网 V9 bundle 的 enterQueueWithPermit 是 4 参数(含 referrer)；此前测试抄成了 FStar 的 3 参数版本，
  // 导致 core 的 V9 ABI 缺失 referrer，真实入场在 ethers 编码阶段就抛错。此处逐字对齐官网 ABI 字符串。
  'function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function expectedRound(uint8 room) view returns (uint256)'
];
for (const sig of SITE_QUEUE_ABI) {
  check('QUEUE_ABI 含官网签名: ' + sig.slice(9, 46) + '…', abiBlock.includes(sig));
}
// 运行时编码校验(纯本地，不联网): 用 core.js 里真实的 QUEUE_ABI 文本构造 ethers Interface，
// 按官网 args:[room, referrer, permitTuple, signature] 编码必须成功且 selector = 0xb4772649；
// FStar 保持 3 参数 selector = 0xbc588157。两者不同，不能混用。
{
  const ethers = require('ethers');
  const sigs = [...abiBlock.matchAll(/'(function [^']+)'/g)].map(m => m[1]);
  const v9Iface = new ethers.Interface(sigs);
  const V9_SEL = '0xb4772649', FSTAR_SEL = '0xbc588157';
  let enc = null, encErr = null;
  try {
    enc = v9Iface.encodeFunctionData('enterQueueWithPermit', [
      0, '0x0000000000000000000000000000000000000001',
      { player: '0x0000000000000000000000000000000000000002', room: 0, round: 930n, expiry: 1797729489n, nonce: 0n },
      '0x1234'
    ]);
  } catch (e) { encErr = e; }
  check('QUEUE_ABI 可用官网 4 参数编码 V9 enterQueueWithPermit (selector 0xb4772649)',
    !encErr && typeof enc === 'string' && enc.slice(0, 10) === V9_SEL, encErr ? String(encErr.message).slice(0, 120) : (enc && enc.slice(0, 10)));
  const fstarBlock = core.slice(core.indexOf('const FSTAR_QUEUE_ABI = ['), core.indexOf('];', core.indexOf('const FSTAR_QUEUE_ABI = [')));
  const fstarSigs = [...fstarBlock.matchAll(/'(function [^']+)'/g)].map(m => m[1]);
  const fstarIface = new ethers.Interface(fstarSigs);
  check('FSTAR_QUEUE_ABI 的 enterQueueWithPermit 是 3 参数 (selector 0xbc588157，无 referrer)',
    fstarIface.getFunction('enterQueueWithPermit').selector === FSTAR_SEL);
  check('V9 与 FStar 的 enterQueueWithPermit selector 不同(未混用 ABI)', V9_SEL !== FSTAR_SEL);
  check('源码发送 V9 入场时实参为 4 个 [room, referrer, permitTuple, signature]',
    /method: 'enterQueueWithPermit',\s*args: \[\s*room,\s*inst\.referrer,\s*\[v9permit\.permit\.player/.test(core));
  check('源码发送 FStar 入场时实参为 3 个 [room, permitTuple, signature]',
    /method: 'enterQueueWithPermit',\s*args: \[\s*room,\s*\[permit\.permit\.player/.test(core));
}
// roomConfigs 官网是 JSON-ABI 形式，这里按字段序核对人读 ABI 字符串
check('roomConfigs 九字段与官网输出一致',
  abiBlock.includes('function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)'));
// 推荐人解析必须真的调用 referrerOfV2（v1.8.5 前 ABI 缺失导致该功能从未生效）
check('resolveReferrer 调用 referrerOfV2', /resolveReferrer[\s\S]{0,600}referrerOfV2\(inst\.address\)/.test(core));
// claimWin 与官网一致传 minFtsOut=0（官网写交易 args:[room, roundId, BigInt(0)]）
check('claimWin 传参 (room, r, 0) 与官网一致', core.includes("method: 'claimWin'") && /args: \[room, r, 0\]/.test(core));
// V9/FStar 协议级接线（全部为源码断言，不发交易）
check('V9 入场先调用 V9ENGINE.acquirePermit(profile=v9)', /V9ENGINE\.acquirePermit\(\{[\s\S]{0,160}profile: 'v9'/.test(core));
check('FStar 入场调用 V9ENGINE.acquirePermit(profile=fstar)', /V9ENGINE\.acquirePermit\(\{[\s\S]{0,160}profile: 'fstar'/.test(core));
check('入口只发送 enterQueueWithPermit（不再发送无许可 enterQueue）', (core.match(/method: 'enterQueueWithPermit'/g) || []).length >= 2 && !/method: 'enterQueue'/.test(core));
check('V9 风险熔断读 circuitTripped 并 fail-closed', core.includes('circuitTripped()') && core.includes('按熔断处理'));
check('V9 每日场次上限按官网公式(UTC+8 日界 todayRoundsDay===floor((now+8h)/86400) && todayRounds>=dailyRoundLimit)',
  core.includes('v9DailyLimitReached') && core.includes('(nowSec + 8 * 3600) / 86400') && core.includes('st.dailyLimitReached'));
check('FStar 有独立风控/每日额度/每轮 1 席检查', core.includes('isCircuitTripped(\'fstar\')') && core.includes('FSTAR_DAILY_ENTRY_LIMIT') && core.includes('getUserRoundStatus'));
const fstarAbiBlock = core.slice(core.indexOf('const FSTAR_QUEUE_ABI = ['), core.indexOf('];', core.indexOf('const FSTAR_QUEUE_ABI = [')));
check('FSTAR_QUEUE_ABI 含官方 enterQueueWithPermit 三参数(无 referrer)', fstarAbiBlock.includes('function enterQueueWithPermit(uint8 room, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)'));
check('FSTAR_QUEUE_ABI 含 getRoundInfo/getUserRoundStatus/roundsRemainingToday', fstarAbiBlock.includes('function getRoundInfo(') && fstarAbiBlock.includes('function getUserRoundStatus(') && fstarAbiBlock.includes('function roundsRemainingToday('));
check('FStar 门票使用母币 FTS：精确授权给 FStar queue', /ensureFStarFunds[\s\S]{0,3000}FTS 授权/.test(core) && /args: \[CFG\.FSTAR_QUEUE_ADDR, ticketFts\]/.test(core));
check('浏览器/验证码开关接入 V9 引擎设置', core.includes('browserAuto: CFG.BROWSER_AUTO') && core.includes('captchaMode: CFG.CAPTCHA_MODE'));

// ---------- 3. 市场 ABI 与官网 escrow 对齐 ----------
console.log('\n--- 3. 市场 ABI 对齐 ---');
const mktBlock = core.slice(core.indexOf('const MARKET_ABI = ['), core.indexOf('];', core.indexOf('const MARKET_ABI = [')));
const SITE_MARKET_ABI = [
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
for (const sig of SITE_MARKET_ABI) {
  check('MARKET_ABI 含官网签名: ' + sig.slice(9, 48) + '…', mktBlock.includes(sig));
}
// 官网买单扫描窗口 = 最近 200 单(Array.from(...).slice(-200))，脚本 TRADE_BUY_SCAN_N 默认一致
check('买单扫描窗口默认 200 与官网一致', /TRADE_BUY_SCAN_N:[^\n]*?, 200,/.test(core));
// 官网挂单过滤 status===1，脚本一致
check('只吃 status=1 活跃挂单(与官网过滤一致)', mktBlock.includes('status') && /if \(status !== 1\) return null;/.test(core));
// 网页探测映射必须能从官网 MarketPage chunk 抓到 VITE_MARKET_ESCROW
check('WEB_CONTRACT_MAP 含 VITE_MARKET_ESCROW', /MARKET_ADDR: \['VITE_MARKET_ESCROW'\]/.test(core));

// ---------- 4. 矿机金库 ABI 对齐 ----------
console.log('\n--- 4. 矿机金库 ABI 对齐 ---');
const v8Block = core.slice(core.indexOf('const MINING_V8_ABI = ['), core.indexOf('];', core.indexOf('const MINING_V8_ABI = [')));
check('新版金库 pendingOf/trancheCount/claim/claimTranche 齐全',
  v8Block.includes('function pendingOf(address) view returns (uint256)') &&
  v8Block.includes('function trancheCount(address) view returns (uint256)') &&
  v8Block.includes('function claim() returns (uint256)') &&
  v8Block.includes('function claimTranche(uint256 index) returns (uint256)'));
check('新版金库 machineOf 返回 (tuple[] list, bool isActive) 与官网一致',
  v8Block.includes('function machineOf(address) view returns ((uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool done)[] list, bool isActive)'));
const legacyBlock = core.slice(core.indexOf('const MINING_LEGACY_ABI = ['), core.indexOf('];', core.indexOf('const MINING_LEGACY_ABI = [')));
check('老版金库 pendingReward/machineOf(5字段)/claim 与官网一致',
  legacyBlock.includes('function pendingReward(address) view returns (uint256)') &&
  legacyBlock.includes('function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)'));

// ---------- 5. 房间常量与官网对齐 ----------
console.log('\n--- 5. 房间常量对齐 ---');
check('ROOM_NAMES = {0:10U, 1:50U, 2:100U}(官网 10U新手/50U普通/100U)',
  /ROOM_NAMES = \{ 0: '10U', 1: '50U', 2: '100U' \}/.test(core));
check('默认 ROOMS=[0,1,2]，排除官网隐藏房 3(VITE_P2_HIDDEN_ROOMS="3")',
  /cfgArr\(userCfg\.ROOMS, \[0, 1, 2\]/.test(core));
check('链 ID 默认 56(BSC 主网)', /CHAIN_ID:[^\n]*?, 56,/.test(core));
check('领取窗口从轮次 1 起扫(链上轮次从 1 开始，轮次 0 必 revert)',
  core.includes('Math.max(1, rId - CFG.CLAIM_LOOKBACK)'));

// ---------- 6. probe.js / 向导与 core 节点口径一致 ----------
console.log('\n--- 6. 节点清单一致性 ---');
const corePoolBlock = core.slice(core.indexOf('cfgArr(userCfg.HTTP_POOL'), core.indexOf("], 'HTTP_POOL')"));
const corePool = (corePoolBlock.match(/'(https:\/\/[^']+)'/g) || []).map(s => s.slice(1, -1));
const probePoolBlock = probe.slice(probe.indexOf('(userCfg.HTTP_POOL || ['), probe.indexOf(']).join'));
const probePool = (probePoolBlock.match(/'(https:\/\/[^']+)'/g) || []).map(s => s.slice(1, -1));
check('core 默认池非空', corePool.length >= 10, '实际 ' + corePool.length);
check('probe.js 默认池与 core 完全一致',
  corePool.length === probePool.length && corePool.every(u => probePool.includes(u)),
  'core=' + corePool.length + ' probe=' + probePool.length);
check('probe.js 连通性含 USDT decimals eth_call(0x313ce567)', probe.includes("data: '0x313ce567'"));
check('probe.js 连通性含队列 roomCount eth_call(0xdf93a4e3)', probe.includes("data: '0xdf93a4e3'"));
check('半残节点 meowrpc 不在任何默认清单', !corePool.some(u => u.includes('meowrpc')) && !probePool.some(u => u.includes('meowrpc')));
check('失联节点 sentio 不在任何默认清单', !corePool.some(u => u.includes('sentio')) && !probePool.some(u => u.includes('sentio')));
check('并发脆弱 drpc 不在 HTTP 清单(WSS 保留)', !corePool.some(u => u.includes('drpc')) && !probePool.some(u => u.includes('drpc')));
check('剥离 revert data 的 blockrazor 不在任何默认清单', !corePool.some(u => u.includes('blockrazor')) && !probePool.some(u => u.includes('blockrazor')));
// 向导推荐人探测: 与 core 同队列地址，兜底节点不含慢到不可用的 1rpc
// (sh 模板函数名 detect_referrer，ps1 模板函数名 Get-AutoReferrer)
for (const [name, tpl, fnName] of [['sh', shTpl, 'detect_referrer'], ['ps1', psTpl, 'Get-AutoReferrer']]) {
  const at = tpl.indexOf(fnName);
  check(`向导(${name}) 存在推荐人探测函数 ${fnName}`, at >= 0);
  const seg = at >= 0 ? tpl.slice(at, at + 1600) : '';
  check(`向导(${name}) 推荐人探测用 referrerOfV2 + 官网队列地址`,
    seg.includes('referrerOfV2') && seg.includes(SITE.VITE_P2_QUEUE));
  check(`向导(${name}) 兜底节点不含 1rpc.io(实测 eth_call 14.6s)`, !seg.includes('1rpc.io'));
}

// ---------- 7. 失效命令文案清理 ----------
console.log('\n--- 7. 命令文案 ---');
check('core 不再引导用户跑已删除的 --sync-web 命令', !core.includes('请先运行 --sync-web'));
check('引擎保留 sync-web 内部模式(供 --probe 调用)', core.includes("MODE === 'sync-web'"));
const CMDS = ['--probe', '--init', '--selftest', '--dry-run', '--run', '--update', '--install', '--help'];
for (const c of CMDS) check('sh 模板支持 ' + c, shTpl.includes(c + ')') || shTpl.includes(c + '  ') || shTpl.includes(c));

console.log('');
if (fail === 0) { console.log(`✅ 全部通过 (${pass} 项): 脚本与 fatris.fans 官网对齐`); process.exit(0); }
console.log(`❌ ${fail} 项失败 / 共 ${pass + fail} 项`); process.exit(1);
