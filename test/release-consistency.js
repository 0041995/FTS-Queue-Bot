#!/usr/bin/env node
/**
 * 发行一致性检查（v1.10.0）
 *
 * 保证"源代码、发行版、README"三者对得上：
 *   - VERSION / README / RELEASE_NOTES / core.js 的版本号一致
 *   - 模板占位符与构建产物一致，产物里没有残留占位符或旧引擎版本号
 *   - dist/ 旧 5 产物 + 5 个扩展附件齐全，SHA256SUMS.txt 与实际哈希逐项一致
 *   - dist 内嵌的 V9/FStar 引擎与 src/core.js、src/v9.js 一致
 *   - 示例配置的安全默认值与代码默认值一致
 *   - 发版工作流走 tag 触发、跑全量测试、使用统一的 RELEASE_NOTES.md
 *
 * 用法: node test/release-consistency.js   （需先执行 python3 build/build.py）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.dirname(__dirname);
const VER = '1.10.0';

let bad = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ✅ ' + name);
  else { bad++; console.log('  ❌ ' + name + (detail ? ' -> ' + detail : '')); }
}
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/^\uFEFF/, '');
const exists = p => fs.existsSync(path.join(ROOT, p));
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, p))).digest('hex');

console.log('--- 版本号 ---');
check('VERSION = ' + VER, read('VERSION').trim() === VER, read('VERSION').trim());
check('README 标注当前版本 v' + VER, read('README.md').includes('当前版本：v' + VER));
check('RELEASE_NOTES.md 标题为 v' + VER, read('RELEASE_NOTES.md').startsWith('# v' + VER));
const core = read('src/core.js');
check('core.js 回落版本为 ' + VER, core.includes("|| '" + VER + "'"));
check('core.js 默认队列为 V9', core.includes("'0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E', 'QUEUE_ADDR'"));
check('core.js 含 V9/FStar 许可引擎接线', core.includes("V9ENGINE.acquirePermit") && core.includes("profile: 'fstar'"));
check('core.js 的 V9 QUEUE_ABI 含 4 参数 enterQueueWithPermit(含 referrer)', core.includes('function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)'));
check('core.js 含 V9 官方每日场次上限(UTC+8)判断', core.includes('v9DailyLimitReached') && core.includes('st.dailyLimitReached'));
check('core.js 区分永久业务拒绝与可重试失败(不重复申请许可)', core.includes('PERMANENT_TX_REVERT_RE') && core.includes('business-permanent'));
check('V9/FStar 模拟链端到端门禁文件存在', exists('test/v9-sim-e2e.js') && exists('test/sim/mock-chain.js'));
const v9src = read('src/v9.js');
check('src/v9.js 存在且含 V9+FStar 许可 API', v9src.includes('/api/fstar-permit') && v9src.includes('entry-permit'));
check('core.js 不再有 2.2-v8 引擎版本号', !core.includes("'2.2-v8'"));
for (const t of ['templates/autofts.sh.tpl', 'templates/autofts.ps1.tpl']) {
  check(t + ' 使用 @@VERSION@@ 占位符', read(t).includes('@@VERSION@@'));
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

console.log('\n--- 示例配置默认值 ---');
const cfg = JSON.parse(read('config.example.json'));
check('WEB_AUTO_SYNC=false', cfg.WEB_AUTO_SYNC === false);
check('WEB_SYNC_ALLOW_FUNDS_KEYS=false', cfg.WEB_SYNC_ALLOW_FUNDS_KEYS === false);
check('AUTO_UPDATE=false', cfg.AUTO_UPDATE === false);
check('APPROVE_ROUNDS=1', cfg.APPROVE_ROUNDS === 1);
check('APPROVE_MAX_ROUNDS=3', cfg.APPROVE_MAX_ROUNDS === 3);
check('APPROVE_MAX_USD=100', cfg.APPROVE_MAX_USD === 100);
check('UPDATE_REPO 指向官方仓库', cfg.UPDATE_REPO === '0041995/FTS-Queue-Bot');
check('BROWSER_AUTO 默认 true', cfg.BROWSER_AUTO === true);
check('BROWSER_AUTO_INSTALL 默认 true', cfg.BROWSER_AUTO_INSTALL === true);
check('BROWSER_HEADLESS 默认 true', cfg.BROWSER_HEADLESS === true);
check('BROWSER_ENV_VARY 默认 true', cfg.BROWSER_ENV_VARY === true);
check('BROWSER_STAGGER_MS 默认 1200', cfg.BROWSER_STAGGER_MS === 1200);
check('EXTENSION_MODE 默认 auto', cfg.EXTENSION_MODE === 'auto');
check('CAPTCHA_MODE 默认 manual', cfg.CAPTCHA_MODE === 'manual');
check('CAPTCHA_MAX_ATTEMPTS 默认 3', cfg.CAPTCHA_MAX_ATTEMPTS === 3);
check('CAPTCHA_PAUSE_MS 默认 300000', cfg.CAPTCHA_PAUSE_MS === 300000);
check('FSTAR_ENABLED 默认 true（同时入场）', cfg.FSTAR_ENABLED === true);
check('FSTAR_ROOMS 默认 [0,1,2]', Array.isArray(cfg.FSTAR_ROOMS) && cfg.FSTAR_ROOMS.join(',') === '0,1,2');
check('FSTAR_QUEUE_ADDR 默认官方 FStar 队列', cfg.FSTAR_QUEUE_ADDR === '0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1');
check('FSTAR_API_BASE 默认官方 FStar 许可 API', cfg.FSTAR_API_BASE === 'https://fatris.fans/api/fstar-permit');
check('FSTAR_DAILY_ENTRY_LIMIT 默认 0', cfg.FSTAR_DAILY_ENTRY_LIMIT === 0);
check('已移除 CHILD_* 占位设置', !Object.keys(cfg).some(k => k.startsWith('CHILD_')));

console.log('\n--- 发行版产物 ---');
const assets = [
  'autofts.sh', 'autofts.ps1', 'update.sh', 'update.ps1', 'update.js',
  'autofts-extension-1.10.0.crx', 'autofts-extension-1.10.0.zip',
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
  check('dist/autofts.sh 内嵌新授权逻辑', read('dist/autofts.sh').includes('function computeApproveTarget('));
  check('dist/autofts.sh 内嵌资金字段冻结', read('dist/autofts.sh').includes('WEB_SYNC_ALLOW_FUNDS_KEYS'));
  check('dist/autofts.sh 内嵌 V9/FStar 许可引擎', read('dist/autofts.sh').includes('api/fstar-permit') && read('dist/autofts.sh').includes('enterQueueWithPermit'));
  check('dist/update.js 与 src/update.js 逐字节一致',
    sha('dist/update.js') === sha('src/update.js'));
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
}

console.log('\n--- 发版工作流 ---');
const wf = read('.github/workflows/release.yml');
check('tag 触发而不是 push main 自动发版', wf.includes("tags: ['v*']") && !wf.includes('branches: [main]'));
check('校验 VERSION 与 tag 一致', wf.includes('校验 VERSION 与 tag 一致'));
check('Release 正文统一用 RELEASE_NOTES.md', wf.includes('--notes-file RELEASE_NOTES.md'));
check('同版本可覆盖附件', wf.includes('--clobber'));
check('用 build.py 生成校验和', wf.includes('python3 build/build.py'));
check('发版前校验扩展产物', wf.includes('node build/build-extension.mjs --verify'));
check('发版前跑统一回归入口（含 v9-engine.test.mjs 与 v9-sim-e2e.js）', wf.includes('node test/run-all.js') && read('test/run-all.js').includes('v9-sim-e2e.js'));
check('Release 附件含扩展 CRX/ZIP 与 ID 元数据', wf.includes('autofts-extension-1.10.0.crx') && wf.includes('autofts-extension-1.10.0.zip') && wf.includes('extension-id.json'));

console.log('');
if (bad === 0) { console.log('✅ 全部通过: 源代码 / 发行版 / README 完全对齐到 v' + VER); process.exit(0); }
console.log(`❌ ${bad} 项不一致`); process.exit(1);
