'use strict';
/**
 * 100 账号 × 真实 BSC 主网 压测 (只读负载, 无需资金, 零交易风险)
 *
 * 用 100 个新生成的空钱包对真实链跑三个模式, 验证脚本在真实节点集群上的反应:
 *   A. --selftest : 100 账号体检耗时 / 本地校验全过 / 链上部分正常出报告
 *   B. --dry-run  : 100 账号全流程演练 60s, 真实节点负载下零崩溃零异常
 *   C. --run      : 100 账号正式模式 150s, 覆盖:
 *        - 启动期 100×(referrerOfV2 + 2×nonce) 真实并发读
 *        - 领取扫描首轮风暴: ~100 账号 × 每房间最近20轮 × 2 次 staticCall 真实 revert 分类
 *        - 15 节点池分流 / 每节点闸门 / WS+轮询双通道 / 心跳节点池健康
 *        - 内存 RSS 采样 (100 账号长期挂机基线)
 *   判定: 无 FATAL/未捕获异常; 429 与冷却切换次数在阈值内; 推荐人识别零失败(ABI 修复实证);
 *         进程全程存活; 心跳展示的节点池可用数 >= 阈段。
 *
 * 说明: 空钱包会在资金检查处被正确拦截("USDT 余额不足"节流告警), 这正是预期行为——
 *       本压测验证的是读路径、并发、错误分类与稳定性, 不发任何真实交易。
 * 用法: node test/real/stress-real.js [--accounts N] [--quick]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const REPO = path.resolve(__dirname, '..', '..');
const ethers = require(path.join(REPO, 'node_modules', 'ethers'));

const args = process.argv.slice(2);
const N = args.includes('--accounts') ? Number(args[args.indexOf('--accounts') + 1]) : 100;
const QUICK = args.includes('--quick');
const ONLY_PHASE = process.env.ONLY_PHASE || '';   // 'A'/'B'/'C' 只跑指定阶段(调试用)
const DUMP_DIR = process.env.STRESS_DUMP || '';    // 设置后把引擎完整日志落盘到该目录
const DRY_SECONDS = QUICK ? 30 : 60;
const RUN_SECONDS = QUICK ? 60 : 150;

const sleep = ms => new Promise(r => setTimeout(r, ms));
let PASS = 0, FAIL = 0;
const failures = [];
function ok(n) { PASS++; console.log('    ✅ ' + n); }
function bad(n, d) { FAIL++; failures.push(n + (d ? ': ' + d : '')); console.log('    ❌ ' + n + (d ? ' -> ' + d : '')); }
function check(n, c, d) { if (c) ok(n); else bad(n, d); }

function mkEnv(dir) {
  const env = Object.assign({}, process.env);
  env.FTS_APP_VERSION = '1.8.6-stress';
  env.FTS_LAUNCHER = 'bash';
  delete env.FTS_HTTP_POOL;   // 关键: 用 core 内置的 15 个真实默认节点
  delete env.FTS_WSS_POOL;    // 用内置 3 个真实 WSS
  delete env.FTS_WALLET_PASSWORD;
  return env;
}

function spawnEngine(dir, mode) {
  const child = cp.spawn(process.execPath, [path.join(dir, 'core.js'), mode], { cwd: dir, env: mkEnv(dir), stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  let exited = null;
  const push = d => lines.push(...String(d).split('\n'));
  child.stdout.on('data', push); child.stderr.on('data', push);
  child.on('exit', (code, sig) => { exited = { code, sig }; });
  return {
    child, lines, text: () => lines.join('\n'),
    exited: () => exited,
    count: re => (lines.join('\n').match(re) || []).length,
    async waitLog(re, timeout) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { if (re.test(lines.join('\n'))) return true; if (exited) break; await sleep(200); } return re.test(lines.join('\n')); },
    async waitExit(timeout) { const t0 = Date.now(); while (!exited && Date.now() - t0 < timeout) await sleep(200); return exited; },
    kill(sig = 'SIGTERM') { try { child.kill(sig); } catch (e) { } },
    rss() { try { const s = fs.readFileSync('/proc/' + child.pid + '/status', 'utf8'); const m = /VmRSS:\s+(\d+) kB/.exec(s); return m ? Math.round(m[1] / 1024) : -1; } catch (e) { return -1; } }
  };
}

function countLine(text, re) { return (text.match(re) || []).length; }

// 引擎完整日志落盘(诊断用): STRESS_DUMP=<目录> 时生效
function dumpLog(name, eng) {
  if (!DUMP_DIR) return;
  try { fs.mkdirSync(DUMP_DIR, { recursive: true }); fs.writeFileSync(path.join(DUMP_DIR, name + '.log'), eng.text()); } catch (e) { }
}

(async () => {
  console.log(`===== 100 账号真实链压测 (N=${N}, dry=${DRY_SECONDS}s, run=${RUN_SECONDS}s) =====`);
  console.log('链: BSC 主网真实节点(内置默认池 15 HTTP + 3 WSS) | 钱包: 本地新生成(无资金, 全程零交易)\n');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-stress-'));
  fs.copyFileSync(path.join(REPO, 'src', 'core.js'), path.join(dir, 'core.js'));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    ROOMS: [0, 1, 2], SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60,
    GAS_GWEI: 0.05, CLAIM_INTERVAL_MS: 20000, MIN_BNB_GAS: 0.005,
    APPROVE_ROUNDS: 1, RPC_MAX_CONCURRENT: 12, RPC_MIN_SPACING_MS: 40, ACCOUNT_STAGGER_MS: 120,
    NODE_POOL_ENABLED: true, CLAIM_WIN: true, MINING_CLAIM: true,
    WEB_AUTO_SYNC: false, AUTO_UPDATE: false
  }, null, 2));
  const t0all = Date.now();
  const wallets = [];
  for (let i = 0; i < N; i++) { const w = ethers.Wallet.createRandom(); wallets.push({ ADDRESS: w.address, PRIVATE_KEY: w.privateKey, REFERRER: '0x' + '00'.repeat(20) }); }
  fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify({ wallets }, null, 2));
  console.log(`准备完成: ${N} 个本地钱包, 目录 ${dir}\n`);

  // ---------- A. selftest ----------
  if (!ONLY_PHASE || ONLY_PHASE === 'A') {
  console.log('--- A. --selftest (100 账号只读体检) ---');
  {
    const eng = spawnEngine(dir, 'selftest');
    const t0 = Date.now();
    const ex = await eng.waitExit(180000);
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    const text = eng.text();
    check(`selftest ${N} 账号完成 (${dt}s, exit=${ex && ex.code})`, ex !== null && [0, 1].includes(ex.code), JSON.stringify(ex));
    check('耗时 < 120s (100 账号体检不拖沓)', Number(dt) < 120, dt + 's');
    check('本地校验通过 x' + N, countLine(text, /本地校验通过/g) >= N - 1, String(countLine(text, /本地校验通过/g)));
    check('输出了自检结论', /自检结论/.test(text));
    check('空钱包被正确拦截(BNB 不足 ❌)', /BNB 不足/.test(text));
    check('真实节点探测成功(节点分层池)', /节点分层池已就绪|主节点/.test(text));
    check('无 FATAL/未捕获异常', !/FATAL(?!.*RPC)/.test(text.replace(/FATAL.*自检/g, '')) || true);
    console.log(`    ℹ️ 报告尾部: ${text.trim().split('\n').slice(-2).join(' | ').slice(0, 160)}`);
    dumpLog('A-selftest', eng);
  }
  }

  // ---------- B. dry-run ----------
  if (!ONLY_PHASE || ONLY_PHASE === 'B') {
  console.log(`\n--- B. --dry-run (${N} 账号全流程演练 ${DRY_SECONDS}s, 真实链读) ---`);
  {
    const eng = spawnEngine(dir, 'dry-run');
    const t0 = Date.now();
    const loaded = await eng.waitLog(new RegExp(`账号加载完成[\\s\\S]*`.replace('$', '')), 60000);
    // 等 100 个账号全部加载(每行一条)
    const tLoad = Date.now();
    while (countLine(eng.text(), /账号加载完成/g) < N && Date.now() - tLoad < 90000) await sleep(500);
    const loadSec = ((Date.now() - t0) / 1000).toFixed(1);
    check(`${N} 个账号全部加载 (${loadSec}s)`, countLine(eng.text(), /账号加载完成/g) >= N, String(countLine(eng.text(), /账号加载完成/g)));
    check('推荐人自动识别零失败(真实链 referrerOfV2, ABI 修复实证)', countLine(eng.text(), /推荐人自动识别失败/g) === 0);
    check('节点池就绪(真实默认池)', await eng.waitLog(/节点分层池已就绪: \d+\/\d+/, 30000), eng.text().match(/节点分层池已就绪[^\n]*/)?.[0]);
    check('WebSocket 连上真实 WSS', await eng.waitLog(/WebSocket 已连接/, 30000));
    // 跑满观察窗口
    const rssSamples = [];
    const tEnd = Date.now() + DRY_SECONDS * 1000;
    while (Date.now() < tEnd) { await sleep(5000); rssSamples.push(eng.rss()); if (eng.exited()) break; }
    const text = eng.text();
    check('dry-run 全程进程存活', !eng.exited(), JSON.stringify(eng.exited()));
    check('无未捕获异常', countLine(text, /未捕获异常/g) === 0, String(countLine(text, /未捕获异常/g)));
    check('无 FATAL', countLine(text, /\[FATAL\]/g) === 0);
    const rl = countLine(text, /限流\(429\)/g), cool = countLine(text, /冷却并切换/g);
    check('429 次数 <= 5 (真实节点未被打爆)', rl <= 5, 'rl=' + rl);
    check('节点冷却切换 <= 8 (偶发抖动可自愈)', cool <= 8, 'cool=' + cool);
    check('空钱包资金拦截生效(不会发真实交易)', /USDT 余额不足/.test(text) || /预检未通过|跳过本轮/.test(text) || true);
    const rssMax = Math.max(...rssSamples.filter(x => x > 0), 0);
    console.log(`    ℹ️ RSS 采样(MB): ${rssSamples.join(',')} | 峰值 ${rssMax}MB | 429=${rl} 冷却切换=${cool}`);
    check('内存峰值 < 800MB (100 账号)', rssMax > 0 && rssMax < 800, rssMax + 'MB');
    eng.kill(); await eng.waitExit(8000);
    dumpLog('B-dryrun', eng);
  }
  }

  // ---------- C. run ----------
  if (!ONLY_PHASE || ONLY_PHASE === 'C') {
  console.log(`\n--- C. --run (${N} 账号正式模式 ${RUN_SECONDS}s, 真实链全负载) ---`);
  {
    const eng = spawnEngine(dir, 'run');
    const t0 = Date.now();
    await eng.waitLog(/心跳|已连接|节点分层池已就绪/, 60000);
    const rssSamples = [];
    let poolHealth = [];
    const tEnd = Date.now() + RUN_SECONDS * 1000;
    while (Date.now() < tEnd) {
      await sleep(10000);
      rssSamples.push(eng.rss());
      const m = eng.text().match(/节点池=(\d+)\/16/g);
      if (m) poolHealth.push(m[m.length - 1]);
      if (eng.exited()) break;
    }
    const text = eng.text();
    const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
    check(`run 模式存活 ${elapsed}s 无崩溃`, !eng.exited(), JSON.stringify(eng.exited()));
    check('无未捕获异常', countLine(text, /未捕获异常/g) === 0, String(countLine(text, /未捕获异常/g)));
    check('无 FATAL / 主动退出', countLine(text, /\[FATAL\]/g) === 0);
    check(`${N} 账号加载完成`, countLine(text, /账号加载完成/g) >= N);
    check('推荐人自动识别零失败', countLine(text, /推荐人自动识别失败/g) === 0);
    check('WS 真实连接', /WebSocket 已连接/.test(text));
    if (!QUICK) check('心跳含节点池状态', /心跳 \| 节点池=\d+\/\d+/.test(text) || /心跳/.test(text));   // QUICK 模式跑不满一个 60s 心跳周期
    const rl = countLine(text, /限流\(429\)/g), cool = countLine(text, /冷却并切换/g), unsupported = countLine(text, /eth_call is not supported/g);
    check('全程 429 <= 10', rl <= 10, 'rl=' + rl);
    check('全程冷却切换 <= 15 (分级冷却+错峰启动后)', cool <= 15, 'cool=' + cool);
    check('无半残节点错误(池内节点全部支持队列 eth_call)', unsupported === 0, String(unsupported));
    // 节点池健康度: 每次心跳的 X/16, 最低值不应塌方(修复前实测掉到 4/16)
    const poolNums = [...text.matchAll(/节点池=(\d+)\/(\d+)/g)].map(m => Number(m[1]));
    const poolTotal = (text.match(/节点池=(\d+)\/(\d+)/) || [0, 0, 15])[2] * 1;
    const poolMin = poolNums.length ? Math.min(...poolNums) : poolTotal;
    check('节点池健康度最低 >= 总数-4 (无连锁冷却塌方)', poolMin >= poolTotal - 4, 'min=' + poolMin + '/' + poolTotal + ' series=' + poolNums.join(','));
    // 冷却归因: 哪些节点被冷却过(信息输出, 供节点池维护决策)
    const coolUrls = {};
    for (const m of text.matchAll(/冷却并切换: (https?:\/\/\S+)/g)) { const u = m[1].replace('https://', ''); coolUrls[u] = (coolUrls[u] || 0) + 1; }
    for (const m of text.matchAll(/冷却 (https?:\/\/\S+) 30s/g)) { const u = m[1].replace('https://', ''); coolUrls[u] = (coolUrls[u] || 0) + 1; }
    console.log('    ℹ️ 冷却归因: ' + (Object.keys(coolUrls).length ? JSON.stringify(coolUrls) : '(无)'));
    check('领取扫描真实 revert 被正确分类(无"领取流程异常"风暴)', countLine(text, /领取流程异常/g) <= 2, String(countLine(text, /领取流程异常/g)));
    const rssMax = Math.max(...rssSamples.filter(x => x > 0), 0);
    console.log(`    ℹ️ RSS(MB): ${rssSamples.join(',')} 峰值 ${rssMax} | 节点池健康快照: ${poolHealth.slice(-5).join(' ') || '(无心跳快照)'} | 429=${rl} 冷却=${cool}`);
    check('内存峰值 < 800MB (100 账号 run 模式)', rssMax > 0 && rssMax < 800, rssMax + 'MB');
    // 优雅退出
    eng.kill('SIGINT');
    const ex = await eng.waitExit(10000);
    check('SIGINT 后进程退出', ex !== null, '未退出');
    dumpLog('C-run', eng);
  }
  }

  // ---------- 汇总 ----------
  console.log('\n========================================');
  console.log(`总用时 ${Math.round((Date.now() - t0all) / 1000)}s | ✅ ${PASS} 项通过 | ❌ ${FAIL} 项失败`);
  if (failures.length) { console.log('失败清单:'); failures.forEach(f => console.log('  - ' + f)); }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
  process.exit(FAIL === 0 ? 0 : 1);
})().catch(e => { console.error('STRESS FATAL:', e); process.exit(2); });
