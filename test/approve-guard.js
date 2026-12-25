#!/usr/bin/env node
/**
 * APPROVE 配置边界 + 授权策略回归测试 (v1.11.0)
 *
 * 背景: ensureFunds 里算授权额度那几行原本没有保护，三个配置边界会让它**永久抛异常**：
 *   - APPROVE_ROUNDS 非整数(1.5)  -> BigInt(1.5) 抛 RangeError
 *   - APPROVE_USD 过大(>=1e21)     -> String() 变成 "1e+21"，parseUnits 不认
 *   - APPROVE_USD 为负            -> parseUnits 能过，但 approve(uint256) 编码时炸
 *
 * v1.7.1: 填 0 不再等于"授权全部余额"、按场数/按 U 数分别有硬上限、余额不足一轮票价时不发无意义 approve。
 * v1.11.0: 默认 APPROVE_MODE=infinite —— 有无限给无限(MaxUint256)；被代币/合约拒绝时自动回落官网额度；
 *          代币要求先清零(allowance>0 且硬拒绝)时先 approve(0) 再重试；webpage 模式 V9=1 场 / FStar=10 场。
 *
 * 做法: 把 validateCfg / computeApproveTarget / computeApprovePlan / approveEntryAllowance / ensureFunds
 *       从 src/core.js 里整段抽出来，注入桩函数跑一遍。
 *
 * 用法: node test/approve-guard.js
 */

const fs = require('fs');
const path = require('path');
let ethers;
try {
  ethers = require('ethers');
} catch (e) {
  console.error('本测试需要 ethers: 在仓库根目录执行 npm install ethers@6.15.0');
  process.exit(2);
}

const ROOT = path.dirname(__dirname);
const SRC = process.env.CORE_PATH || path.join(ROOT, 'src', 'core.js');
const text = fs.readFileSync(SRC, 'utf8');

function extract(name) {
  const start = text.indexOf(name);
  if (start < 0) throw new Error(`找不到 ${name}`);
  let depth = 0, end = -1;
  for (let j = text.indexOf('{', start); j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
  }
  return text.slice(start, end);
}
function ex(a, b) {
  const i = text.indexOf(a), j = text.indexOf(b, i);
  if (i < 0 || j < 0) throw new Error(`抽取标记缺失: ${a} / ${b}`);
  return text.slice(i, j);
}

const validateSrc = extract('function validateCfg() {');
const ensureSrc = extract('async function ensureFunds(inst, ticketPrice, room) {');
const approveSrc = ex('function computeApproveTarget(', 'async function ensureFunds(');
const computeApproveTarget = new Function(approveSrc + '\nreturn computeApproveTarget;')();
const MAX_UINT256 = (1n << 256n) - 1n;

const CFG = {};
const cfgProblems = [];   // validateCfg 末尾会 concat 这个全局数组
const makeValidate = () => new Function('CFG', 'cfgProblems', validateSrc + '\nreturn validateCfg;')(CFG, cfgProblems);

let problems = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    problems++;
    console.log(`  ❌ ${name}${detail ? ' -> ' + detail : ''}`);
  }
}

// ============ 1. validateCfg 修配置 ============
function baseCfg() {
  return {
    SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60, ROOMS: [0], HTTP_POOL: ['x'],
    CLAIM_LOOKBACK: 20, CLAIM_INTERVAL_MS: 30000,
    GAS_MIN_GWEI: 0.01, GAS_MAX_GWEI: 10, GAS_MULT: 1.25, GAS_FIXED_GWEI: 0.05,
    APPROVE_MODE: 'infinite', APPROVE_ROUNDS: 1, APPROVE_USD: null,
    APPROVE_MAX_ROUNDS: 3, APPROVE_MAX_USD: 100,
    UPDATE_RETRY_MS: 60000, TRADE_SELL_COOLDOWN_MS: 300000, TRADE_SELL_MAX_ORDERS: 1,
    MIN_BNB_GAS: 0.005, ACCOUNT_STAGGER_MS: 100, RPC_TIMEOUT_MS: 12000
  };
}

console.log('--- validateCfg ---');

Object.assign(CFG, baseCfg(), { APPROVE_ROUNDS: 1.5 });
makeValidate()();
check('APPROVE_ROUNDS=1.5 -> 1', CFG.APPROVE_ROUNDS === 1, `实际 ${CFG.APPROVE_ROUNDS}`);

