#!/usr/bin/env node
/**
 * 发行一致性检查（v1.14.0）
 *
 * 保证"源代码、发行版、README、文档"对得上：
 *   - VERSION / README / RELEASE_NOTES / docs / core.js / v9 / 扩展 manifest 的版本号一致
 *   - 模板占位符与构建产物一致，产物里没有残留占位符或旧引擎版本号
 *   - dist/ 旧 5 产物 + 5 个扩展附件齐全，SHA256SUMS.txt 与实际哈希逐项一致
 *   - dist 内嵌的 V9/FStar 引擎与更新器和 src/update.js、src/v9.js 一致
 *   - 示例配置的安全默认值与代码默认值一致（v1.11.0：APPROVE_MODE=infinite、CAPTCHA_AUTO_SOLVE=true、
 *     DAILY/FSTAR_DAILY_ENTRY_LIMIT_ENABLED=false、SITE_DISCOVERY=true 等）
 *   - v1.11.0 关键能力标记在源码/模板/更新脚本里确实存在（自动加密、wadmin、推荐人三级解析、FStar 领取、
 *     无限授权、登录竞态重试、并行入场、站点探测、验证码自动求解、Node 自动安装）
 *   - v1.12.0 关键能力标记（多代理池/封禁归因/自动建钱包/日终归集/静默失败/Gas 统计/资源提醒）与配置默认值
 *   - v1.13.0 关键能力标记（官网对齐 Room 3 / FStar 新队列 / ROOMS_AUTO、列表账号只出资不入场 + 按代理数生成游戏钱包、
 *     资金账户按需补足、归集回出资列表账号、次日重新注资、多协议代理 + 每代理独立浏览器/本地中继、代理体检、
 *     绑定持久化 + 代理↔RPC 同区亲和、归因/静默失败误报修复）与配置默认值
 *   - 版本一致：VERSION = package.json.version = extension/manifest.json.version（工作流里有独立校验步骤）
 *   - 发版工作流走 tag 触发、跑全量测试（24 项，含 ops-modules 与 ops-sim-e2e）、使用统一的 RELEASE_NOTES.md
 *
 * 用法: node test/release-consistency.js   （需先执行 python build/build.py）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.dirname(__dirname);
const VER = '1.14.0';

let bad = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ✅ ' + name);
  else { bad++; console.log('  ❌ ' + name + (detail ? ' -> ' + detail : '')); }
}
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/^\uFEFF/, '');
const exists = p => fs.existsSync(path.join(ROOT, p));
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, p))).digest('hex');

const v9src_early = read('src/v9.js');
console.log('--- 版本号 ---');
check('VERSION = ' + VER, read('VERSION').trim() === VER, read('VERSION').trim());
check('package.json 存在且 version = ' + VER, exists('package.json') && JSON.parse(read('package.json')).version === VER, exists('package.json') ? JSON.parse(read('package.json')).version : '缺失');
check('extension/manifest.json version 与 package.json.version 一致', exists('package.json') && JSON.parse(read('extension/manifest.json')).version === JSON.parse(read('package.json')).version);
check('.gitignore 不再忽略根 package.json', !/^\/package\.json\s*$/m.test(read('.gitignore')));
check('README 标注当前版本 v' + VER, read('README.md').includes('当前版本：v' + VER));
check('RELEASE_NOTES.md 标题为 v' + VER, read('RELEASE_NOTES.md').startsWith('# v' + VER));
check('docs/TEST-REPORT.md 标题为 v' + VER, read('docs/TEST-REPORT.md').startsWith('# 测试报告 v' + VER));
check('docs/UNVERIFIED.md 标注 v' + VER, read('docs/UNVERIFIED.md').split('\n')[0].includes('（v' + VER + '）'));
check('docs/MIGRATION.md 含 v' + VER + ' 迁移章节', read('docs/MIGRATION.md').includes('v' + VER));
check('docs/REUSE-MATRIX.md 含 v' + VER, read('docs/REUSE-MATRIX.md').includes('v' + VER));
check('extension/manifest.json version = ' + VER, JSON.parse(read('extension/manifest.json')).version === VER);
check('extension 已同步版本号', ['extension/content.js', 'extension/page-bridge.js', 'extension/src/protocol.js'].every(f => read(f).includes(VER)));
const core = read('src/core.js');
check('core.js 回落版本为 ' + VER, core.includes("|| '" + VER + "'"));
const util = read('src/v9/util.mjs');
check("src/v9/util.mjs VERSION = '" + VER + "'", util.includes("export const VERSION = '" + VER + "'"));
check("src/v9/entry.mjs 版本回落 '" + VER + "'", read('src/v9/entry.mjs').includes("|| '" + VER + "'"));
check('core.js 默认队列为 V9', core.includes("'0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E', 'QUEUE_ADDR'"));
check('core.js 含 V9/FStar 许可引擎接线', core.includes('V9ENGINE.acquirePermit') && core.includes("profile: 'fstar'"));
check('core.js 的 V9 QUEUE_ABI 含 4 参数 enterQueueWithPermit(含 referrer)', core.includes('function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)'));
check('core.js 含 V9 官方每日场次上限(UTC+8)判断', core.includes('v9DailyLimitReached') && core.includes('st.dailyLimitReached'));
check('core.js 区分永久业务拒绝与可重试失败(不重复申请许可)', core.includes('PERMANENT_TX_REVERT_RE') && core.includes('business-permanent'));
check('V9/FStar 模拟链端到端门禁文件存在', exists('test/v9-sim-e2e.js') && exists('test/sim/mock-chain.js'));

console.log('\n--- v1.11.0 源码能力标记（core.js） ---');
check('免密码自动加密：secret.key + wallets v2 + 配置秘密', core.includes('AUTO_ENC_VERSION = 2') && core.includes('function getOrCreateSecretKey') && core.includes('function autoEncryptWallets') && core.includes('function encryptConfigSecret') && core.includes("TOKEN_ENC_PREFIX = 'ftssec1:'"));
check('账号管理 wadmin 子命令', core.includes('function cmdWalletAdmin') && core.includes("sub === 'add'") && core.includes("sub === 'del'") && core.includes("sub === 'limit'") && core.includes("sub === 'set-update-token'"));
check('推荐人三级解析（V9 链上 → FStar adapter → 官网绑定 API）', core.includes('function detectReferrerFor') && core.includes('function detectReferrerViaRpc') && core.includes('referrerOfV2') && core.includes('referralAdapterOf') && core.includes('function fetchBindingReferrer') && core.includes('/api/game-stats/bindings/user/'));
check('FStar 自动领取循环 + V9/FStar claimWin 最小输出', core.includes('function fstarClaimLoop') && core.includes('function computeFStarClaimMinOut') && core.includes('function computeV9ClaimWinMinOut') && core.includes('winClaimFloorFts') && core.includes('buybackBps') && core.includes('getAmountsOut'));
check('FSTAR_ERC20_ABI 含 transfer（FTS 灵活资金划转）', core.includes('FSTAR_ERC20_ABI') && core.includes('function transfer(address to, uint256 amount) returns (bool)'));
check('授限策略：无限优先 / 回落官网页面金额', core.includes('function computeApprovePlan') && core.includes('function approveEntryAllowance') && core.includes('MAX_UINT256') && core.includes("'infinite'") && core.includes('FSTAR_APPROVE_WEB_ROUNDS'));
check('每日场次新语义（ENABLED 开关 + 0 = 0 场）', core.includes('DAILY_ENTRY_LIMIT_ENABLED') && core.includes('FSTAR_DAILY_ENTRY_LIMIT_ENABLED') && core.includes('function checkEntryLimit') && core.includes('function checkFStarEntryLimit'));
check('灵活资金覆盖 FTS', core.includes('tryFlexTopUp(inst, 0n, 0n, ticketFts)') && core.includes("asset === 'fts'") && core.includes('FLEX_DONOR_KEEP_FTS'));
check('V9 与 FStar 并行入场', core.includes('await Promise.all([runV9, runFstar])'));
check('站点自动探测双币合约 / 许可 API / 许可方式', core.includes('function discoverSiteConfig(') && core.includes('function extractDerivedAndPermitInfo') && core.includes('SITE_DISCOVERY') && core.includes('permitMethods') && core.includes('FSTAR_QUEUE_ADDR') && core.includes('VITE_LOTTERY_QUEUE'));
check('验证码只有一个开关 CAPTCHA_AUTO_SOLVE', core.includes('CAPTCHA_AUTO_SOLVE') && !core.includes('CAPTCHA_COMMAND'));
check('core.js 不再有 2.2-v8 引擎版本号', !core.includes("'2.2-v8'"));

console.log('\n--- v1.12.0 源码能力标记（core.js） ---');
check('多代理池/调度闸门/经代理许可', ['function opsInit', 'function permitGate', 'function acquirePermitViaOps', 'function recordPermitEvidence', 'function processAttribution', 'function proxyLabelOf', 'tryAcquirePermit', 'proxyStrict: CFG.PROXY_STRICT'].every(x => core.includes(x)));
check('封禁归因接线（nginx 403 / 多钱包恢复 / 钱包受限 / CAPTCHA 只冷却）', core.includes('markBanned(base.proxyId') && core.includes('handleWalletBanVerdict') && core.includes('onCaptcha(base.proxyId)') && core.includes('不判为钱包封禁') && core.includes('quarantined'));
check('新钱包自动创建 + 最小运营资金', ['function createAndFundWorkingWallet', 'ethers.Wallet.createRandom()', "ORIGIN: 'auto-created'", 'WALLET_FUND_BNB', 'WALLET_FUND_USDT', '已下发最小运营 BNB gas', '已下发必要门票资金'].every(x => core.includes(x)));
check('日终归集（先代币后 BNB / 预留 gas / 仅托管工作钱包 / 受保护账户）', ['function sweepAllWallets', 'function cmdSweep', 'function startSweepScheduler', 'function makeSweepChain', 'function isManagedWorkingWallet', 'function sweepDustWeiMap', 'SWEEP_GAS_RESERVE_PCT', '其资产永不被归集'].every(x => core.includes(x)));
check('节点静默失败检测 / 发出后核验 / 对账 / 交叉核验', ['function markNodeSilent', 'function readConsensus', 'function verifyTxOnChain', 'function reconcileAfterConfirmTimeout', 'function refreshOptContract', 'function recordTxGas', 'SILENT_KINDS.STATE_STALE'].every(x => core.includes(x)));
check('Gas 统计与告警（默认不加速 + 日阈值/尖峰）', core.includes('GAS_ACCELERATE && attempt > 1') && core.includes('function recordTxGas') && core.includes('GAS-ALERT') && core.includes('GAS_STATS_FILE') && core.includes('function saveGasStats'));
check('资源不足提醒 + 三种策略（warn/throttle/block）', ['function capacitySnapshot', 'function reassessCapacity', 'alerts.jsonl', 'CAPACITY_ACK', 'throttle-queued', 'exitFlush(31)'].every(x => core.includes(x)));
check('配置项已接线（PROXY_POOL/CAPACITY_POLICY/WALLET_AUTO_CREATE/SWEEP_ENABLED/SILENT_FAIL_DETECT/GAS_ACCELERATE）', ['PROXY_POOL:', 'PROXY_CAPACITY_C:', 'PROXY_STRICT:', 'RPC_REGION_MAP:', 'CAPACITY_POLICY:', 'CAPACITY_ACK:', 'WALLET_AUTO_CREATE:', 'WALLET_PARENT_ACCOUNT:', 'WALLET_FUND_BNB:', 'SWEEP_ENABLED:', 'SWEEP_ACCOUNT:', 'SWEEP_WHITELIST:', 'SWEEP_TOKENS:', 'SWEEP_DUST:', 'SWEEP_TIME:', 'SILENT_FAIL_DETECT:', 'SILENT_FAIL_COOLDOWN_MS:', 'GAS_ACCELERATE:', 'GAS_DAILY_ALERT_WEI:', 'GAS_SPIKE_FACTOR:'].every(x => core.includes(x)));
check('启动摘要输出 v1.12.0 能力行', core.includes('[v1.12.0] 多代理调度='));
check('sweep 子命令入口（MODE === \'sweep\'）', core.includes("MODE === 'sweep'"));
check('ops 模块文件齐全', ['proxy-pool.mjs', 'capacity.mjs', 'attribution.mjs', 'affinity.mjs', 'silent-failure.mjs', 'sweep.mjs', 'gas-policy.mjs', 'proxy-transport.mjs', 'index.mjs'].every(n => exists('src/v9/ops/' + n)));
check('v9.js 打包了 ops 模块（__FTSV9.ops）', v9src_early.includes('BanAttributor') && v9src_early.includes('SilentFailureTracker') && v9src_early.includes('runWalletSweep') && v9src_early.includes('evaluateCapacity') && v9src_early.includes('requestViaProxy') && v9src_early.includes('ops: ops_exports') && v9src_early.includes('globalThis.__FTSV9'));
check('运维调度门禁文件存在（ops-modules.test.mjs / ops-sim-e2e.js）', exists('test/ops-modules.test.mjs') && exists('test/ops-sim-e2e.js'));
check('模板含 --sweep 模式', read('templates/autofts.sh.tpl').includes('--sweep)    MODE="sweep"') && read('templates/autofts.ps1.tpl').includes("$a -eq '--sweep'"));

console.log('\n--- v1.13.0 源码能力标记（core.js / v9 / 发行） ---');
check('官网对齐: 默认 ROOMS=[0,1,2,3] + ROOMS_AUTO + 链上 roomCount 自动对齐', core.includes("cfgArr(userCfg.ROOMS, [0, 1, 2, 3]") && core.includes("ROOMS_AUTO: cfgBool(") && core.includes('async function alignRoomsWithChain(') && core.includes("alignRoomsWithChain('startup')") && core.includes("ROOM_NAMES = { 0: '10U', 1: '50U', 2: '100U', 3: '10U' }"));
check('FStar 新队列/新验签默认 + 新 ABI + 浅探测抓 /fstar/', core.includes("'0xDAaC64BCa20392279530D0f484185ea4E720a744'") && core.includes("'0x8f20Ad9877E696e6637e64C9c6EE02768472307D'") && core.includes('function roundScheduleEnforced(uint8 room) view returns (bool)') && core.includes("origin + '/fstar/'"));
check('站点探测 UA 为普通浏览器 UA(不再自报 FTS-Bot-Contract-Sync)', !core.includes("'User-Agent': 'Mozilla/5.0 FTS-Bot-Contract-Sync'") && core.includes('SITE_FETCH_UA') && /SITE_FETCH_UA = 'Mozilla\/5\.0/.test(core));
check('钱包角色: 列表账号(资金账户)只出资不入场 + 游戏钱包(ROLE=game)才入场', ['function isGameWalletRecord', 'function walletRoleOf', "canPlay: role === 'game'", "ROLE: 'game'", "ROLE: 'list'", '资金账户(列表账号, 只出资不入场)', 'if (!inst || inst.busy || !inst.canPlay || inst.quarantined || inst.swept) return;'].every(x => core.includes(x)));
check('按代理数生成游戏钱包(P × GAME_WALLETS_PER_PROXY, 受余额约束)', ['function desiredGameWalletCount', 'function provisionGameWallets', 'function activeGameWallets', 'GAME_WALLETS_PER_PROXY', 'WALLET_PROVISION', '[钱包生成] 按', 'GAME_WALLET_TOPUP', 'GAME_WALLET_DAILY_REACTIVATE', 'GAME_WALLET_FUND_TIME', 'WALLET_FUND_FTS'].every(x => core.includes(x)));
check('资金账户按需补足 + 日终归集回出资列表账号 + 次日重新注资', ['function funderTopUp', 'function pickFunderInstance', 'function resolveFunderFor', 'function sweepTargetFor', 'function reactivateSweptGameWallets', 'function refreshInstanceScheduling', '[回收注资]'].every(x => core.includes(x)));
check('多协议代理 + 本地中继 + 每代理独立受管浏览器 + 代理体检 + 绑定持久化 + 同区亲和', ['function healthCheckProxies', 'function restoreProxyBindings', 'function saveProxyBindings', 'function applyProxyAffinity', 'function migrateWalletProxy', 'function affinityNodeFor', 'PROXY_HEALTHCHECK', 'PROXY_BINDINGS_FILE', '[代理体检]', '[亲和]'].every(x => core.includes(x)));
check('v9 包: 本地中继 / 隧道体检 / SOCKS4 / 每代理浏览器状态', v9src_early.includes('startLocalRelay') && v9src_early.includes('probeProxyTunnel') && v9src_early.includes('socks4Connect') && v9src_early.includes('ANTI_LEAK_ARGS') && v9src_early.includes('proxy_relay_failed'));
check('ops 模块新增 proxy-relay.mjs', exists('src/v9/ops/proxy-relay.mjs'));
check('归因修正: BUSINESS / RATE_LIMITED 分类与不判钱包', v9src_early.includes('RATE_LIMITED') && /BUSINESS:\s*["']business["']/.test(v9src_early) && core.includes('cls.kind === V9OPS.OUTCOME.BUSINESS') && core.includes('cls.kind === V9OPS.OUTCOME.RATE_LIMITED'));
check('静默失败误报修复: 块高差≥2 才判滞后 + 第二节点越过交易区块才判缺失', core.includes('hB - hA >= 2') && core.includes('第二节点已越过交易区块仍无回执且 nonce 未推进'));
check('启动摘要含 [v1.13.0] 钱包角色行', core.includes('[v1.13.0] 钱包角色:'));
check('默认 PROXY_FALLBACK_DIRECT=false / WALLET_AUTO_CREATE=true / SWEEP_ENABLED=true', /PROXY_FALLBACK_DIRECT: cfgBool\([^\n]*?, false, 'PROXY_FALLBACK_DIRECT'\)/.test(core) && /WALLET_AUTO_CREATE: cfgBool\([^\n]*?, true, 'WALLET_AUTO_CREATE'\)/.test(core) && /SWEEP_ENABLED: cfgBool\([^\n]*?, true, 'SWEEP_ENABLED'\)/.test(core));
check('v1.13.0 归集安全加固: 归集前 gas 预补 / 隔离钱包资金转回且保持 quarantined / 注资重试不重复下发', ['async function topUpSweepGas', '[归集] 预补 gas:', "sweepAllWallets({ trigger: 'wallet-quarantined', only: [v.wallet], keepStatus: true })", '[归因] 受限钱包资金已转回列表账户', '钱包保持 已隔离(quarantined，不可进行游戏)，资金已转回列表账户', 'rec.QUARANTINE_SWEEP_AT = sweptAt', '跳过重复下发 gas'].every(x => core.includes(x)));
check('v1.13.0 真实观测: CLIENT_FORBIDDEN(FStar 许可 API 需浏览器页面上下文) 归为 BUSINESS 不作封禁证据 + 启动提醒', read('src/v9/ops/attribution.mjs').includes("'CLIENT_FORBIDDEN'") && /BUSINESS_CODES[\s\S]*CLIENT_FORBIDDEN/.test(read('src/v9/ops/attribution.mjs')) && core.includes('BROWSER_AUTO=false 时 Node 最小请求头通道会得到 403 CLIENT_FORBIDDEN'));
check('默认 WALLET_FUND_BNB=0.005 与 MIN_BNB_GAS 对齐', /WALLET_FUND_BNB: cfgNum\([^\n]*?, 0\.005, 'WALLET_FUND_BNB'\)/.test(core));

const tsh = read('templates/autofts.sh.tpl');
const tps = read('templates/autofts.ps1.tpl');
console.log('\n--- v1.14.0 源码能力标记（core.js / v9 / 模板 / 发行） ---');
check('v1.14.0 ops 模块齐全', ['wallet-lifecycle.mjs', 'ip-rotation.mjs', 'miners.mjs'].every(n => exists('src/v9/ops/' + n)));
check('v1.14.0 启动摘要行', core.includes('[v1.14.0] 每日官方限制标记=') && core.includes('储备钱包=') && core.includes('安全删除=') && core.includes('换IP=') && core.includes('矿机扫描与保护=') && core.includes('隔日空闲补转出=') && core.includes('转入/转出互斥=开'));
check('v1.14.0 每日限制标记(仅当天，次日自动取消)', ['function markWalletDailyLimited', 'function clearExpiredDailyLimits', 'WALLET_DAILY_LIMIT_MARK', 'WALLET_DAILY_LIMIT_TTL_MS', 'daily_limited', 'DAILY_LIMITED_UNTIL', 'DAILY_LIMITED_SCOPE', 'isDailyLimitError'].every(x => core.includes(x)) && v9src_early.includes('isDailyLimitCode'));
check('v1.14.0 储备钱包(1000, 不调用, 自动补足)', ['function ensureReserveWallets', 'WALLET_RESERVE_COUNT', 'WALLET_RESERVE_REFILL', 'isReserveWalletRecord', 'promoteReserveWallet', 'STATUS=reserve', '[储备钱包]'].every(x => core.includes(x)) && read('src/v9/ops/wallet-lifecycle.mjs').includes('planReserveTopUp'));
check('v1.14.0 安全删除(链上无矿机/无币/不可参加；列表/储备/矿机保护期不删)', ['async function cleanupSafeWallets', 'async function cmdCleanup', 'function minerDeletionBlockReason', 'WALLET_AUTO_DELETE', 'WALLET_CLEANUP_MS', 'WALLET_CLEANUP_INITIAL_DELAY_MS', "MODE === 'cleanup'", 'wallet-deleted', 'alerts.jsonl'].every(x => core.includes(x)) && v9src_early.includes('canDeleteWallet'));
check('v1.14.0 换 IP(同代理/切换代理/VPN/校验/直连提示)', ['async function handleIpBan', 'IP_ROTATE_ENABLED', 'IP_ROTATE_MODE', 'IP_ROTATE_CHECK_URL', 'IP_ROTATE_MAX_ATTEMPTS', 'VPN_ROTATE_COMMAND', 'IP_ROTATE_VERIFY', 'rotateUrl'].every(x => core.includes(x)) && v9src_early.includes('planIpRotation') && v9src_early.includes('parseExitIpResponse'));
check('v1.14.0 时间记录 + 隔日补转出 + 转入/转出互斥', ['function withTransferLock', 'OPS.transferBusy', 'function retryOverdueSweeps', 'SWEEP_IDLE_RETRY', 'SWEEP_RETRY_MS', 'TRANSFER_BUSY_TIMEOUT_MS', 'PENDING_SWEEP', 'LAST_FUNDED_AT', 'SWEPT_AT'].every(x => core.includes(x)) && read('src/v9/ops/wallet-lifecycle.mjs').includes('findMissedSweeps'));
check('v1.14.0 矿机扫描/保护/撤仓/转出(V9+FStar+旧矿机)', ['MINER_TRACK', 'MINER_SCAN_MS', 'MINER_SCAN_CONCURRENCY', 'MINER_RELEASE_DAYS', 'MINER_WITHDRAW_SLIPPAGE_BPS', 'V9_POSITION_VAULT_ADDR', 'FSTAR_POSITION_VAULT_ADDR', 'FSTAR_MINING_VAULT_ADDR', 'V9_GAME_LOCK_V7_ADDR', 'async function cmdMiners', 'minerTargetList', "MODE === 'miners'", 'MINER_UNTIL', 'minerDeletionBlockReason'].every(x => core.includes(x)) && v9src_early.includes('buildV9WithdrawMins') && v9src_early.includes('buildFstarWithdrawMins'));
check('v1.14.0 代理管理 CLI + 体检 + 速度优先', ['proxy-list', 'proxy-list-text', 'proxy-add', 'proxy-edit', 'proxy-del', 'proxy-clear', 'async function cmdProxyTest', "MODE === 'proxy-test'"].every(x => core.includes(x)) && read('src/v9/ops/affinity.mjs').includes('speedFirst') && read('src/v9/ops/proxy-pool.mjs').includes('setLatency'));
check('v1.14.0 默认 SNIPE 0/220 + 速度优先', /SNIPE_MIN_COUNT: cfgNum\([^\n]*?, 0, 'SNIPE_MIN_COUNT'\)/.test(core) && /SNIPE_MAX_COUNT: cfgNum\([^\n]*?, 220, 'SNIPE_MAX_COUNT'\)/.test(core) && read('src/v9/ops/affinity.mjs').includes('speedFirst = true'));
check('v1.14.0 模板：sh [11]代理管理/[12]矿机守护 + 三种新 CLI 模式', ['--cleanup)', '--miners)', '--proxy-test)', 'wiz_menu_proxy', 'wiz_menu_miners', 'wiz_proxy_add', 'wiz_proxy_edit', 'wiz_proxy_delete', 'wiz_proxy_clear', 'wiz_proxy_test', 'wiz_edit_proxy_pool_settings', 'wiz_edit_ip_rotate', 'wiz_edit_rpc_region_map', 'wiz_edit_guard_settings', 'wiz_miners_scan', 'wiz_miners_select', 'wiz_cleanup_wallets', '11) wiz_menu_proxy', '12) wiz_menu_miners', '[11] 代理管理', '[12] 矿机与钱包守护'].every(x => read('templates/autofts.sh.tpl').includes(x)));
check('v1.14.0 模板：ps1 [11]代理管理/[12]矿机守护 + 三种新 CLI 模式', ["'--cleanup'", "'--miners'", "'--proxy-test'", 'Show-MenuProxy', 'Show-MenuMiners', 'Add-Proxy', 'Edit-Proxy', 'Remove-Proxy', 'Clear-ProxyPool', 'Invoke-ProxyTest', 'Edit-ProxyPoolSettings', 'Edit-IpRotate', 'Edit-RpcRegionMap', 'Edit-GuardSettings', 'Invoke-MinersScan', 'Invoke-MinersSelect', 'Invoke-CleanupWallets', "'11' { Show-MenuProxy }", "'12' { Show-MenuMiners }", '[11] 代理管理', '[12] 矿机与钱包守护'].every(x => tps.includes(x)));
check('v1.14.0 模板：向导输出凭据隐藏/换IP/VPN 不回显', read('templates/autofts.sh.tpl').includes('wiz_proxy_text') && read('templates/autofts.sh.tpl').includes('wiz_vpn_text') && read('templates/autofts.sh.tpl').includes('已配置（隐藏）') && read('templates/autofts.ps1.tpl').includes('Get-VpnText') && read('templates/autofts.ps1.tpl').includes('Get-ProxyText') && read('templates/autofts.ps1.tpl').includes('已配置（隐藏）'));
check('v1.14.0 测试用例文件含 S52–S58 / M14–M15 / 34 项单测', read('test/sim/scenarios.js').includes("'S58") && read('test/ops-sim-e2e.js').includes('S58') && read('test/sim/modes.js').includes('M14') && read('test/sim/modes.js').includes('M15') && read('test/ops-modules.test.mjs').includes('v1.14.0'));

console.log('\n--- v1.11.0 源码能力标记（V9 引擎 / 更新器） ---');
const v9src = read('src/v9.js');
check('src/v9.js 存在且含 V9+FStar 许可 API', v9src.includes('/api/fstar-permit') && v9src.includes('entry-permit'));
check('登录竞态重试（BAD_LOGIN_SIGNATURE / CHALLENGE_EXPIRED / permit_login_retry）', v9src.includes('BAD_LOGIN_SIGNATURE') && v9src.includes('CHALLENGE_EXPIRED') && v9src.includes('permit_login_retry'));
check('验证码自动求解：ddddocr 优先 + tesseract.js 兜底', v9src.includes('ddddocr') && v9src.includes('tesseract.js') && v9src.includes('CAPTCHA_SOLVER_UNAVAILABLE'));
check('src/v9/captcha/auto-solver.mjs 存在', exists('src/v9/captcha/auto-solver.mjs'));
const upd = read('src/update.js');
check('更新器可解密 UPDATE_TOKEN_ENC（secret.key）', upd.includes('decryptConfigSecret(blob, dir)') && upd.includes('UPDATE_TOKEN_ENC') && upd.includes('ftssec1:'));
check('更新器支持 FTS_GITHUB_API_BASE', upd.includes('FTS_GITHUB_API_BASE'));

console.log('\n--- 模板 / 更新脚本标记 ---');
for (const t of ['templates/autofts.sh.tpl', 'templates/autofts.ps1.tpl']) {
  check(t + ' 使用 @@VERSION@@ 占位符', read(t).includes('@@VERSION@@'));
}
check('sh 模板：向导重排 7 大分类', ['[1] 账号管理', '[2] 入场与房间', '[3] 子币 FStar', '[4] 资金与授权', '[5] 市场与领取', '[6] 网站与自动化', '[7] 手续费 / Gas', '[8] 恢复默认值', '[9] 保存并退出'].every(s => tsh.includes(s)));
check('ps1 模板：向导重排 7 大分类', ['账号管理', '入场与房间', '子币 FStar', '资金与授权', '市场与领取', '网站与自动化', '手续费 / Gas', '恢复默认值', '保存并退出'].every(s => tps.includes(s)));
check('sh 模板：账号管理删除单个账号 + wadmin', tsh.includes('删除单个账号') && tsh.includes('wadmin add') && tsh.includes('wadmin del') && tsh.includes('wadmin limit') && tsh.includes('wadmin detect-referrer') && tsh.includes('wadmin set-update-token'));
check('ps1 模板：wadmin 子命令调用', tps.includes("'detect-referrer'") && tps.includes("'set-update-token'") && tps.includes('Invoke-Core'));
check('sh 模板：每日场次 0 = 当天 0 场 / 验证码自动识别', tsh.includes('0 = 当天 0 场') && tsh.includes('验证码自动识别') && tsh.includes('FTS_ALLOW_PIPE_INIT'));
check('ps1 模板：管道向导 / 每日场次 0 = 当天 0 场', tps.includes('FTS_ALLOW_PIPE_INIT') && tps.includes('0 = 当天 0 场'));
check('sh 模板：缺 Node/npm 自动安装', tsh.includes('ensure_node_npm') && tsh.includes('install_node_binary') && tsh.includes('linux_pkg_update_install'));
check('ps1 模板：缺 Node 自动安装', tps.includes('function Ensure-Node') && tps.includes('Find-NodeExe'));
check('sh 模板：向导 [10] 一键转回(立即执行 core.js sweep 把新建游戏钱包资金转回列表账户)', tsh.includes('[10] 一键转回') && tsh.includes('wiz_sweep_back') && tsh.includes('10) wiz_sweep_back ;;') && tsh.includes('core.js" sweep'));
check('ps1 模板：向导 [10] 一键转回(立即执行 core.js sweep 把新建游戏钱包资金转回列表账户)', tps.includes('[10] 一键转回') && tps.includes('function Invoke-SweepBack') && tps.includes("'10' { Invoke-SweepBack }") && tps.includes("Invoke-Core @('sweep')"));
for (const f of ['scripts/update.sh', 'scripts/update.ps1']) {
  const s = read(f);
  check(f + ' 自动装 Node 运行时 + Token 解密', s.includes('decryptConfigSecret') && s.includes('UPDATE_TOKEN_ENC') && s.includes('FTS_GITHUB_API_BASE') && s.includes('ftssec1:') && (f.endsWith('.sh') ? s.includes('ensure_node_npm') && s.includes('install_node_binary') : s.includes('Find-NodeExe')));
}

console.log('\n--- README 旧的不实陈述已清除 ---');
const readme = read('README.md');
for (const s of [
  'shishengh/FTS-Queue-Bot',
  '启动时不会检查更新',
  '没有任意转账能力',
  '无后台服务：脚本只跟 BSC 节点和游戏合约通信',
  '额度越小，资金占用越少'
]) {
  check('不含: ' + s, !readme.includes(s));
}
check('README 含外联域名说明', readme.includes('api.github.com') && readme.includes('registry.npmmirror.com'));
check('README 不再列官方源为依赖来源', !readme.includes('registry.npmjs.org'));
check('README 说明自动更新默认关闭', readme.includes('默认关闭'));
check('README 说明 WEB_AUTO_SYNC 默认 false', readme.includes('`WEB_AUTO_SYNC`') && readme.includes('`false`'));
check('README 含 v1.11.0 关键设置', ['secret.key', 'CAPTCHA_AUTO_SOLVE', 'APPROVE_MODE', 'SITE_DISCOVERY', 'UPDATE_TOKEN_ENC', 'DAILY_ENTRY_LIMIT_ENABLED', 'FSTAR_DAILY_ENTRY_LIMIT_ENABLED', 'autofts-extension-' + VER, '删除单个账号'].every(s => readme.includes(s)));
check('README 含 v1.12.0 关键设置/命令', ['PROXY_POOL', 'PROXY_CAPACITY_C', 'RPC_REGION_MAP', 'CAPACITY_POLICY', 'WALLET_AUTO_CREATE', 'WALLET_PARENT_ACCOUNT', 'SWEEP_ENABLED', 'SWEEP_GAS_RESERVE_PCT', 'SILENT_FAIL_DETECT', 'GAS_ACCELERATE', 'GAS_DAILY_ALERT_BNB', 'logs/alerts.jsonl', '--sweep', 'ops-sim-e2e', 'v1.12.0'].every(s => readme.includes(s)));
check('README 含 v1.13.0 关键设置/命令', ['ROOMS_AUTO', 'GAME_WALLETS_PER_PROXY', 'WALLET_PROVISION', 'GAME_WALLET_TOPUP', 'GAME_WALLET_DAILY_REACTIVATE', 'GAME_WALLET_FUND_TIME', 'WALLET_FUND_FTS', 'PROXY_HEALTHCHECK', 'PROXY_BINDINGS_FILE', 'SOCKS4', 'startLocalRelay', '0xDAaC64BCa20392279530D0f484185ea4E720a744', 'Room 3', 'S46', 'S50', 'v1.13.0'].every(s => readme.includes(s)) );
check('README 含 v1.13.0 收尾加固说明(一键转回 / 归集前 gas 预补 / 隔离钱包资金转回 / S51 / CLIENT_FORBIDDEN / quarantined)', ['一键转回', '归集前 gas 预补', 'S51', 'CLIENT_FORBIDDEN', 'quarantined', 'M12', 'M13'].every(s => readme.includes(s)));
check('README 含 v1.14.0 关键设置/命令', ['代理管理', '矿机与钱包守护', 'WALLET_DAILY_LIMIT_MARK', 'WALLET_RESERVE_COUNT', 'WALLET_AUTO_DELETE', 'IP_ROTATE_ENABLED', 'VPN_ROTATE_COMMAND', 'MINER_TRACK', 'MINER_RELEASE_DAYS', 'SWEEP_IDLE_RETRY', 'TRANSFER_BUSY_TIMEOUT_MS', '--cleanup', '--miners', '--proxy-test', '0/220', 'wadmin proxy-add', 'RPC_REGION_MAP', 'S52', 'S58', 'M14', 'M15', 'v1.14.0'].every(s => readme.includes(s)));
check('README 含 v1.14.0 安全/换IP/矿机/储备说明', ['安全删除', '储备钱包', '每日限制', '同代理换 IP', '提前撤仓', '隔日', '互斥', 'alerts.jsonl'].every(s => readme.includes(s)));

console.log('\n--- 示例配置默认值 ---');
const cfg = JSON.parse(read('config.example.json'));
check('WEB_AUTO_SYNC=false', cfg.WEB_AUTO_SYNC === false);
check('WEB_SYNC_ALLOW_FUNDS_KEYS=false', cfg.WEB_SYNC_ALLOW_FUNDS_KEYS === false);
check('AUTO_UPDATE=false', cfg.AUTO_UPDATE === false);
check('APPROVE_MODE=infinite（无限优先）', cfg.APPROVE_MODE === 'infinite');
check('FSTAR_APPROVE_WEB_ROUNDS=10', cfg.FSTAR_APPROVE_WEB_ROUNDS === 10);
check('APPROVE_MAX_ROUNDS=3', cfg.APPROVE_MAX_ROUNDS === 3);
check('APPROVE_MAX_USD=100', cfg.APPROVE_MAX_USD === 100);
check('无旧 APPROVE_ROUNDS / APPROVE_USD 字段', cfg.APPROVE_ROUNDS === undefined && cfg.APPROVE_USD === undefined);
check('CLAIM_WIN_SLIPPAGE_BPS=300', cfg.CLAIM_WIN_SLIPPAGE_BPS === 300);
check('FLEX_DONOR_KEEP_FTS=0', cfg.FLEX_DONOR_KEEP_FTS === 0);
check('GAME_URL 默认官方游戏页', cfg.GAME_URL === 'https://fatris.fans/dapp/game');
check('SITE_DISCOVERY=true', cfg.SITE_DISCOVERY === true);
check('UPDATE_REPO 指向官方仓库', cfg.UPDATE_REPO === '0041995/FTS-Queue-Bot');
check('无明文 UPDATE_TOKEN', cfg.UPDATE_TOKEN === undefined && cfg.UPDATE_TOKEN_ENC === undefined);
check('BROWSER_AUTO 默认 true', cfg.BROWSER_AUTO === true);
check('BROWSER_AUTO_INSTALL 默认 true', cfg.BROWSER_AUTO_INSTALL === true);
check('BROWSER_HEADLESS 默认 true', cfg.BROWSER_HEADLESS === true);
check('BROWSER_ENV_VARY 默认 true', cfg.BROWSER_ENV_VARY === true);
check('BROWSER_STAGGER_MS 默认 1200', cfg.BROWSER_STAGGER_MS === 1200);
check('EXTENSION_MODE 默认 auto', cfg.EXTENSION_MODE === 'auto');
check('CAPTCHA_AUTO_SOLVE 默认 true', cfg.CAPTCHA_AUTO_SOLVE === true);
check('CAPTCHA_MAX_ATTEMPTS 默认 3', cfg.CAPTCHA_MAX_ATTEMPTS === 3);
check('CAPTCHA_PAUSE_MS 默认 300000', cfg.CAPTCHA_PAUSE_MS === 300000);
check('CAPTCHA_BACKOFF_MS 默认 1500', cfg.CAPTCHA_BACKOFF_MS === 1500);
check('已移除旧验证码字段（CAPTCHA_MODE / COMMAND / EXTERNAL_URL）', cfg.CAPTCHA_MODE === undefined && cfg.CAPTCHA_COMMAND === undefined && cfg.CAPTCHA_EXTERNAL_URL === undefined);
check('DAILY_ENTRY_LIMIT_ENABLED=false', cfg.DAILY_ENTRY_LIMIT_ENABLED === false);
check('DAILY_ENTRY_LIMIT=0', cfg.DAILY_ENTRY_LIMIT === 0);
check('FSTAR_ENABLED 默认 true（同时入场）', cfg.FSTAR_ENABLED === true);
check('FSTAR_ROOMS 默认 [0,1,2]', Array.isArray(cfg.FSTAR_ROOMS) && cfg.FSTAR_ROOMS.join(',') === '0,1,2');
check('FSTAR_DAILY_ENTRY_LIMIT_ENABLED=false', cfg.FSTAR_DAILY_ENTRY_LIMIT_ENABLED === false);
check('FSTAR_DAILY_ENTRY_LIMIT 默认 0', cfg.FSTAR_DAILY_ENTRY_LIMIT === 0);
check('FSTAR_QUEUE_ADDR 默认官方 FStar 新队列(0xDAaC…)', cfg.FSTAR_QUEUE_ADDR === '0xDAaC64BCa20392279530D0f484185ea4E720a744');
check('FSTAR_ENTRY_VERIFIER_ADDR 默认官方 FStar 新验签(0x8f20…)', cfg.FSTAR_ENTRY_VERIFIER_ADDR === '0x8f20Ad9877E696e6637e64C9c6EE02768472307D');
check('FSTAR_API_BASE 默认官方 FStar 许可 API', cfg.FSTAR_API_BASE === 'https://fatris.fans/api/fstar-permit');
check('FSTAR_GAME_URL 默认官方 FStar 门户', cfg.FSTAR_GAME_URL === 'https://fatris.fans/fstar/');
check('FTS_TOKEN_ADDR 默认官方 FTS', cfg.FTS_TOKEN_ADDR === '0xe27023ef180541ce8dce4f507c7914b1f59fd96c');
check('PERMIT_API_BASE 默认官方 V9 许可 API', cfg.PERMIT_API_BASE === 'https://fatris.fans/api/entry-permit');
check('已移除 CHILD_* 占位设置', !Object.keys(cfg).some(k => k.startsWith('CHILD_')));
check('v1.12.0: PROXY_POOL 默认空数组（直连单出口）', Array.isArray(cfg.PROXY_POOL) && cfg.PROXY_POOL.length === 0);
check('v1.12.0: PROXY_CAPACITY_C=6 / PROXY_WINDOW_MS=600000 / 冷却 300000 / 封禁 3600000', cfg.PROXY_CAPACITY_C === 6 && cfg.PROXY_WINDOW_MS === 600000 && cfg.PROXY_COOLDOWN_MS === 300000 && cfg.PROXY_BAN_COOLDOWN_MS === 3600000);
check('v1.12.0/v1.13.0: PROXY_STRICT=false / PROXY_FALLBACK_DIRECT=false(不再静默回退直连) / PROXY_ATTRIBUTION=true / PROXY_HEALTHCHECK=true / PROXY_BINDINGS_FILE', cfg.PROXY_STRICT === false && cfg.PROXY_FALLBACK_DIRECT === false && cfg.PROXY_ATTRIBUTION === true && cfg.PROXY_HEALTHCHECK === true && cfg.PROXY_HEALTH_TIMEOUT_MS === 8000 && cfg.PROXY_BINDINGS_FILE === 'proxy-bindings.json');
check('v1.12.0: CAPACITY_POLICY=warn / CAPACITY_ACK=false / RPC_REGION_MAP={}', cfg.CAPACITY_POLICY === 'warn' && cfg.CAPACITY_ACK === false && cfg.RPC_REGION_MAP && Object.keys(cfg.RPC_REGION_MAP).length === 0);
check('v1.13.0: WALLET_AUTO_CREATE=true / WALLET_PROVISION=true / GAME_WALLETS_PER_PROXY=1 / GAME_WALLET_TOPUP=true / GAME_WALLET_DAILY_REACTIVATE=true / GAME_WALLET_FUND_TIME=08:50 / WALLET_FUND_FTS=0', cfg.WALLET_AUTO_CREATE === true && cfg.WALLET_AUTO_FUND === true && cfg.WALLET_FUND_BNB === 0.005 && cfg.WALLET_FUND_USDT === 10 && cfg.WALLET_FUND_FTS === 0 && cfg.WALLET_PROVISION === true && cfg.GAME_WALLETS_PER_PROXY === 1 && cfg.GAME_WALLET_TOPUP === true && cfg.GAME_WALLET_DAILY_REACTIVATE === true && cfg.GAME_WALLET_FUND_TIME === '08:50');
check('v1.13.0: SWEEP_ENABLED=true(默认日终归集) / SWEEP_TIME=23:55 / SWEEP_GAS_RESERVE_PCT=130 / SWEEP_DUST 含 BNB', cfg.SWEEP_ENABLED === true && cfg.SWEEP_TIME === '23:55' && cfg.SWEEP_GAS_RESERVE_PCT === 130 && cfg.SWEEP_DUST && cfg.SWEEP_DUST.BNB === '0.0001');
check('v1.13.0: ROOMS=[0,1,2,3] / ROOMS_AUTO=true', Array.isArray(cfg.ROOMS) && cfg.ROOMS.join(',') === '0,1,2,3' && cfg.ROOMS_AUTO === true);
check('v1.12.0: SILENT_FAIL_DETECT=true / SILENT_FAIL_THRESHOLD=2 / SILENT_FAIL_COOLDOWN_MS=60000', cfg.SILENT_FAIL_DETECT === true && cfg.SILENT_FAIL_THRESHOLD === 2 && cfg.SILENT_FAIL_COOLDOWN_MS === 60000);
check('v1.12.0: GAS_ACCELERATE=false / GAS_DAILY_ALERT_BNB=0.01 / GAS_SPIKE_FACTOR=5', cfg.GAS_ACCELERATE === false && cfg.GAS_DAILY_ALERT_BNB === 0.01 && cfg.GAS_SPIKE_FACTOR === 5);
check('v1.14.0: 抢位默认放宽 SNIPE_MIN_COUNT=0 / SNIPE_MAX_COUNT=220', cfg.SNIPE_MIN_COUNT === 0 && cfg.SNIPE_MAX_COUNT === 220);
check('v1.14.0: WALLET_DAILY_LIMIT_MARK=true / WALLET_DAILY_LIMIT_TTL_MS=0', cfg.WALLET_DAILY_LIMIT_MARK === true && cfg.WALLET_DAILY_LIMIT_TTL_MS === 0);
check('v1.14.0: WALLET_RESERVE_COUNT=1000 / WALLET_RESERVE_REFILL=true', cfg.WALLET_RESERVE_COUNT === 1000 && cfg.WALLET_RESERVE_REFILL === true);
check('v1.14.0: WALLET_AUTO_DELETE=true / WALLET_CLEANUP_MS=600000 / WALLET_CLEANUP_INITIAL_DELAY_MS=60000', cfg.WALLET_AUTO_DELETE === true && cfg.WALLET_CLEANUP_MS === 600000 && cfg.WALLET_CLEANUP_INITIAL_DELAY_MS === 60000);
check('v1.14.0: SWEEP_IDLE_RETRY=true / SWEEP_RETRY_MS=60000 / TRANSFER_BUSY_TIMEOUT_MS=120000', cfg.SWEEP_IDLE_RETRY === true && cfg.SWEEP_RETRY_MS === 60000 && cfg.TRANSFER_BUSY_TIMEOUT_MS === 120000);
check('v1.14.0: IP_ROTATE_ENABLED=true / IP_ROTATE_MODE=auto / URL / TIMEOUT=8000 / DELAY=1500 / MIN_INTERVAL=30000 / MAX_ATTEMPTS=2 / VERIFY=true', cfg.IP_ROTATE_ENABLED === true && cfg.IP_ROTATE_MODE === 'auto' && cfg.IP_ROTATE_CHECK_URL === 'https://api.ipify.org?format=json' && cfg.IP_ROTATE_TIMEOUT_MS === 8000 && cfg.IP_ROTATE_DELAY_MS === 1500 && cfg.IP_ROTATE_MIN_INTERVAL_MS === 30000 && cfg.IP_ROTATE_MAX_ATTEMPTS === 2 && cfg.IP_ROTATE_VERIFY === true);
check('v1.14.0: VPN_ROTATE_COMMAND 默认空 / VPN_ROTATE_TIMEOUT_MS=30000', cfg.VPN_ROTATE_COMMAND === '' && cfg.VPN_ROTATE_TIMEOUT_MS === 30000);
check('v1.14.0: MINER_TRACK=true / SCAN_MS=900000 / CONCURRENCY=4 / RELEASE_DAYS=100 / SLIPPAGE_BPS=200', cfg.MINER_TRACK === true && cfg.MINER_SCAN_MS === 900000 && cfg.MINER_SCAN_CONCURRENCY === 4 && cfg.MINER_RELEASE_DAYS === 100 && cfg.MINER_WITHDRAW_SLIPPAGE_BPS === 200);
check('v1.14.0: 矿机合约默认地址(V9/FStar PositionVault·矿机/锁仓/LP pair)', cfg.V9_POSITION_VAULT_ADDR === '0x5eA94E38D6ea83AC95871990052Edb91126c50bc' && cfg.V9_GAME_LOCK_V7_ADDR === '0x2bb05FAD64c64d827051Cdf863E5f3cFeB8aA4d3' && cfg.V9_LEGACY_GAME_LOCK_V7_ADDR === '0x8f25C66c047E76b3567B917dA0Dad5B6a512073B' && cfg.FSTAR_POSITION_VAULT_ADDR === '0x747988547359E82e1D4F4c1800625f52F1bFa999' && cfg.FSTAR_MINING_VAULT_ADDR === '0x1690449c616d6cB66dbcA558553551d020572A4b' && cfg.V9_PAIR_ADDR === '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3' && cfg.FSTAR_PAIR_ADDR === '0x15aec9d0803be8205585B072E2cE5026730753D8');

console.log('\n--- 发行版产物 ---');
const assets = [
  'autofts.sh', 'autofts.ps1', 'update.sh', 'update.ps1', 'update.js', 'README.md',
  'autofts-extension-' + VER + '.crx', 'autofts-extension-' + VER + '.zip',
  'extension-id.txt', 'extension-id.json', 'extension-public-key.pem'
];
for (const a of assets) check('dist/' + a + ' 存在', exists('dist/' + a));
check('dist/SHA256SUMS.txt 存在', exists('dist/SHA256SUMS.txt'));
if (assets.every(a => exists('dist/' + a)) && exists('dist/SHA256SUMS.txt')) {
  for (const a of ['autofts.sh', 'autofts.ps1']) {
    const body = read('dist/' + a);
    check('dist/' + a + ' 头部含 v' + VER, body.split('\n').slice(0, 6).join('\n').includes('v' + VER));
    check('dist/' + a + ' 无残留占位符', !body.includes('@@'));
    check('dist/' + a + ' 无旧引擎版本号', !body.includes('2.2-v8'));
  }
  const dsh = read('dist/autofts.sh');
  check('dist/autofts.sh 内嵌新授权逻辑', dsh.includes('function computeApproveTarget('));
  check('dist/autofts.sh 内嵌资金字段冻结', dsh.includes('WEB_SYNC_ALLOW_FUNDS_KEYS'));
  check('dist/autofts.sh 内嵌 V9/FStar 许可引擎', dsh.includes('api/fstar-permit') && dsh.includes('enterQueueWithPermit'));
  check('dist/autofts.sh 内嵌 v1.11.0 能力', ['function fstarClaimLoop', 'function cmdWalletAdmin', 'function detectReferrerFor', 'function discoverSiteConfig(', 'CAPTCHA_AUTO_SOLVE', 'AUTO_ENC_VERSION = 2', 'ensure_node_npm'].every(s => dsh.includes(s)));
  check('dist/autofts.sh 内嵌 v1.12.0 能力', ['function permitGate', 'function sweepAllWallets', 'function verifyTxOnChain', 'function reassessCapacity', 'function readConsensus', 'function createAndFundWorkingWallet', 'recordTxGas', 'WALLET_AUTO_CREATE', '[v1.12.0] 多代理调度=', 'BanAttributor', 'runWalletSweep', 'ops: ops_exports'].every(s => dsh.includes(s)));
  check('dist/autofts.sh 内嵌 v1.13.0 能力', ['function alignRoomsWithChain', 'function provisionGameWallets', 'function reactivateSweptGameWallets', 'function funderTopUp', 'function healthCheckProxies', 'function applyProxyAffinity', 'startLocalRelay', 'probeProxyTunnel', 'socks4Connect', '[v1.13.0] 钱包角色:', 'GAME_WALLETS_PER_PROXY', '0xDAaC64BCa20392279530D0f484185ea4E720a744', 'proxy-bindings.json', 'ROOM_NAMES = { 0: \'10U\', 1: \'50U\', 2: \'100U\', 3: \'10U\' }'].every(s => dsh.includes(s)));
  check('dist/autofts.sh 含 --sweep 模式', dsh.includes('--sweep)    MODE="sweep"'));
  check('dist/autofts.sh 内嵌 v1.14.0 能力', ['[v1.14.0] 每日官方限制标记=', 'async function ensureReserveWallets', 'async function cleanupSafeWallets', 'async function cmdCleanup', 'async function cmdMiners', 'async function cmdProxyTest', 'function withTransferLock', 'async function retryOverdueSweeps', 'async function handleIpBan', 'wiz_menu_proxy', 'wiz_menu_miners', 'wiz_proxy_add', 'wiz_edit_guard_settings', 'wiz_miners_select', 'wiz_cleanup_wallets', '--cleanup)', '--miners)', '--proxy-test)', 'planIpRotation', 'canDeleteWallet', 'buildV9WithdrawMins'].every(s => dsh.includes(s)));
  const dps = read('dist/autofts.ps1');
  check('dist/autofts.ps1 内嵌 v1.14.0 向导', ['Show-MenuProxy', 'Show-MenuMiners', 'Add-Proxy', 'Edit-GuardSettings', 'Invoke-MinersSelect', 'Invoke-CleanupWallets', "'11' { Show-MenuProxy }", "'12' { Show-MenuMiners }"].every(s => dps.includes(s)));
  check('dist/autofts.ps1 含 --cleanup/--miners/--proxy-test 模式', dps.includes("$a -eq '--cleanup'") && dps.includes("$a -eq '--miners'") && dps.includes("$a -eq '--proxy-test'"));
  check('dist/autofts.sh 默认 SNIPE 0/220 与向导一致', tsh.includes('WIZ_MIN="0"; WIZ_MAX="220"') && dps.includes("$Script:WizMin = '0'; $Script:WizMax = '220'"));

  check('dist/autofts.sh 内嵌 v1.13.0 归集加固 + 向导 [10] 一键转回 + CLIENT_FORBIDDEN 分类', ['async function topUpSweepGas', '[10] 一键转回', 'wiz_sweep_back', 'CLIENT_FORBIDDEN', '[归因] 受限钱包资金已转回列表账户', '跳过重复下发 gas'].every(s => dsh.includes(s)));
  check('dist/autofts.ps1 内嵌向导 [10] 一键转回', read('dist/autofts.ps1').includes('Invoke-SweepBack') && read('dist/autofts.ps1').includes('[10] 一键转回'));
  check('dist/autofts.ps1 含 --sweep 模式', read('dist/autofts.ps1').includes("$a -eq '--sweep'"));
  check('dist/update.js 与 src/update.js 逐字节一致', sha('dist/update.js') === sha('src/update.js'));
  check('dist/update.sh 无残留占位符', !read('dist/update.sh').includes('@@'));
  check('dist/update.ps1 无残留占位符', !read('dist/update.ps1').includes('@@'));

  const lines = read('dist/SHA256SUMS.txt').trim().split(/\r?\n/);
  check('SHA256SUMS.txt 恰好 ' + assets.length + ' 行', lines.length === assets.length, String(lines.length));
  const map = {};
  for (const l of lines) {
    const m = /^([a-fA-F0-9]{64})\s+(\S+)$/.exec(l.trim());
    if (m) map[m[2]] = m[1].toLowerCase();
  }
  for (const a of assets) {
    check('SHA256SUMS 中 ' + a + ' 哈希与实际一致', map[a] === sha('dist/' + a), map[a] || '缺失');
  }
  const oldExt = fs.readdirSync(path.join(ROOT, 'dist')).filter(n => /^autofts-extension-1\.10\.0\./.test(n));
  check('dist 无旧版 1.10.0 扩展残留', oldExt.length === 0, oldExt.join(','));
  const oldExt11 = fs.readdirSync(path.join(ROOT, 'dist')).filter(n => /^autofts-extension-1\.11\.0\./.test(n));
  check('dist 无旧版 1.11.0 扩展残留', oldExt11.length === 0, oldExt11.join(','));
  const oldExt12 = fs.readdirSync(path.join(ROOT, 'dist')).filter(n => /^autofts-extension-1\.12\.0\./.test(n));
  check('dist 无旧版 1.12.0 扩展残留', oldExt12.length === 0, oldExt12.join(','));
  const oldExt13 = fs.readdirSync(path.join(ROOT, 'dist')).filter(n => /^autofts-extension-1\.13\.0\./.test(n));
  check('dist 无旧版 1.13.0 扩展残留', oldExt13.length === 0, oldExt13.join(','));
}

console.log('\n--- 发版工作流 ---');
const wf = read('.github/workflows/release.yml');
check('tag 触发而不是 push main 自动发版', wf.includes("tags: ['v*']") && !wf.includes('branches: [main]'));
check('校验 VERSION 与 tag 一致', wf.includes('校验 VERSION 与 tag 一致'));
check('Release 正文统一用 RELEASE_NOTES.md', wf.includes('--notes-file RELEASE_NOTES.md'));
check('同版本可覆盖附件', wf.includes('--clobber'));
check('用 build.py 生成校验和', wf.includes('python3 build/build.py'));
check('发版前校验扩展产物', wf.includes('node build/build-extension.mjs --verify'));
check('发版前跑统一回归入口（含 v9-engine、v9-sim-e2e、update-mock、ops-modules、ops-sim-e2e）', wf.includes('node test/run-all.js') && ['v9-sim-e2e.js', 'update-mock.js', 'ops-modules.test.mjs', 'ops-sim-e2e.js', 'release-consistency.js'].every(n => read('test/run-all.js').includes(n)));
check('工作流校验 VERSION / package.json / extension manifest 版本一致', wf.includes('校验版本一致（VERSION / package.json / extension manifest.json）') && wf.includes("readFileSync('package.json','utf8')).version") && wf.includes("readFileSync('extension/manifest.json','utf8')).version"));
check('工作流回归清单为 24 项', (read('test/run-all.js').match(/\['[a-z0-9.-]+\.(?:js|mjs)', \[/g) || []).length === 24 && wf.includes('全部 24 项'));
check('Release 附件含扩展 CRX/ZIP 与 ID 元数据', wf.includes('autofts-extension-' + VER + '.crx') && wf.includes('autofts-extension-' + VER + '.zip') && wf.includes('extension-id.json'));

console.log('');
if (bad === 0) { console.log('✅ 全部通过: 源代码 / 发行版 / README / 文档完全对齐到 v' + VER); process.exit(0); }
console.log(`❌ ${bad} 项不一致`); process.exit(1);
