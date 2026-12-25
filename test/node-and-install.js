#!/usr/bin/env node
/**
 * 节点池修复 + 依赖安装无交互 回归测试
 *
 * 验证:
 *   1) 默认节点池与 2026-11-29 三项加严实测一致(剔除失效节点、包含全部实测可用节点、容量>=10)
 *   2) 探测用独立短超时 PROBE_TIMEOUT_MS，且 probe 实际用它
 *   3) rotate 并行探测(Promise.all)，不再串行 for+await
 *   4) 币价来自 DEX pair 储备，不读市场挂单价；买卖走 market
 *   4b) selftest 合约对象随节点轮换重建
 *   4c) v1.8.6: mgr.rpc 回调必须使用节点池选中的 provider(闸门与实际请求一致)
 *   5) sh/ps1 的 npm install 都带 --yes + CI=1 + npm_config_yes
 *
 * 用法: node test/node-and-install.js
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.dirname(__dirname);
const core = fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8');
const sh = fs.readFileSync(path.join(ROOT, 'templates', 'autofts.sh.tpl'), 'utf8');
const ps = fs.readFileSync(path.join(ROOT, 'templates', 'autofts.ps1.tpl'), 'utf8');
const shUpdate = fs.readFileSync(path.join(ROOT, 'scripts', 'update.sh'), 'utf8');
const psUpdate = fs.readFileSync(path.join(ROOT, 'scripts', 'update.ps1'), 'utf8');
let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n + (d ? ' -> ' + d : '')); } };

// 1) 节点池 (2026-11-29 真实链基准测试 + 100 账号压测定稿:
// 三项加严探测 + 并发4~20稳定性 + 并发脆弱筛查 + revert data 完整性)
// 剔除依据: sentio(连接失败) / meowrpc(队列eth_call不支持) / drpc HTTP(串行OK但并发>=2全400) /
// blockrazor(负载下剥离revert data, 破坏领取分类) / defibit1、ninicoin1(超时) /
// 1rpc(eth_call 14.6s) / bscrpc.com(401) / ankr、tenderly、nodies 等不通。
const bad = ['bsc.rpc.sentio.xyz', 'bsc-dataseed1.defibit.io', 'bsc-dataseed1.ninicoin.io', '1rpc.io/bnb', 'bscrpc.com', 'bsc.blockrazor.xyz'];
for (const b of bad) check('默认池不含失效节点 ' + b, !core.includes("'https://" + b + "'"));
check("HTTP 池不含并发脆弱的 drpc(串行OK并发全400, 实测剔除; WSS 保留)", !/'https:\/\/bsc\.drpc\.org'/.test(core));
check('WSS 池保留 drpc(WS 实测正常)', core.includes("'wss://bsc.drpc.org'"));
for (const g of [
  'bsc-dataseed.bnbchain.org', 'bsc-dataseed3.bnbchain.org', 'bsc-dataseed4.bnbchain.org',
  'bsc-rpc.publicnode.com', 'bsc.publicnode.com', 'rpc-bsc.48.club',
  'bsc-dataseed2.defibit.io', 'bsc-dataseed3.defibit.io', 'bsc-dataseed3.ninicoin.io', 'bsc-dataseed2.ninicoin.io',
  'bsc-mainnet.public.blastapi.io', 'bsc.rpc.blxrbdn.com', '56.rpc.thirdweb.com'
]) {
  check('默认池含实测可用节点 ' + g, core.includes("'https://" + g + "'"));
}
const poolBlock = core.slice(core.indexOf("cfgArr(userCfg.HTTP_POOL"), core.indexOf("], 'HTTP_POOL')"));
const poolUrls = poolBlock.match(/'https:\/\/[^']+'/g) || [];
check('默认 HTTP_POOL 节点数 >= 10(多节点分层容量)', poolUrls.length >= 10, '实际 ' + poolUrls.length);
check('默认 HTTP_POOL 全部为 https', poolUrls.length > 0 && poolUrls.every(u => u.startsWith("'https://")));
const wssBlock = core.slice(core.indexOf("cfgArr(userCfg.WSS_POOL"), core.indexOf("], 'WSS_POOL')"));
const wssUrls = wssBlock.match(/'wss:\/\/[^']+'/g) || [];
check('默认 WSS_POOL >= 3 个且全部为 wss', wssUrls.length >= 3 && wssUrls.every(u => u.startsWith("'wss://")), '实际 ' + wssUrls.length);

// 1b) meowrpc 半残节点已剔除
check('默认池不含 meowrpc(不支持队列eth_call)', !core.includes("'https://bsc.meowrpc.com'"));

// 2) 探测超时
check('有 PROBE_TIMEOUT_MS 配置项', /PROBE_TIMEOUT_MS:\s*cfgNum/.test(core));
const probeFn = core.slice(core.indexOf('async probe(url)'), core.indexOf('async pickBest()'));
check('probe 用 PROBE_TIMEOUT_MS 探测 getBlockNumber', probeFn.includes('CFG.PROBE_TIMEOUT_MS') && probeFn.includes('getBlockNumber'));
check('probe 用 PROBE_TIMEOUT_MS 探测 eth_call', probeFn.includes('CFG.PROBE_TIMEOUT_MS') && probeFn.includes('eth_call'));
check('probe 额外探测队列合约 roomCount()', probeFn.includes('0xdf93a4e3') && probeFn.includes('CFG.QUEUE_ADDR'));
check('probe 含并发脆弱筛查(4路并发, >=2失败剔除)', /Promise\.allSettled/.test(probeFn) && /burstFail >= 2/.test(probeFn));
check('probe 含 revert data 完整性筛查(0xd526ec6c 必然revert探测)', probeFn.includes('0xd526ec6c') && /剥离 revert data/.test(probeFn));
// v1.8.6: 真实链压测发现官方 dataseed 限流批量 eth_call、thirdweb 对批量请求体 413
check('禁用 ethers 请求合批(batchMaxCount:1)', /batchMaxCount: 1/.test(core) && /PROVIDER_OPTS/.test(core));
check('NodeConn 与 makeProvider 都走统一 PROVIDER_OPTS', (core.match(/new ethers\.JsonRpcProvider\(\w+, CFG\.CHAIN_ID, PROVIDER_OPTS\)/g) || []).length >= 2);
// v1.8.6: 429 匹配必须带词边界(错误详情里的 calldata/地址十六进制含 "429" 会误触发冷却)
check('isNetworkErr 的 429 带词边界', /\\b429\\b/.test(core.slice(core.indexOf('function isNetworkErr('), core.indexOf('function isNetworkErr(') + 900)));
check('isRateLimited 覆盖 BAD_DATA 批量限流形态', /BAD_DATA/.test(core.slice(core.indexOf('function isRateLimited('), core.indexOf('function isNodeCallUnsupported('))));
check('有 isNodeCallUnsupported 识别函数', /function isNodeCallUnsupported/.test(core));
check('探测识别不支持eth_call的半残节点', /eth_call is not supported/.test(core));
check('mgr.rpc 把节点故障纳入transient', /nodeBroken/.test(core) && /isNodeCallUnsupported\(lastErr\)/.test(core));
// v1.8.6 分级冷却: 能力型故障(eth_call 不支持)仍 5 分钟; 网络类抖动 5s 起指数升级(防 100 账号风暴连锁冷却)
check('能力型故障冷却5分钟', /isNodeCallUnsupported\(lastErr\)\s*\?\s*300000/.test(core));
check('网络类抖动分级冷却(5s起指数升级封顶300s)', /Math\.min\(300000, 5000 \* Math\.pow\(2, Math\.max\(0, usedNode\.failed - 1\)\)\)/.test(core));
check('成功后清零连续失败计数', /node\.failed = 0;/.test(core));
check('后台循环按账号错峰启动', /loopIdx\+\+ \* CFG\.ACCOUNT_STAGGER_MS/.test(core) && /setTimeout\(\(\) => claimLoop\(inst\), loopDelay\)/.test(core));

// 3) rotate 并行
const rotateFn = core.slice(core.indexOf('async _rotate()'), core.indexOf('async rpc(fn'));
check('rotate 用 Promise.all 并行探测', rotateFn.includes('Promise.all'));
check('rotate 不再串行 for await probe', !/for\s*\(let i[\s\S]*await this\.probe/.test(rotateFn));

// 4) 币价链路
const priceFn = core.slice(core.indexOf('async function getFtsSpotPrice'), core.indexOf('async function scanMarketOrders'));
check('查价走 market.pair()', priceFn.includes('market.pair()'));
check('查价走 pair.getReserves()', priceFn.includes('pair.getReserves()'));
check('查价不读市场挂单价', core.includes('从 DEX pair 储备算 USDT/FTS，不读市场挂单价'));
check('买卖走 market.createOrder/fillOrder', core.includes("method: 'createOrder'") && core.includes("method: 'fillOrder'"));

// 4b) selftest 合约对象随节点轮换重建
check('selftest 有 bindSelftest 重绑函数', /function bindSelftest\(p\)/.test(core));
check('selftest 注册了 onRotate 重绑', /mgr\.onRotate\(bindSelftest\)/.test(core));
check('selftest probe 每次重试重绑 provider', core.includes('bindSelftest(p); return withTimeout(fn()'));
check('selftest 无固化 const qRead/uRead', !/const qRead = new ethers\.Contract/.test(core));

// 4c) v1.8.6: mgr.rpc 回调必须用"节点池选中的 provider"发请求。
// 旧实现回调忽略参数 p、用固化在主节点/账号节点上的合约对象，导致闸门记账的节点
// 和实际收到请求的节点不一致(共享读全打主节点，每节点并发保护失效)。
check('有 contractFor(p,addr,abi) 按 provider 缓存只读合约', /function contractFor\(p, addr, abi\)/.test(core));
check('有 queueOf/usdtOf 快捷绑定', /const queueOf = p =>/.test(core) && /const usdtOf = p =>/.test(core));
// v1.12.0: 关键状态读改为 readConsensus(p => queueOf(p).xxx) —— 内部仍走 mgr.rpc 并被选中节点的 provider 调用(且额外与第二节点交叉核验)
check('共享状态读走选中节点(queueOf)', (core.includes('mgr.rpc(p => queueOf(p).currentRound(room)') || core.includes('readConsensus(p => queueOf(p).expectedRound(room)')) && (core.includes('mgr.rpc(p => queueOf(p).roundInfo(room, rId))') || core.includes('readConsensus(p => queueOf(p).roundInfo(room, rId)')) && /function readConsensus[\s\S]{0,400}mgr\.rpc\(\(p, node\) =>/.test(core));
check('领取预检走选中节点(staticCall)', core.includes('queueOf(p).claimRefundAndAirdrop.staticCall') && core.includes('queueOf(p).claimWin.staticCall'));
check('余额/授权读走选中节点(usdtOf)', (core.includes('mgr.rpc(p => usdtOf(p).balanceOf(inst.address)') || core.includes('readConsensus(p => usdtOf(p).balanceOf(inst.address)')) && core.includes('usdtOf(p).allowance(inst.address, CFG.QUEUE_ADDR)'));
check('不再有忽略 p 的 inst 固化合约读', !/mgr\.rpc\(p => inst\.(queue|usdt|provider|mining|legacyMining)\./.test(core));
check('readQueue 全局固化合约已移除', !/let readQueue/.test(core) && !/function bindRead/.test(core));
check('账号级读取带 preferred=inst.node(账号专属节点优先)', core.includes('mgr.rpc(p => queueOf(p).currentRound(room), null, inst.node)'));
check('交易循环每轮重建 market 合约(跟随节点轮换)', /while \(true\) \{\r?\n    const market = new ethers\.Contract\(CFG\.MARKET_ADDR, MARKET_ABI, inst\.wallet\);/.test(core));
// v1.8.6: rotate 也要把探测结果同步进节点池(否则启动期被剔除的节点恢复后永不复活)
check('有 syncPool 同步方法(pickBest/rotate 共用)', /syncPool\(rs\) \{/.test(core));
check('pickBest 与 _rotate 都调用 syncPool', (core.match(/this\.syncPool\(rs\);/g) || []).length >= 2);
// v1.8.6: ethers v6 把节点限流包成 UNKNOWN_ERROR("could not coalesce error")，isRateLimited 必须识别该形态
const rlf = core.slice(core.indexOf('function isRateLimited('), core.indexOf('function isNodeCallUnsupported('));
check('isRateLimited 识别 ethers v6 coalesced 限流(UNKNOWN_ERROR)', /UNKNOWN_ERROR/.test(rlf) && /too many requests\|rate limit/i.test(rlf));
check('isRateLimited 的 UNKNOWN_ERROR 分支不认裸 429/exceed(防误伤业务 revert)', !/UNKNOWN_ERROR[\s\S]*?\|\s*429/.test(rlf));

// 5) npm 无交互
const shNpm = sh.split('\n').filter(l => l.includes('npm install --yes'));
check('sh npm install 带 --yes', shNpm.length > 0);
check('sh npm install 带 CI=1', shNpm.some(l => l.includes('CI=1')));
check('sh npm install 带 npm_config_yes', shNpm.some(l => l.includes('npm_config_yes=true')));
const psNpm = ps.split('\n').filter(l => l.includes('install --yes --registry='));
check('ps1 npm install 带 --yes', psNpm.length > 0);
check('ps1 设 CI=1', ps.includes("$env:CI = '1'"));
check('ps1 设 npm_config_yes', ps.includes("$env:npm_config_yes = 'true'"));
check('ps1 用 try/finally 恢复环境变量', ps.includes('finally') && ps.includes('$env:CI = $oldCI'));

// 6) v1.11.0: 系统过旧/无 npm 时自动安装 Node/npm(更新脚本也要有)
check('sh 模板: 缺 Node/npm 自动安装(ensure_node_npm)', sh.includes('ensure_node_npm()') && sh.includes('ensure_node_npm; then'));
check('sh 模板: 覆盖 Termux / 各 Linux 包管理器 / 官方 Node 二进制兜底', sh.includes('termux_install_node') && sh.includes('linux_pkg_update_install') && sh.includes('install_node_binary'));
check('sh 模板: 二进制兜底含国内镜像(npmmirror/tuna/官方)', sh.includes('https://npmmirror.com/mirrors/node') && sh.includes('https://mirrors.tuna.tsinghua.edu.cn/nodejs-release') && sh.includes('https://nodejs.org/dist'));
check('ps1 模板: 缺 Node 自动安装(winget + Node zip 国内镜像下载到 runtime\\node)', ps.includes('function Ensure-Node') && ps.includes('Expand-Archive') && ps.includes('npmmirror.com/mirrors/node'));
check('update.sh: 自带 Node 自动安装(不依赖主脚本)', shUpdate.includes('ensure_node_npm()') && shUpdate.includes('install_node_binary'));
check('update.ps1: 自带 Node 自动安装', psUpdate.includes('function Test-NodeOk') && psUpdate.includes('Expand-Archive'));

console.log('');
if (fail === 0) { console.log('✅ 全部通过 (' + pass + ' 项)'); process.exit(0); }
console.log('❌ ' + fail + ' 项失败 / 共 ' + (pass + fail) + ' 项'); process.exit(1);
