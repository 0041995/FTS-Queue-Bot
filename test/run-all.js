#!/usr/bin/env node
/**
 * 一键跑全部回归测试（与 .github/workflows/release.yml 的清单保持一致）。
 * 用法: npm test  或  node test/run-all.js
 * 前置: npm install ethers@6.15.0 ws@8.18.0 --ignore-scripts --save-exact
 *       发行一致性测试还需要先执行 python3 build/build.py
 */
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const ROOT = path.dirname(__dirname);

const SUITE = [
  ['sendtx-nonce.js', []],
  ['approve-guard.js', []],
  ['claims-flex.js', []],
  ['semaphore-concurrency.js', ['8']],
  ['semaphore-concurrency.js', ['16']],
  ['rate-limits.js', []],
  ['node-pool.js', []],
  ['node-and-install.js', []],
  ['alignment-fatris.js', []],
  ['wallet-crypto.js', []],
  ['auto-encrypt.js', []],
  ['web-sync.js', []],
  ['trade.js', []],
  ['daily-limit.js', []],
  ['safety-guards.js', []],
  ['update-vercmp.js', []],
  ['update-mock.js', []],
  ['dep-install.js', []],
  ['release-consistency.js', []],
  ['perf-guards.js', []],
  ['v9-engine.test.mjs', []],
  ['v9-sim-e2e.js', []],
  ['ops-modules.test.mjs', []],
  ['ops-sim-e2e.js', []]
];

let failed = [];
for (const [file, args] of SUITE) {
  const label = 'test/' + file + (args.length ? ' ' + args.join(' ') : '');
  process.stdout.write('▶ ' + label.padEnd(42));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', file), ...args], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    timeout: file === 'v9-sim-e2e.js' ? 420000 : file === 'ops-sim-e2e.js' ? 600000 : 120000
  });
  if (r.status === 0) {
    console.log('PASS');
  } else {
    console.log('FAIL (exit ' + r.status + ')');
    const tail = String((r.stdout || '') + (r.stderr || '')).trim().split('\n').filter(l => l.includes('❌') || l.includes('Error')).slice(0, 8);
    tail.forEach(l => console.log('    ' + l.trim()));
    failed.push(label);
  }
}
console.log('');
if (failed.length === 0) {
  console.log(`✅ 全部 ${SUITE.length} 项测试通过`);
  process.exit(0);
}
console.log(`❌ ${failed.length}/${SUITE.length} 项失败: ${failed.join(', ')}`);
process.exit(1);
