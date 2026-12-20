#!/usr/bin/env node
/**
 * 每日场次限制回归测试 (v1.11.0 新语义)
 *
 * 规则: "不限" = 关闭限制开关(*_ENABLED=false)；开启限制后数值 0 就是 0 场(不允许入场)。
 * 每账号(wallets.json): DAILY_ENTRY_LIMIT_ENABLED = undefined 跟随全局 / false 本账号不限 / true 用 DAILY_ENTRY_LIMIT(0 合法)
 * 兼容旧 wallets.json: 没写 ENABLED 且 DAILY_ENTRY_LIMIT>0 -> 视为该账号独立上限。
 *
 * 验证:
 *   1) 默认(限制关) -> 永远放行
 *   2) 全局开启 N 场: 达上限后拒绝；全局开启 0 场: 立刻拒绝(不是不限)
 *   3) 关闭限制即使残留数值也不拦
 *   4) 账号单独开启(更严)覆盖全局；账号开 0 场立刻拒绝
 *   5) 账号关限制(false)/未设 -> 仍受全局限制约束；旧格式 DAILY_ENTRY_LIMIT>0 视为账号独立上限
 *   6) 计数按日期切天，隔天自动清零；计数持久化
 *   7) dry-run 不计入
 *   8) FStar 独立开关/独立计数: 开 0 场立刻拒绝；关=不限；与 V9 计数互不影响
 *
 * 用法: node test/daily-limit.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.dirname(__dirname);
const text = fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8');

function extract(name) {
  const start = text.indexOf(name);
  if (start < 0) throw new Error('找不到 ' + name);
  let depth = 0, end = -1;
  for (let j = text.indexOf('{', start); j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
  }
  return text.slice(start, end);
}
const src = [
  "const ENTRY_COUNTER_FILE = path.join(ROOT, 'entry-counter.json');",
  extract('function todayKey()'),
  extract('function readEntryCounter()'),
  extract('function writeEntryCounter(c)'),
  extract('function checkEntryLimit(inst)'),
  extract('function recordEntry(inst)'),
  "const FSTAR_COUNTER_FILE = path.join(ROOT, 'fstar-entry-counter.json');",
  extract('function readFStarEntryCounter()'),
  extract('function writeFStarEntryCounter(c)'),
  extract('function checkFStarEntryLimit(inst)'),
  extract('function recordFStarEntry(inst)')
].join('\n');

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? ' -> ' + detail : '')); }
};

// 用临时目录模拟计数文件
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-limit-'));
const counterFile = path.join(tmp, 'entry-counter.json');
const fstarCounterFile = path.join(tmp, 'fstar-entry-counter.json');
let fakeDate = '2026-11-28T10:00:00';

function build(cfg, dry) {
  const stubs = {
    CFG: cfg, DRY_RUN: !!dry, ROOT: tmp, fs, path,
    warnOnce: () => { }, formatError: e => String(e),
    Date: class extends Date {
      constructor(...a) { super(...(a.length ? a : [fakeDate])); }
      static now() { return new Date(fakeDate).getTime(); }
    }
  };
  const body = src + '\nreturn { checkEntryLimit, recordEntry, readEntryCounter, todayKey, checkFStarEntryLimit, recordFStarEntry, readFStarEntryCounter };';
  return new Function(...Object.keys(stubs), body)(...Object.values(stubs));
}
function reset() { try { fs.unlinkSync(counterFile); } catch (e) { } try { fs.unlinkSync(fstarCounterFile); } catch (e) { } }

(async () => {
  // 1) 默认关闭(限制开关未开)
  reset();
  let api = build({ DAILY_ENTRY_LIMIT: 0 });
  check('默认关闭(ENABLED 未设) -> 放行', api.checkEntryLimit({ address: '0xA', conf: {} }).allowed);
  api = build({ DAILY_ENTRY_LIMIT: 5 });   // 未开 ENABLED: 直接传 CFG 时视为关闭
  check('限制开关关闭(即使残留数值 5) -> 放行', api.checkEntryLimit({ address: '0xA', conf: {} }).allowed);

  // 2) 全局开启 N 场
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 2 });
  const A = { address: '0xA', conf: {} };
  check('全局开2场: 第1次放行', api.checkEntryLimit(A).allowed);
  api.recordEntry(A); api.recordEntry(A);
  const ra = api.checkEntryLimit(A);
  check('全局开2场: 已满后拒绝', !ra.allowed && /全局每日 2 场已用完/.test(ra.reason), JSON.stringify(ra));
  check('计数落盘 total=2', api.readEntryCounter().total === 2);

  // 2b) 全局开启 0 场 = 0 场(不是不限)
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 0 });
  const r0 = api.checkEntryLimit(A);
  check('全局开 0 场: 立刻拒绝(不是不限)', !r0.allowed && /0 场/.test(r0.reason) && /关闭每日场次限制/.test(r0.reason), JSON.stringify(r0));

  // 3) 账号单独限制(更严)
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 10 });
  const B = { address: '0xB', conf: { DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 1 } };
  api.recordEntry(B);
  const rb = api.checkEntryLimit(B);
  check('账号限制1场覆盖全局10场', !rb.allowed && /本账号/.test(rb.reason), JSON.stringify(rb));

  // 3b) 账号开启 0 场 = 不允许入场
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: false, DAILY_ENTRY_LIMIT: 0 });
  const B0 = { address: '0xB0', conf: { DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 0 } };
  const rb0 = api.checkEntryLimit(B0);
  check('账号开 0 场: 立刻拒绝(不是不限)', !rb0.allowed && /0 场/.test(rb0.reason), JSON.stringify(rb0));

  // 4) 账号关限制/未设 -> 仍受全局限制；旧格式 DAILY_ENTRY_LIMIT>0 视为账号独立上限
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 1 });
  const C = { address: '0xC', conf: { DAILY_ENTRY_LIMIT_ENABLED: false } };
  check('账号关限制但全局未满 -> 放行', api.checkEntryLimit(C).allowed);
  api.recordEntry(C);
  check('全局满后账号关限制也被拦', !api.checkEntryLimit(C).allowed && /全局/.test(api.checkEntryLimit(C).reason));
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 10 });
  const L = { address: '0xL', conf: { DAILY_ENTRY_LIMIT: 1 } };   // 旧格式(无 ENABLED)
  api.recordEntry(L);
  check('旧格式账号 DAILY_ENTRY_LIMIT=1 视为账号独立上限', !api.checkEntryLimit(L).allowed && /本账号/.test(api.checkEntryLimit(L).reason), JSON.stringify(api.checkEntryLimit(L)));
  const L0 = { address: '0xL0', conf: { DAILY_ENTRY_LIMIT: 0 } };  // 旧格式 0 = 不额外限制
  check('旧格式账号 DAILY_ENTRY_LIMIT=0 -> 不额外限制', api.checkEntryLimit(L0).allowed);

  // 5) 隔天清零
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 1 });
  api.recordEntry(A);
  check('当天已满', !api.checkEntryLimit(A).allowed);
  fakeDate = '2026-11-29T09:00:00';
  check('隔天自动清零可再跑', api.checkEntryLimit(A).allowed);

  // 6) 持久化: 新实例读同一文件
  reset();
  const api1 = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 5 });
  api1.recordEntry(A);
  const api2 = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 5 });
  check('新实例读到已有计数', api2.readEntryCounter().total === 1);

  // 7) dry-run 不计入
  reset();
  const apiDry = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 1 }, true);
  apiDry.recordEntry(A);
  check('dry-run 不写计数', apiDry.readEntryCounter().total === 0);

  // 8) FStar 独立限制/计数
  reset();
  api = build({ DAILY_ENTRY_LIMIT_ENABLED: true, DAILY_ENTRY_LIMIT: 1, FSTAR_DAILY_ENTRY_LIMIT_ENABLED: true, FSTAR_DAILY_ENTRY_LIMIT: 1 });
  api.recordEntry(A);
  check('FStar 计数与 V9 独立(V9 已满不影响 FStar)', api.checkFStarEntryLimit(A).allowed && !api.checkEntryLimit(A).allowed);
  api.recordFStarEntry(A);
  check('FStar 开1场: 满后拒绝', !api.checkFStarEntryLimit(A).allowed && /FStar 每日 1 场/.test(api.checkFStarEntryLimit(A).reason));
  reset();
  api = build({ FSTAR_DAILY_ENTRY_LIMIT_ENABLED: true, FSTAR_DAILY_ENTRY_LIMIT: 0 });
  check('FStar 开 0 场: 立刻拒绝', !api.checkFStarEntryLimit(A).allowed && /0 场/.test(api.checkFStarEntryLimit(A).reason));
  api = build({ FSTAR_DAILY_ENTRY_LIMIT_ENABLED: false, FSTAR_DAILY_ENTRY_LIMIT: 0 });
  check('FStar 关闭限制(ENABLED=false) -> 不限', api.checkFStarEntryLimit(A).allowed);
  api = build({ FSTAR_DAILY_ENTRY_LIMIT: 0 });
  check('FStar ENABLED 未设 -> 不限', api.checkFStarEntryLimit(A).allowed);

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
  console.log('');
  if (fail === 0) { console.log('✅ 全部通过 (' + pass + ' 项)'); process.exit(0); }
  console.log('❌ ' + fail + ' 项失败 / 共 ' + (pass + fail) + ' 项'); process.exit(1);
})().catch(e => { console.error('测试异常:', e && e.stack || e); process.exit(3); });