Object.assign(CFG, baseCfg(), { APPROVE_USD: -5 });
makeValidate()();
check('APPROVE_USD=-5 -> null(自动)', CFG.APPROVE_USD === null, `实际 ${CFG.APPROVE_USD}`);

Object.assign(CFG, baseCfg(), { APPROVE_USD: 1e30 });
makeValidate()();
check('APPROVE_USD=1e30 -> null(自动)', CFG.APPROVE_USD === null, `实际 ${CFG.APPROVE_USD}`);

Object.assign(CFG, baseCfg(), { APPROVE_USD: 100 });
makeValidate()();
check('APPROVE_USD=100 保持不变', CFG.APPROVE_USD === 100, `实际 ${CFG.APPROVE_USD}`);

// String(1e-7) 是 "1e-7"，用"字符串里有 e"判断会误伤；这里必须保持不变
Object.assign(CFG, baseCfg(), { APPROVE_USD: 0.0000001 });
makeValidate()();
check('APPROVE_USD=1e-7 不被误判(保持原值)', CFG.APPROVE_USD === 0.0000001, `实际 ${CFG.APPROVE_USD}`);

Object.assign(CFG, baseCfg(), { APPROVE_MAX_ROUNDS: 999 });
makeValidate()();
check('APPROVE_MAX_ROUNDS 收敛到 20 以内', CFG.APPROVE_MAX_ROUNDS === 20, `实际 ${CFG.APPROVE_MAX_ROUNDS}`);

// v1.11.0 新字段
Object.assign(CFG, baseCfg(), { APPROVE_MODE: 'BOGUS' });
makeValidate()();
check('APPROVE_MODE 非法 -> infinite', CFG.APPROVE_MODE === 'infinite', `实际 ${CFG.APPROVE_MODE}`);

Object.assign(CFG, baseCfg(), { APPROVE_MODE: 'infinite', FSTAR_APPROVE_WEB_ROUNDS: 0 });
makeValidate()();
check('FSTAR_APPROVE_WEB_ROUNDS=0 -> 10', CFG.FSTAR_APPROVE_WEB_ROUNDS === 10, `实际 ${CFG.FSTAR_APPROVE_WEB_ROUNDS}`);

Object.assign(CFG, baseCfg(), { APPROVE_MODE: 'infinite', DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 0 });
makeValidate()();
check('每日场次 ENABLED=true + 0 场合法(不改成不限)', CFG.DAILY_ENTRY_LIMIT_ENABLED === true && CFG.DAILY_ENTRY_LIMIT === 0,
  `实际 ${CFG.DAILY_ENTRY_LIMIT_ENABLED}/${CFG.DAILY_ENTRY_LIMIT}`);

Object.assign(CFG, baseCfg(), { APPROVE_MODE: 'infinite', FSTAR_DAILY_ENTRY_LIMIT_ENABLED: true, FSTAR_DAILY_ENTRY_LIMIT: 0 });
makeValidate()();
check('FStar 每日场次 ENABLED=true + 0 场合法', CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED === true && CFG.FSTAR_DAILY_ENTRY_LIMIT === 0,
  `实际 ${CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED}/${CFG.FSTAR_DAILY_ENTRY_LIMIT}`);

// ============ 2. ensureFunds 不抛异常 (旧版有限额度 rounds/usd 仍兼容) ============
console.log('\n--- ensureFunds (legacy rounds/usd + v1.11.0 infinite/webpage) ---');

const TICKET = ethers.parseUnits('10', 18);   // 一轮 10U
const BAL = ethers.parseUnits('100', 18);

