#!/usr/bin/env node
/**
 * 并发/吞吐参数配置自检回归测试
 *
 * 背景: 实测(P95 延迟)显示并发 8 最稳、16 是延迟恶化拐点、>16 只会吃 429；
 * 间隔 <20ms、错峰 <50ms 会让闸门形同虚设。validateCfg 必须把这些保护落实。
 *
 * 做法: 从 core.js 抽出 validateCfg，注入可控的 CFG，覆盖各种边界值，
 * 断言纠正结果符合预期。
 *
 * 用法: node test/rate-limits.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.dirname(__dirname);
const SRC = process.env.CORE_PATH || path.join(ROOT, 'src', 'core.js');
const text = fs.readFileSync(SRC, 'utf8');
const start = text.indexOf('function validateCfg() {');
if (start < 0) { console.error('找不到 validateCfg'); process.exit(2); }
let depth = 0, end = -1;
for (let j = text.indexOf('{', start); j < text.length; j++) {
  if (text[j] === '{') depth++;
  else if (text[j] === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
}
const fnSrc = text.slice(start, end);

function run(cfg) {
  const C = Object.assign({
    SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60, ROOMS: [0, 1, 2], HTTP_POOL: ['x'],
    CLAIM_LOOKBACK: 20, GAS_MIN_GWEI: 0.01, GAS_MAX_GWEI: 10, GAS_FIXED_GWEI: 0.05,
    CLAIM_INTERVAL_MS: 20000, TX_TYPE: 'auto', APPROVE_ROUNDS: 1, APPROVE_USD: null,
    GAP_STUCK_MS: 45000, MINER_USD: 100, MINER_ROOM: 0, MINER_CHECK_MS: 10000,
    MINER_MODE: 'old', MINING_CLAIM_MS: 45000, UPDATE_CHECK_MS: 1200000,
    UPDATE_IDLE_MARGIN: 15, UPDATE_MAX_DEFER_MS: 600000,
    // v1.12.0 运维调度基线(与实际 CFG 默认值一致，避免 validateCfg 报缺失)
    PROXY_POOL: [], PROXY_CAPACITY_C: 6, PROXY_WINDOW_MS: 600000, PROXY_COOLDOWN_MS: 300000, PROXY_BAN_COOLDOWN_MS: 3600000,
    PROXY_ATTRIBUTION_WINDOW_MS: 900000, CAPACITY_POLICY: 'warn', SWEEP_GAS_RESERVE_PCT: 130, SWEEP_TIME: '23:55',
    // v1.14.0 基线(与实际 CFG 默认值一致，避免 validateCfg 对缺失键报问题)
    WALLET_DAILY_LIMIT_MARK: true, WALLET_DAILY_LIMIT_TTL_MS: 0, WALLET_RESERVE_COUNT: 1000, WALLET_RESERVE_REFILL: true,
    WALLET_AUTO_DELETE: true, WALLET_CLEANUP_MS: 600000, WALLET_CLEANUP_INITIAL_DELAY_MS: 60000,
    SWEEP_IDLE_RETRY: true, SWEEP_RETRY_MS: 60000, TRANSFER_BUSY_TIMEOUT_MS: 120000,
    IP_ROTATE_ENABLED: true, IP_ROTATE_MODE: 'auto', IP_ROTATE_CHECK_URL: 'https://api.ipify.org?format=json',
    IP_ROTATE_TIMEOUT_MS: 8000, IP_ROTATE_DELAY_MS: 1500, IP_ROTATE_MIN_INTERVAL_MS: 30000, IP_ROTATE_MAX_ATTEMPTS: 2, IP_ROTATE_VERIFY: true,
    VPN_ROTATE_COMMAND: '', VPN_ROTATE_TIMEOUT_MS: 30000,
    MINER_TRACK: true, MINER_SCAN_MS: 900000, MINER_SCAN_CONCURRENCY: 4, MINER_RELEASE_DAYS: 100, MINER_WITHDRAW_SLIPPAGE_BPS: 200,
    V9_POSITION_VAULT_ADDR: '0x5eA94E38D6ea83AC95871990052Edb91126c50bc', V9_GAME_LOCK_V7_ADDR: '0x2bb05FAD64c64d827051Cdf863E5f3cFeB8aA4d3',
    V9_LEGACY_GAME_LOCK_V7_ADDR: '0x8f25C66c047E76b3567B917dA0Dad5B6a512073B', FSTAR_POSITION_VAULT_ADDR: '0x747988547359E82e1D4F4c1800625f52F1bFa999',
    FSTAR_MINING_VAULT_ADDR: '0x1690449c616d6cB66dbcA558553551d020572A4b', V9_PAIR_ADDR: '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3',
    FSTAR_PAIR_ADDR: '0x15aec9d0803be8205585B072E2cE5026730753D8'
  }, cfg);
  const stubs = { CFG: C, cfgProblems: [] };
  const factory = new Function(...Object.keys(stubs), fnSrc + '\nreturn validateCfg();');
  const problems = factory(...Object.values(stubs));
  return { CFG: C, problems };
}

const cases = [
  { name: '并发=8 边界(注入桩值)', cfg: { RPC_MAX_CONCURRENT: 8, RPC_MIN_SPACING_MS: 60, ACCOUNT_STAGGER_MS: 120 },
    check: r => r.CFG.RPC_MAX_CONCURRENT === 8 && r.problems.length === 0 },
  { name: '并发>16 钳到16', cfg: { RPC_MAX_CONCURRENT: 200, RPC_MIN_SPACING_MS: 60, ACCOUNT_STAGGER_MS: 120 },
    check: r => r.CFG.RPC_MAX_CONCURRENT === 16 },
  { name: '并发13~16 软提醒不改', cfg: { RPC_MAX_CONCURRENT: 14, RPC_MIN_SPACING_MS: 60, ACCOUNT_STAGGER_MS: 120 },
    check: r => r.CFG.RPC_MAX_CONCURRENT === 14 && r.problems.some(s => s.includes('偏高')) },
  { name: '并发<1 钳到1', cfg: { RPC_MAX_CONCURRENT: 0, RPC_MIN_SPACING_MS: 60, ACCOUNT_STAGGER_MS: 120 },
    check: r => r.CFG.RPC_MAX_CONCURRENT === 1 },
  { name: '间隔<20 钳到20', cfg: { RPC_MAX_CONCURRENT: 8, RPC_MIN_SPACING_MS: 0, ACCOUNT_STAGGER_MS: 120 },
    check: r => r.CFG.RPC_MIN_SPACING_MS === 20 },
  { name: '错峰<50 钳到50', cfg: { RPC_MAX_CONCURRENT: 8, RPC_MIN_SPACING_MS: 60, ACCOUNT_STAGGER_MS: 0 },
    check: r => r.CFG.ACCOUNT_STAGGER_MS === 50 },
  { name: '非数字并发回退8', cfg: { RPC_MAX_CONCURRENT: NaN, RPC_MIN_SPACING_MS: 60, ACCOUNT_STAGGER_MS: 120 },
    check: r => r.CFG.RPC_MAX_CONCURRENT === 8 }
];

(async () => {
  const failed = [];
  for (const c of cases) {
    let r;
    try { r = run(c.cfg); } catch (e) { failed.push(`${c.name}: 抛异常 ${e.message}`); continue; }
    const pass = c.check(r);
    console.log(`${pass ? '✅' : '❌'} ${c.name}`);
    if (!pass) failed.push(`${c.name} -> 实际 并发=${r.CFG.RPC_MAX_CONCURRENT} 间隔=${r.CFG.RPC_MIN_SPACING_MS} 错峰=${r.CFG.ACCOUNT_STAGGER_MS} problems=${JSON.stringify(r.problems)}`);
  }
  console.log('');
  if (failed.length === 0) { console.log('✅ 全部通过: 并发/吞吐参数保护生效'); process.exit(0); }
  console.log('❌ 失败:'); failed.forEach(f => console.log('   -', f));
  process.exit(1);
})();
