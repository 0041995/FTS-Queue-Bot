#!/usr/bin/env node
/**
 * V9 / FStar 许可链模拟端到端门禁 (v1.11.0; S23~S30 自 v1.10.0 起)
 *
 * 顺序运行 test/sim/scenarios.js 的 S23~S30 —— 全部使用本地 mock 链节点 + 本地 mock 许可 API
 * （不访问外网、不调用真实生产 /permit、不发真实交易、不花真钱）：
 *   S23 V9 四层许可链(challenge→签名→session→permit→enterQueueWithPermit 4 参数) + 最小请求头 + 一次性许可
 *   S24 链上业务终态(已入场)不重复申请许可
 *   S25 官方每日场次上限(UTC+8 日界): 满额零许可请求; 跨日不误判
 *   S26 风控熔断 fail-closed(circuitTripped=true / 读取失败) + 恢复后入场
 *   S27 FStar 子币 3 参数入场 + FTS 授权(v1.11.0 默认无限授权优先) + FStar 许可 API
 *   S28 双星互不阻塞
 *   S29 验证码自动识别(v1.11.0: 自动调用自绘 solver.cjs)通过 → 签发许可
 *   S30 验证码连续错误达上限 → 暂停且暂停期不再打许可 API (含 S30b 关闭开关不请求求解器)
 *
 * 用法: node test/v9-sim-e2e.js [--only S23]
 */
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.dirname(__dirname);
const strip = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const SCENARIOS = ['S23', 'S24', 'S25', 'S26', 'S27', 'S28', 'S29', 'S30'].filter(s => !only || s === only);

let failed = 0;
const t0 = Date.now();
for (const s of SCENARIOS) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'sim', 'scenarios.js'), '--only', s], {
    cwd: ROOT, encoding: 'utf8', timeout: 70000
  });
  const out = strip((r.stdout || '') + (r.stderr || ''));
  const summary = (out.match(/用时 .*\d+ 项通过.*/) || [''])[0];
  if (r.status === 0) {
    console.log(`  ✅ ${s}  ${summary}`);
  } else {
    failed++;
    console.log(`  ❌ ${s} (exit ${r.status})`);
    out.split('\n').filter(l => /❌|异常|Error|超时/.test(l)).slice(0, 14).forEach(l => console.log('      ' + l.trim()));
  }
}
console.log(`\nV9/FStar 模拟链端到端: ${SCENARIOS.length - failed}/${SCENARIOS.length} 场景通过 (${Math.round((Date.now() - t0) / 1000)}s)`);
process.exit(failed ? 1 : 0);