function makeEnsure(cfg, balOverride, opts = {}) {
  Object.assign(CFG, baseCfg(), { QUEUE_ADDR: '0xQueue', MIN_BNB_GAS: 0.005 }, cfg);
  const calls = [];
  const inst = {
    address: '0xTest',
    usdt: {
      balanceOf: async () => (balOverride === undefined ? BAL : balOverride),
      allowance: async () => 0n
    },
    provider: { getBalance: async () => ethers.parseEther('1') },
    bnbCache: null
  };
  const stubs = {
    CFG,
    ethers,
    mgr: { rpc: async (fn) => fn({ getBalance: async () => ethers.parseEther('1') }) },
    usdtOf: () => inst.usdt,
    readConsensus: async (fn) => fn({ getBalance: async () => ethers.parseEther('1') }),   // v1.12.0: 关键读走双节点交叉核验，桩直接单次执行
    info: () => { }, err: () => { }, errOnce: () => { }, warnOnce: () => { },
    formatError: (e) => e.message || String(e),
    roomLabel: () => '房间0',
    sendTxResult: async (_inst, opt) => {
      const amt = opt.args[1];
      calls.push(amt);
      if (opts.rejectInfinite && amt === MAX_UINT256) return { ok: false, failure: 'reverted' };
      if (opts.rejectInfinite && amt === 0n) return { ok: true, failure: null };
      if (opts.failAll) return { ok: false, failure: 'reverted' };
      return { ok: true, failure: null };
    },
    tryFlexTopUp: async () => { }   // ensureFunds 现在会先尝试灵活资金决策(默认关闭=no-op)，测试里桩掉
  };
  const fn = new Function(...Object.keys(stubs),
    approveSrc + '\n' + ensureSrc + '\nreturn { ensureFunds, computeApprovePlan, approveEntryAllowance, computeApproveTarget };'
  )(...Object.values(stubs));
  return { fn, inst, calls, getApproved: () => (calls.length ? calls[calls.length - 1] : null) };
}

(async () => {
  const cases = [
    // [name, cfg, expected approved amount, balOverride?]
    ['rounds: APPROVE_ROUNDS=1.5', { APPROVE_MODE: 'rounds', APPROVE_ROUNDS: 1.5, APPROVE_USD: null }, TICKET],
    ['usd: APPROVE_USD=1e30(解析失败回落1场)', { APPROVE_MODE: 'usd', APPROVE_ROUNDS: 1, APPROVE_USD: 1e30 }, TICKET],
    ['usd: APPROVE_USD=-5(非正数回落1场)', { APPROVE_MODE: 'usd', APPROVE_ROUNDS: 1, APPROVE_USD: -5 }, TICKET],
    ['usd: APPROVE_USD=100', { APPROVE_MODE: 'usd', APPROVE_ROUNDS: 1, APPROVE_USD: 100 }, ethers.parseUnits('100', 18)],
    ['usd: APPROVE_USD=1e-7(解析失败回落1场)', { APPROVE_MODE: 'usd', APPROVE_ROUNDS: 1, APPROVE_USD: 0.0000001 }, TICKET],
    ['usd: APPROVE_USD=0 不再=全部余额', { APPROVE_MODE: 'usd', APPROVE_ROUNDS: 1, APPROVE_USD: 0 }, TICKET],
    ['rounds: APPROVE_ROUNDS=100 收敛到 3 场', { APPROVE_MODE: 'rounds', APPROVE_ROUNDS: 100, APPROVE_USD: null }, TICKET * 3n],
    ['usd: APPROVE_USD=1000 压到 100U', { APPROVE_MODE: 'usd', APPROVE_ROUNDS: 1, APPROVE_USD: 1000 }, ethers.parseUnits('100', 18)],
    // v1.11.0
    ['默认 infinite: 有无限给无限 MaxUint256', { APPROVE_MODE: 'infinite' }, MAX_UINT256],
    ['webpage: V9 恰好 1 场票价', { APPROVE_MODE: 'webpage' }, TICKET]
  ];

  for (const [name, cfg, expect] of cases) {
    const h = makeEnsure(cfg);
    let threw = null, ret = null;
    try { ret = await h.fn.ensureFunds(h.inst, TICKET, 0); } catch (e) { threw = e; }
    const got = h.getApproved();
    check(`${name}: 不抛异常`, threw === null, threw && threw.message);
    check(`${name}: 授权额 = ${expect === MAX_UINT256 ? 'MaxUint256(无限)' : ethers.formatUnits(expect, 18) + 'U'}`,
      got !== null && got === expect, got === null ? '没发起授权' : (got === MAX_UINT256 ? 'MaxUint256' : ethers.formatUnits(got, 18) + 'U'));
  }

  // 余额不足一轮票价: 不发注定无意义的 approve
  {
    const h = makeEnsure({ APPROVE_MODE: 'infinite' }, ethers.parseUnits('1', 18));
    let ret = null;
    try { ret = await h.fn.ensureFunds(h.inst, TICKET, 0); } catch (e) { ret = 'THREW ' + e.message; }
    check('余额 1U < 票价 10U: 不发起授权', h.calls.length === 0 && ret === false, String(ret));
  }

  // v1.11.0: 无限授权被拒绝 -> 自动回落官网页面金额
  {
    const h = makeEnsure({ APPROVE_MODE: 'infinite' }, undefined, { rejectInfinite: true });
    let ret = null, threw = null;
    try { ret = await h.fn.ensureFunds(h.inst, TICKET, 0); } catch (e) { threw = e; }
    check('无限授权被拒: 不抛异常且最终成功', threw === null && ret === true, threw && threw.message);
    check('无限授权被拒: 先试 MaxUint256，再回落 1 场票价', h.calls.length === 2 && h.calls[0] === MAX_UINT256 && h.calls[1] === TICKET,
      h.calls.map(x => x === MAX_UINT256 ? 'MAX' : ethers.formatUnits(x, 18)).join(' -> '));
  }
  // 全部被拒 -> false，不无限重试
  {
    const h = makeEnsure({ APPROVE_MODE: 'infinite' }, undefined, { failAll: true });
    let ret = null;
    try { ret = await h.fn.ensureFunds(h.inst, TICKET, 0); } catch (e) { ret = 'THREW ' + e.message; }
    check('无限/官网都被拒: 返回 false 且只尝试 2 次', ret === false && h.calls.length === 2, `${ret} calls=${h.calls.length}`);
  }

  // ============ 3. computeApprovePlan 纯函数直接测 ============
  console.log('\n--- computeApprovePlan ---');
  const h0 = makeEnsure({ APPROVE_MODE: 'infinite' });
  const plan = (cfg, isFstar, bal) => h0.fn.computeApprovePlan({
    mode: cfg.APPROVE_MODE || 'infinite', ticketPrice: TICKET, bal: bal || BAL,
    cfg: Object.assign(baseCfg(), cfg), isFstar: !!isFstar, parseUnits: ethers.parseUnits
  });
  check('infinite -> MaxUint256', plan({ APPROVE_MODE: 'infinite' }).target === MAX_UINT256);
  check('webpage V9 -> 1 场票价', plan({ APPROVE_MODE: 'webpage' }).target === TICKET);
  check('webpage FStar -> 10 场票价(官网默认档位)', plan({ APPROVE_MODE: 'webpage', FSTAR_APPROVE_WEB_ROUNDS: 10 }, true).target === TICKET * 10n);
  check('webpage FStar 可配 40 场', plan({ APPROVE_MODE: 'webpage', FSTAR_APPROVE_WEB_ROUNDS: 40 }, true).target === TICKET * 40n);
  check('rounds/0 -> 1 场且给出废弃提示', plan({ APPROVE_MODE: 'usd', APPROVE_USD: 0 }).target === TICKET && /废弃/.test(plan({ APPROVE_MODE: 'usd', APPROVE_USD: 0 }).note));
  check('rounds 场数上限 3', plan({ APPROVE_MODE: 'rounds', APPROVE_ROUNDS: 50, APPROVE_USD: null }).target === TICKET * 3n);
  check('usd U 数上限 100', plan({ APPROVE_MODE: 'usd', APPROVE_USD: 500 }).target === ethers.parseUnits('100', 18));
  check('usd 余额不足返回 null', plan({ APPROVE_MODE: 'usd', APPROVE_USD: 10 }, false, ethers.parseUnits('1', 18)) === null);

  // computeApproveTarget 纯函数直接测(旧接口保留)
  console.log('\n--- computeApproveTarget ---');
  const c = (cfg, bal) => computeApproveTarget(TICKET, bal || BAL, Object.assign(baseCfg(), cfg), ethers.parseUnits);
  check('0 -> 1 场且给出废弃提示', c({ APPROVE_USD: 0 }).target === TICKET && /废弃/.test(c({ APPROVE_USD: 0 }).note));
  check('场数上限 3', c({ APPROVE_ROUNDS: 50 }).target === TICKET * 3n);
  check('U 数上限 100', c({ APPROVE_USD: 500 }).target === ethers.parseUnits('100', 18));
  check('余额不足返回 null', c({}, ethers.parseUnits('1', 18)) === null);

  console.log('');
  if (problems === 0) {
    console.log('✅ 全部通过');
    process.exit(0);
  }
  console.log(`❌ ${problems} 项失败`);
  process.exit(1);
})();
