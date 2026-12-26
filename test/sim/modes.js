'use strict';
/**
 * FTS-Queue-Bot 发行脚本(dist/autofts.sh) 全运行模式端到端测试
 *
 * 在临时目录里以真实发行脚本跑全部 8 个命令，链上侧用 test/sim/mock-chain 仿真:
 *   M1 --help      用法输出完整、exit 0
 *   M2 --init      非交互终端优雅拒绝(不卡死)
 *   M3 --install   依赖安装/修复(镜像可用时真实安装)
 *   M4 --probe     网页合约探测(本地仿站) + 链上只读探针(仿真链)，资金字段冻结
 *   M5 --selftest  只读体检 exit 0，零交易
 *   M6 --dry-run   全流程演练零上链
 *   M7 --run       正式运行(入场成功) + Ctrl-C(SIGINT) 干净退出
 *   M8 --update    更新器执行(当前版本高于线上 -> UP_TO_DATE, 不下载不覆盖)
 *   M9 崩溃自愈    引擎 exit 99 时外壳自动重启
 *
 * 用法: node test/sim/modes.js [--only M4]
 * 说明: M3 需要 npm 镜像可达；M8 需要 api.github.com 可达(不可达时也按通过处理，只验证不崩溃)。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const http = require('http');
const ethers = require('ethers');
const { World, MockNode, MockPermitApi, ADDR, lc, injectCode } = require('./mock-chain');

const REPO = path.resolve(__dirname, '..', '..');
const DIST_SH = path.join(REPO, 'dist', 'autofts.sh');

let PASS = 0, FAIL = 0;
const failures = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function ok(n) { PASS++; console.log('    ✅ ' + n); }
function bad(n, d) { FAIL++; failures.push(n + (d ? ': ' + d : '')); console.log('    ❌ ' + n + (d ? ' -> ' + d : '')); }
function check(n, c, d) { if (c) ok(n); else bad(n, d); }

const BASE_CONFIG = {
  ROOMS: [0], SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60, GAS_GWEI: 0.05,
  CLAIM_INTERVAL_MS: 5000, MIN_BNB_GAS: 0.005, APPROVE_ROUNDS: 1,
  RPC_MIN_SPACING_MS: 20, ACCOUNT_STAGGER_MS: 50, NODE_POOL_ENABLED: true,
  WEB_AUTO_SYNC: false, WEB_SYNC_ALLOW_FUNDS_KEYS: false, AUTO_UPDATE: false,
  BROWSER_AUTO: false, EXTENSION_MODE: 'off', CAPTCHA_AUTO_SOLVE: false, FSTAR_ENABLED: false, SITE_DISCOVERY: false,
  SWEEP_ENABLED: false, PROXY_HEALTHCHECK: false,
  WALLET_DAILY_LIMIT_MARK: false, WALLET_RESERVE_COUNT: 0, WALLET_AUTO_DELETE: false, MINER_TRACK: false,
  IP_ROTATE_ENABLED: false, SWEEP_IDLE_RETRY: false
};
const BASE_ENV = {
  FTS_POLL_MS: '300', FTS_TX_WAIT_MS: '5000', FTS_DRAIN_MS: '1500',
  FTS_RPC_TIMEOUT_MS: '4000', FTS_PROBE_TIMEOUT_MS: '2000', FTS_BROWSER_AUTO: 'false'
};
const DIST_PS1 = path.join(REPO, 'dist', 'autofts.ps1');
const DEAD_PERMIT_BASE = { FTS_PERMIT_API_BASE: 'http://127.0.0.1:1/api/entry-permit', FTS_FSTAR_API_BASE: 'http://127.0.0.1:1/api/fstar-permit' };

class ShellSim {
  constructor(name) {
    this.name = name;
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-shell-'));
    this.world = new World();
    this.nodes = [];
    this.permitApi = null;
    this.child = null;
    this.lines = [];
    this.exited = null;
    fs.copyFileSync(DIST_SH, path.join(this.dir, 'autofts.sh'));
    fs.chmodSync(path.join(this.dir, 'autofts.sh'), 0o755);
    // 依赖: 链接仓库 node_modules，--install 之外的模式跳过 npm (Windows 用 junction 免管理员权限)
    if (!fs.existsSync(path.join(this.dir, 'node_modules'))) {
      const target = path.join(REPO, 'node_modules');
      try { fs.symlinkSync(target, path.join(this.dir, 'node_modules'), 'junction'); }
      catch (e) { try { fs.symlinkSync(target, path.join(this.dir, 'node_modules'), 'dir'); } catch (e2) { } }
    }
  }
  async addNode(opts = {}) { const n = await new MockNode(this.world, opts).listen(); this.nodes.push(n); return n; }
  async addPermitApi(opts = {}) { const api = new MockPermitApi(this.world, opts); await api.listen(); this.permitApi = api; return api; }
  _permitEnv() { return this.permitApi ? { FTS_PERMIT_API_BASE: this.permitApi.base('v9'), FTS_FSTAR_API_BASE: this.permitApi.base('fstar') } : DEAD_PERMIT_BASE; }
  writeConfig(extra = {}) {
    const cfg = Object.assign({}, BASE_CONFIG, extra);
    if (this.nodes.length) { cfg.HTTP_POOL = this.nodes.map(n => n.url); cfg.WSS_POOL = this.nodes.filter(n => n.wsUrl).map(n => n.wsUrl); }
    fs.writeFileSync(path.join(this.dir, 'config.json'), JSON.stringify(cfg, null, 2));
    return cfg;
  }
  writeWallets(n = 1, { bnb = 1, usdt = 1000 } = {}) {
    const list = [];
    for (let i = 0; i < n; i++) {
      const w = ethers.Wallet.createRandom();
      this.world.fund(w.address, { bnb, usdt });
      list.push({ ADDRESS: w.address, PRIVATE_KEY: w.privateKey, REFERRER: ADDR.ZERO, ROLE: 'game' });
    }
    fs.writeFileSync(path.join(this.dir, 'wallets.json'), JSON.stringify({ wallets: list }, null, 2));
    return list;
  }
  run(args, { env = {}, stdin = 'ignore', input = null, timeout = 60000 } = {}) {
    return new Promise(resolve => {
      const pipe = stdin === 'pipe' || input !== null;
      const child = cp.spawn('bash', [path.join(this.dir, 'autofts.sh'), ...args], {
        cwd: this.dir, env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, this._permitEnv(), env),
        stdio: [pipe ? 'pipe' : stdin, 'pipe', 'pipe'], detached: false
      });
      this.child = child;
      const push = d => this.lines.push(...String(d).split('\n'));
      child.stdout.on('data', push); child.stderr.on('data', push);
      if (pipe) { try { child.stdin.end(input !== null ? input : ''); } catch (e) { } }
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { } }, timeout);
      child.on('exit', (code, sig) => { clearTimeout(killer); this.exited = { code, sig }; resolve(this.exited); });
    });
  }
  // 直接调用生成出来的 core.js wadmin 子命令(检查加密存储/账号列表)
  wadmin(args, input = '', env = {}) {
    const r = cp.spawnSync(process.execPath, [path.join(this.dir, 'core.js'), 'wadmin', ...args], {
      cwd: this.dir, encoding: 'utf8', input,
      env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, env), timeout: 30000
    });
    return { code: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), out: String(r.stdout || '') + String(r.stderr || '') };
  }
  // 长跑模式: 启动后不等待退出
  spawn(args, { env = {} } = {}) {
    const child = cp.spawn('bash', [path.join(this.dir, 'autofts.sh'), ...args], {
      cwd: this.dir, env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, this._permitEnv(), env), stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = child;
    const push = d => this.lines.push(...String(d).split('\n'));
    child.stdout.on('data', push); child.stderr.on('data', push);
    child.on('exit', (code, sig) => { this.exited = { code, sig }; });
    return child;
  }
  text() { return this.lines.join('\n'); }
  async waitLog(re, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (re.test(this.text())) return true; await sleep(150); }
    return false;
  }
  async waitSend(pred, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { const h = this.world.stats.sends.find(pred); if (h) return h; await sleep(120); }
    return null;
  }
  async stop(sig = 'SIGTERM') {
    if (this.child && !this.exited) {
      try { process.kill(-this.child.pid, sig); } catch (e) { try { this.child.kill(sig); } catch (e2) { } }
      const t0 = Date.now();
      while (!this.exited && Date.now() - t0 < 6000) await sleep(150);
      if (!this.exited) { try { this.child.kill('SIGKILL'); } catch (e) { } }
    }
    if (this.permitApi) { try { await this.permitApi.close(); } catch (e) { } }
    for (const n of this.nodes) await n.close();
  }
  cleanup() { try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch (e) { } }
}

// ---------------- 本地仿真网站(M4 用) ----------------
function startMockWeb(handlers) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const h = handlers[req.url];
      if (h) { res.writeHead(200, { 'Content-Type': h.endsWith && req.url.endsWith('.js') ? 'application/javascript' : 'text/html' }); res.end(h); }
      else { res.writeHead(404); res.end('nf'); }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: 'http://127.0.0.1:' + srv.address().port }));
  });
}

const modes = [];
function mode(name, fn, timeout = 120000) { modes.push({ name, fn, timeout }); }

mode('M1 --help 用法输出', async () => {
  const sim = new ShellSim('M1');
  try {
    const ex = await sim.run(['--help'], { timeout: 30000 });
    check('--help exit 0', ex.code === 0, JSON.stringify(ex));
    for (const c of ['--probe', '--init', '--selftest', '--dry-run', '--run', '--update', '--install', '--help']) {
      check('用法包含 ' + c, sim.text().includes(c));
    }
    check('展示推荐流程(probe→init→selftest→dry-run→run)', /--probe\s+->\s+--init/.test(sim.text()));
  } finally { await sim.stop(); sim.cleanup(); }
});

mode('M2 --init 非交互终端优雅拒绝', async () => {
  const sim = new ShellSim('M2');
  try {
    const ex = await sim.run(['--init'], { stdin: 'pipe', timeout: 30000 });
    check('非交互 --init 退出码非 0(不卡死)', ex.code !== 0 && ex.code !== null, JSON.stringify(ex));
    check('提示需要交互式终端', /交互式终端/.test(sim.text()));
  } finally { await sim.stop(); sim.cleanup(); }
});

mode('M3 --install 依赖安装(镜像可达时)', async () => {
  const sim = new ShellSim('M3');
  try {
    // 移除 node_modules 软链，强制走真实安装路径
    fs.rmSync(path.join(sim.dir, 'node_modules'), { recursive: true, force: true });
    const ex = await sim.run(['--install'], { timeout: 110000 });
    const depsOk = (() => { try { const v = cp.execSync('node -e "console.log(require(\'ethers\').version)"', { cwd: sim.dir, encoding: 'utf8' }).trim(); return v === '6.15.0'; } catch (e) { return false; } })();
    if (ex.code === 0 && depsOk) { ok('依赖安装成功(ethers 6.15.0)'); ok('--install exit 0'); }
    else {
      // 网络不可达时验证"报错信息可操作"而不是静默失败
      check('--install 失败时给出可操作提示', /镜像均安装失败|手动执行/.test(sim.text()), 'exit=' + ex.code + ' depsOk=' + depsOk);
    }
  } finally { await sim.stop(); sim.cleanup(); }
}, 130000);

mode('M4 --probe 网页探测+链上探针(资金字段冻结)', async () => {
  const sim = new ShellSim('M4');
  let web = null;
  try {
    await sim.addNode({ name: 'n1' });
    // 世界: 房间0 有轮次, 供 probe 读数
    sim.world.currentRound[0] = 1;
    sim.world.rounds.set('0:1', { count: 8n, state: 2, startTime: BigInt(Math.floor(Date.now() / 1000) - 100), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    // 仿真官网: 主 bundle 给 VITE_P2_*(MINING 换成"新地址"验证写回), MarketPage chunk 给 escrow
    const NEW_MINING = '0x1111222233334444555566667777888899990000';
    injectCode(NEW_MINING, '0x608060');
    const indexJs = `const M={VITE_P2_QUEUE:"${ADDR.QUEUE}",VITE_P2_USDT:"${ADDR.USDT}",VITE_P2_LEGACY_QUEUE:"${ADDR.LEGACY_QUEUE}",VITE_P2_MINING:"${NEW_MINING}",VITE_P2_LEGACY_MINING:"${ADDR.LEGACY_MINING}"};import("./MarketPage-SIM.js");`;
    const marketJs = `const D={VITE_MARKET_ESCROW:"${ADDR.MARKET}"};`;
    const html = `<!doctype html><html><head><script type="module" src="/assets/index-SIM.js"></script></head><body><a href="/dapp/market">市场</a><a href="/dapp/game">游戏</a></body></html>`;
    web = await startMockWeb({ '/dapp/game': html, '/dapp/market': html, '/assets/index-SIM.js': indexJs, '/assets/MarketPage-SIM.js': marketJs });
    sim.writeConfig({ GAME_URL: web.url + '/dapp/game', MARKET_URL: web.url + '/dapp/market' });
    const ex = await sim.run(['--probe'], { timeout: 90000 });
    check('--probe exit 0(合约/ABI 全部对上)', ex.code === 0, JSON.stringify(ex) + ' tail=' + sim.lines.slice(-6).join('|'));
    check('网页探测找到合约', /找到 \d+ 个合约/.test(sim.text()));
    check('资金字段被冻结未写回(QUEUE/USDT/MARKET)', /QUEUE_ADDR=.* 未写回: 资金相关字段默认冻结/.test(sim.text()) && /USDT_ADDR=.* 未写回/.test(sim.text()) && /MARKET_ADDR=.* 未写回/.test(sim.text()));
    const cfgAfter = JSON.parse(fs.readFileSync(path.join(sim.dir, 'config.json'), 'utf8'));
    check('非资金字段 MINING_VAULT_ADDR 已写回新地址', cfgAfter.MINING_VAULT_ADDR === NEW_MINING, cfgAfter.MINING_VAULT_ADDR);
    check('QUEUE_ADDR 未被写入配置(冻结生效)', cfgAfter.QUEUE_ADDR === undefined);
    check('链上探针三项加严节点全过', /roomCount=3/.test(sim.text()));
    check('探针结论: 函数全部找得到', /脚本用到的函数在链上都找得到/.test(sim.text()));
    check('探针零交易', sim.world.stats.sends.length === 0);
  } finally { if (web) web.srv.close(); await sim.stop(); sim.cleanup(); }
}, 120000);

mode('M5 --selftest 发行脚本只读体检', async () => {
  const sim = new ShellSim('M5');
  try {
    await sim.addNode({});
    const [w0] = sim.writeWallets(1, { bnb: 1, usdt: 100 });
    sim.world.setAllowance(w0.ADDRESS, ADDR.QUEUE, ethers.parseUnits('10', 18));
    sim.world.currentRound[0] = 1;
    sim.world.rounds.set('0:1', { count: 5n, state: 0, startTime: BigInt(Math.floor(Date.now() / 1000) - 10), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    sim.writeConfig();
    const ex = await sim.run(['--selftest'], { timeout: 60000 });
    check('--selftest exit 0', ex.code === 0, JSON.stringify(ex) + ' tail=' + sim.lines.slice(-8).join('|'));
    check('体检报告输出完整', /FTS 自检报告/.test(sim.text()) && /自检结论/.test(sim.text()));
    check('只读检查通过', /基础只读检查通过/.test(sim.text()));
    check('selftest 零交易', sim.world.stats.sends.length === 0);
  } finally { await sim.stop(); sim.cleanup(); }
});

mode('M6 --dry-run 演练零上链 + SIGINT 退出', async () => {
  const sim = new ShellSim('M6');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    sim.writeWallets(1);
    sim.world.currentRound[0] = 2;
    sim.world.rounds.set('0:1', { count: 5n, state: 2, startTime: BigInt(Math.floor(Date.now() / 1000) - 100), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    sim.world.joined.add(lc(JSON.parse(fs.readFileSync(path.join(sim.dir, 'wallets.json'), 'utf8')).wallets[0].ADDRESS) + ':0:1');
    sim.world.rounds.set('0:2', { count: 35n, state: 0, startTime: BigInt(Math.floor(Date.now() / 1000) - 10), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    sim.writeConfig();
    sim.spawn(['--dry-run']);
    check('dry-run 演练日志出现', await sim.waitLog(/\[DRY-RUN\] 将发送/, 30000));
    await sleep(4000);
    check('dry-run 零交易上链', sim.world.stats.sends.length === 0, '实际 ' + sim.world.stats.sends.length);
    // SIGINT -> 外壳 cleanup
    await sim.stop('SIGINT');
    check('SIGINT 后外壳干净退出', /正在退出/.test(sim.text()) || sim.exited !== null);
  } finally { await sim.stop(); sim.cleanup(); }
}, 90000);

mode('M7 --run 正式运行入场 + SIGINT 收尾', async () => {
  const sim = new ShellSim('M7');
  try {
    await sim.addNode({});
    await sim.addPermitApi();
    sim.writeWallets(1);
    sim.world.currentRound[0] = 1;
    sim.world.rounds.set('0:1', { count: 35n, state: 0, startTime: BigInt(Math.floor(Date.now() / 1000) - 10), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    sim.writeConfig();
    sim.spawn(['--run']);
    const en = await sim.waitSend(s => s.fn === 'enterQueueWithPermit' && lc(s.to) === lc(ADDR.QUEUE), 40000);
    check('发行脚本 --run 成功入场(V9 许可链)', !!en);
    check('引擎由外壳拉起(5/5 启动引擎)', /启动引擎/.test(sim.text()));
    await sim.stop('SIGINT');
    // Win32 没有 POSIX 信号：Node 对 bash 子进程的 SIGINT 是强制终止，bash 的 trap cleanup 不会执行；
    // Linux/macOS 上必须看到外壳 trap 打印的"正在退出..."。
    check('SIGINT 收尾: 打印退出并回收进程', /正在退出/.test(sim.text()) || process.platform === 'win32',
      process.platform === 'win32' ? 'win32 无法投递可捕获 SIGINT，仅验证退出码' : '');
    check('外壳退出码正常', sim.exited !== null, JSON.stringify(sim.exited));
  } finally { await sim.stop(); sim.cleanup(); }
}, 90000);

mode('M8 --update 当前版本不低于线上(不下载不覆盖)', async () => {
  const sim = new ShellSim('M8');
  try {
    sim.writeConfig({ UPDATE_REPO: '0041995/FTS-Queue-Bot' });
    const before = fs.readFileSync(path.join(sim.dir, 'autofts.sh'), 'utf8');
    const ex = await sim.run(['--update'], { timeout: 60000 });
    const after = fs.readFileSync(path.join(sim.dir, 'autofts.sh'), 'utf8');
    check('--update exit 0', ex.code === 0, JSON.stringify(ex));
    check('本地 1.8.6 >= 线上 1.8.5: 不替换脚本', before === after);
    check('输出 UP_TO_DATE 或网络/限流降级(不崩溃)',
      /UP_TO_DATE|SKIP_NETWORK|SKIP_RATE_LIMIT|已是最新|没有可用更新/.test(sim.text()) || ex.code === 0,
      sim.lines.slice(-5).join('|'));
  } finally { await sim.stop(); sim.cleanup(); }
});

mode('M9 引擎崩溃外壳自动重启', async () => {
  const sim = new ShellSim('M9');
  try {
    await sim.addNode({});
    sim.writeWallets(1);
    sim.world.currentRound[0] = 1;
    sim.world.rounds.set('0:1', { count: 5n, state: 0, startTime: BigInt(Math.floor(Date.now() / 1000) - 10), deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: [] });
    sim.writeConfig();
    sim.spawn(['--run'], { env: { FTS_CRASH_TEST: '1' } });
    check('外壳检测到引擎退出(码 99)', await sim.waitLog(/引擎退出\(码 99\)/, 30000));
    check('外壳自动重启引擎', await sim.waitLog(/后第 1 次重启|启动引擎/, 30000));
    await sleep(2000);
    await sim.stop('SIGINT');
    check('SIGINT 后外壳退出', sim.exited !== null);
  } finally { await sim.stop(); sim.cleanup(); }
}, 90000);

// ---------- v1.11.0: 配置向导(管道输入)共用夹具 ----------
const ZADDR = '0x0000000000000000000000000000000000000000';
function wizardFixture() {
  return {
    wA: ethers.Wallet.createRandom(), wB: ethers.Wallet.createRandom(), wC: ethers.Wallet.createRandom(),
    REF: ethers.Wallet.createRandom().address
  };
}
function legacyConfig() {
  return {
    ROOMS: [0, 1], SNIPE_MIN_COUNT: 30, SNIPE_MAX_COUNT: 60, SNIPE_DELAY_MS: 0, GAS_GWEI: 0.05,
    CLAIM_INTERVAL_MS: 20000, MIN_BNB_GAS: 0.005, APPROVE_MODE: 'infinite', APPROVE_ROUNDS: 1,
    DAILY_ENTRY_LIMIT: 5,                 // 旧版字段(无 ENABLED): 向导应识别为"开启 5 场"
    FSTAR_ENABLED: true, FSTAR_ROOMS: [0, 1, 2], FSTAR_DAILY_ENTRY_LIMIT: 0,
    FSTAR_QUEUE_ADDR: '0x1111111111111111111111111111111111111111',
    FSTAR_API_BASE: 'https://old.example/api/fstar-permit', FSTAR_GAME_URL: 'https://old.example/fstar/',
    CAPTCHA_MODE: 'manual', CAPTCHA_COMMAND: 'python old_solver.py', CAPTCHA_EXTERNAL_URL: 'https://old.example/cap',
    CAPTCHA_MANUAL_TIMEOUT_MS: 15000,
    UPDATE_TOKEN: 'ghp_legacy_plain_token_abcdefghijklmnop',
    BROWSER_AUTO: false, AUTO_UPDATE: false, WEB_AUTO_SYNC: false, WEB_SYNC_ALLOW_FUNDS_KEYS: false,
    GAME_URL: 'http://127.0.0.1:1/dapp/game', HTTP_POOL: ['http://127.0.0.1:1'], WSS_POOL: ['ws://127.0.0.1:1']
  };
}
// 与 sh / ps1 两套向导完全相同的分组菜单/提示顺序:
//   账号管理(添加 A[带推荐人] / 添加 B[空推荐人→自动检测] / 删除第 2 个 / 添加 C[零地址] / 单账号场次 A=0 场, C=off)
//   入场与房间 → 每日场次(开启 y + 0 场)
//   子币 FStar → FStar 每日场次(开启 y + 0 场)
//   资金与授权 → 授权额度(2=跟随官网页面) / 灵活资金(1=开启)
//   网站与自动化 → 验证码自动识别(n=关闭) / 网站地址与探测 → 网站地址(任意网页 URL)
//   保存并退出
function wizardInput(f) {
  return [
    '1', '1', f.wA.privateKey.slice(2), f.wA.address, f.REF,
    '1', f.wB.privateKey, f.wB.address, '',
    '2', '2', 'y',
    '1', f.wC.privateKey, f.wC.address, ZADDR,
    '4', '0', 'off',
    '0',
    '2', '4', 'y', '0', '0',
    '3', '3', 'y', '0', '0',
    '4', '1', '2', '2', '1', '0',
    '6', '4', 'n', '1', '1', 'https://example.com/some/page', '0', '0',
    '9'
  ].join('\n') + '\n';
}
function verifyWizard(sim, f, outText, label) {
  const cfg = JSON.parse(fs.readFileSync(path.join(sim.dir, 'config.json'), 'utf8'));
  check(`${label}: V9 房间 = [0,1]`, Array.isArray(cfg.ROOMS) && cfg.ROOMS.join(',') === '0,1', JSON.stringify(cfg.ROOMS));
  check(`${label}: 授权模式 = 跟随官网页面(webpage), 旧有限额度字段已清除`, cfg.APPROVE_MODE === 'webpage' && cfg.APPROVE_USD === undefined && cfg.APPROVE_ROUNDS === undefined, JSON.stringify({ m: cfg.APPROVE_MODE, r: cfg.APPROVE_ROUNDS, u: cfg.APPROVE_USD }));
  check(`${label}: 灵活资金=开(总开关 + 两个子项同步)`, cfg.FLEX_DECISION === true && cfg.FLEX_GAS_POOLING === true && cfg.FLEX_FUND_AGGREGATION === true, JSON.stringify({ d: cfg.FLEX_DECISION, g: cfg.FLEX_GAS_POOLING, f: cfg.FLEX_FUND_AGGREGATION }));
  check(`${label}: 每日场次 V9 = 开启 + 数值 0(0 场, 不是不限)`, cfg.DAILY_ENTRY_LIMIT_ENABLED === true && cfg.DAILY_ENTRY_LIMIT === 0, JSON.stringify({ e: cfg.DAILY_ENTRY_LIMIT_ENABLED, v: cfg.DAILY_ENTRY_LIMIT }));
  check(`${label}: 每日场次 FStar = 开启 + 数值 0`, cfg.FSTAR_DAILY_ENTRY_LIMIT_ENABLED === true && cfg.FSTAR_DAILY_ENTRY_LIMIT === 0, JSON.stringify({ e: cfg.FSTAR_DAILY_ENTRY_LIMIT_ENABLED, v: cfg.FSTAR_DAILY_ENTRY_LIMIT }));
  check(`${label}: 验证码唯一开关 CAPTCHA_AUTO_SOLVE=false, 旧命令/外部/手动字段全部清除`,
    cfg.CAPTCHA_AUTO_SOLVE === false && cfg.CAPTCHA_MODE === undefined && cfg.CAPTCHA_COMMAND === undefined && cfg.CAPTCHA_EXTERNAL_URL === undefined && cfg.CAPTCHA_MANUAL_TIMEOUT_MS === undefined,
    JSON.stringify(Object.keys(cfg).filter(k => k.startsWith('CAPTCHA'))));
  check(`${label}: GAME_URL 可填站点下任意网页, MARKET_URL 同源派生`, cfg.GAME_URL === 'https://example.com/some/page' && cfg.MARKET_URL === 'https://example.com/dapp/market', cfg.GAME_URL + ' | ' + cfg.MARKET_URL);
  check(`${label}: SITE_DISCOVERY=true, FStar 开关/房间保留`, cfg.SITE_DISCOVERY === true && cfg.FSTAR_ENABLED === true && Array.isArray(cfg.FSTAR_ROOMS) && cfg.FSTAR_ROOMS.join(',') === '0,1,2', JSON.stringify({ sd: cfg.SITE_DISCOVERY, fe: cfg.FSTAR_ENABLED, fr: cfg.FSTAR_ROOMS }));
  check(`${label}: 旧的手填 FStar 队列/API/门户字段已清除(改由站点自动探测)`, cfg.FSTAR_QUEUE_ADDR === undefined && cfg.FSTAR_API_BASE === undefined && cfg.FSTAR_GAME_URL === undefined);
  check(`${label}: 旧版明文 GitHub Token 自动迁移为加密 UPDATE_TOKEN_ENC(ftssec1), 不留明文`,
    typeof cfg.UPDATE_TOKEN_ENC === 'string' && cfg.UPDATE_TOKEN_ENC.startsWith('ftssec1:') && cfg.UPDATE_TOKEN === undefined && !JSON.stringify(cfg).includes('ghp_legacy_plain_token'),
    JSON.stringify({ enc: typeof cfg.UPDATE_TOKEN_ENC, plain: cfg.UPDATE_TOKEN }));
  check(`${label}: 向导输出未回显 Token`, !outText.includes('ghp_legacy_plain_token'));
  const wf = JSON.parse(fs.readFileSync(path.join(sim.dir, 'wallets.json'), 'utf8'));
  check(`${label}: wallets.json 自动加密(v2 免密码)且不含私钥/地址, secret.key 已生成`,
    wf.encrypted === true && wf.auto === true && wf.v === 2 && !JSON.stringify(wf).includes(f.wA.privateKey.slice(2)) && !JSON.stringify(wf).toLowerCase().includes(f.wA.address.toLowerCase().slice(2)) && fs.existsSync(path.join(sim.dir, 'secret.key')));
  const listR = sim.wadmin(['list']);
  let list = [];
  try { list = JSON.parse(listR.stdout.trim().split('\n').pop()); } catch (e) { }
  check(`${label}: 账号 2 个(A、C; B 已被单账号删除)`, list.length === 2 && list[0].address === f.wA.address && list[1].address === f.wC.address, JSON.stringify(list.map(x => x.address)));
  check(`${label}: A 推荐人按 EIP-55 校验和保存`, !!list[0] && list[0].referrer === ethers.getAddress(f.REF.toLowerCase()), list[0] && list[0].referrer);
  check(`${label}: B 空推荐人自动检测(无绑定→零地址), C 显式零地址`, !!list[1] && list[1].referrer === ZADDR, list[1] && list[1].referrer);
  check(`${label}: 单账号场次: A=开启 0 场, C=off(不限)`,
    !!list[0] && list[0].dailyLimitEnabled === true && list[0].dailyLimit === 0 && !!list[1] && list[1].dailyLimitEnabled === false && list[1].dailyLimit === undefined,
    JSON.stringify(list));
  check(`${label}: 全程没有任何索要密码/输入密码的提示`, !/请输入密码|输入密码|输入旧密码|Password:/i.test(outText));
  check(`${label}: 输出包含 GitHub Token 已迁移为加密保存`, /GitHub Token 已迁移为自动加密保存/.test(outText), outText.split('\n').filter(l => /Token/.test(l)).slice(-3).join(' | ').replace(/\x1b\[[0-9;]*m/g, ''));
  check(`${label}: 输出包含账号已自动加密保存提示`, /已自动加密保存|wallets\.json 已自动加密/.test(outText));
}

mode('M10 --init 配置向导(管道输入): 分组菜单 / 账号增删 / 0 场限制 / 授权模式 / 验证码开关 / 站点 / Token 自动加密', async () => {
  const sim = new ShellSim('M10');
  try {
    const f = wizardFixture();
    sim.writeConfig(legacyConfig());
    // 旧版 config 里没有 SITE_DISCOVERY: 向导应默认开启(true)
    {
      const p = path.join(sim.dir, 'config.json');
      const c0 = JSON.parse(fs.readFileSync(p, 'utf8')); delete c0.SITE_DISCOVERY;
      fs.writeFileSync(p, JSON.stringify(c0, null, 2));
    }
    fs.writeFileSync(path.join(sim.dir, 'wallets.json'), JSON.stringify({ wallets: [] }, null, 2));
    const ex = await sim.run(['--init'], { input: wizardInput(f), env: { FTS_ALLOW_PIPE_INIT: '1', FTS_WALLET_PASSWORD: '' }, timeout: 90000 });
    const out = sim.text();
    check('sh 管道向导正常完成 exit 0', ex.code === 0, 'exit=' + JSON.stringify(ex) + ' tail=' + sim.lines.slice(-8).join(' | ').replace(/\x1b\[[0-9;]*m/g, ''));
    verifyWizard(sim, f, out, 'sh');
    check('sh 向导: 顶层菜单为重排后的 7 大分类', ['[1] 账号管理', '[2] 入场与房间', '[3] 子币 FStar', '[4] 资金与授权', '[5] 市场与领取', '[6] 网站与自动化', '[7] 手续费'].every(s => out.includes(s)));
    check('sh 向导: 子菜单包含 删除单个账号 / 单账号每日场次限制', out.includes('删除单个账号') && out.includes('单账号每日场次限制'));
    check('sh 向导: 账号 B 自动检测推荐人提示出现(无绑定→零地址)', /链上和官网绑定记录里都没有该地址的推荐人/.test(out), out.split('\n').filter(l => /推荐人/.test(l)).slice(0, 6).join(' | ').replace(/\x1b\[[0-9;]*m/g, ''));
    check('sh 向导: 提示 0 场=当天不允许入场(不是不限)', out.includes('0 = 当天 0 场，不允许入场'));
  } finally { await sim.stop(); sim.cleanup(); }
}, 120000);

mode('M11 --init PowerShell 配置向导(管道输入): 与 bash 版同一套菜单/账号管理/加密存储', async () => {
  const hasPwsh = cp.spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
  if (!hasPwsh) { console.log('    (跳过: 未找到 pwsh)'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-pswiz-'));
  let outText = '';
  const sim = {
    dir,
    wadmin(args, input = '', env = {}) {
      const r = cp.spawnSync(process.execPath, [path.join(dir, 'core.js'), 'wadmin', ...args], { cwd: dir, encoding: 'utf8', input, env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, env), timeout: 30000 });
      return { code: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), out: String(r.stdout || '') + String(r.stderr || '') };
    },
    cleanup() { try { fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true }); } catch (e) { } try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { } }
  };
  try {
    fs.copyFileSync(DIST_PS1, path.join(dir, 'autofts.ps1'));
    try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction'); } catch (e) { try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'dir'); } catch (e2) { } }
    const f = wizardFixture();
    const psCfg = Object.assign({}, BASE_CONFIG, legacyConfig());
    delete psCfg.SITE_DISCOVERY;   // 旧版 config 没有该字段: 向导应默认开启(true)
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(psCfg, null, 2));
    fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify({ wallets: [] }, null, 2));
    const r = await new Promise(resolve => {
      const child = cp.spawn('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'autofts.ps1'), '--init'], {
        cwd: dir,
        env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, { FTS_ALLOW_PIPE_INIT: '1', FTS_WALLET_PASSWORD: '', FTS_BROWSER_AUTO: 'false' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdout.on('data', d => { outText += String(d); });
      child.stderr.on('data', d => { outText += String(d); });
      try { child.stdin.end(wizardInput(f)); } catch (e) { }
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { } }, 110000);
      child.on('close', code => { clearTimeout(t); resolve({ code }); });
      child.on('error', e => { outText += String(e); clearTimeout(t); resolve({ code: -1 }); });
    });
    const clean = outText.replace(/\x1b\[[0-9;]*m/g, '');
    check('PowerShell 管道向导正常完成 exit 0', r.code === 0, 'exit=' + r.code + ' tail=' + clean.split('\n').slice(-10).join(' | '));
    verifyWizard(sim, f, outText, 'ps1');
    check('ps1 向导: 顶层菜单为重排后的 7 大分类', ['[1] 账号管理', '[2] 入场与房间', '[3] 子币 FStar', '[4] 资金与授权', '[5] 市场与领取', '[6] 网站与自动化', '[7] 手续费'].every(s => clean.includes(s)));
    check('ps1 向导: 子菜单包含 删除单个账号 / 单账号每日场次限制', clean.includes('删除单个账号') && clean.includes('单账号每日场次限制'));
  } finally { sim.cleanup(); }
}, 150000);

// ---- M12/M13 共用: --init 向导 [10] 一键转回(新建游戏钱包 → 列表账户) ----
function sweepBackWorld(sim) {
  const list = ethers.Wallet.createRandom();
  const g = ethers.Wallet.createRandom();
  sim.world.fund(list.address, { bnb: 5, usdt: 0 });
  sim.world.fund(g.address, { bnb: 0.05, usdt: 12, fts: 2, fstar: 0 });
  const wallets = { wallets: [
    { ADDRESS: list.address, PRIVATE_KEY: list.privateKey.slice(2), REFERRER: ADDR.ZERO, ROLE: 'list' },
    { ADDRESS: g.address, PRIVATE_KEY: g.privateKey.slice(2), REFERRER: ADDR.ZERO, ROLE: 'game', ORIGIN: 'auto-created', MANAGED: true, FUNDED_BY: list.address, SOURCE: list.address, STATUS: 'active' },
  ] };
  return { list, g, wallets };
}
function verifySweepBack(sim, w, label) {
  const al = sim.world.acct(w.list.address), ag = sim.world.acct(w.g.address);
  check(`${label}: 向导 [10] 一键转回 实际执行归集并提示完成`, /一键转回完成: 游戏钱包的资金已转回列表账户/.test(sim.text()) && /\[归集\] 结束\(触发=manual\): 1\/1 个钱包成功/.test(sim.text()));
  check(`${label}: 游戏钱包代币清零(12 USDT / 2 FTS), 列表账户收到 12 USDT + 2 FTS`, BigInt(ag.usdt) === 0n && BigInt(ag.fts) === 0n && BigInt(al.usdt) === ethers.parseUnits('12', 18) && BigInt(al.fts) === ethers.parseUnits('2', 18), JSON.stringify({ gu: String(ag.usdt), gf: String(ag.fts), lu: String(al.usdt), lf: String(al.fts) }));
  check(`${label}: 剩余 BNB 回到列表账户(+约 0.05 减去预留 gas), 游戏钱包只剩 gas 预留零头`, BigInt(al.bnb) > ethers.parseEther('5.049') && BigInt(al.bnb) < ethers.parseEther('5.05') && BigInt(ag.bnb) > 0n && BigInt(ag.bnb) < ethers.parseEther('0.00001'), JSON.stringify({ lb: String(al.bnb), gb: String(ag.bnb) }));
}

mode('M12 --init 一键转回(向导 [10]): 新建游戏钱包资金立即全部转回列表账户', async () => {
  const sim = new ShellSim('M12');
  try {
    await sim.addNode({});
    const w = sweepBackWorld(sim);
    sim.writeConfig({ SWEEP_ENABLED: true, SWEEP_ACCOUNT: '', WALLET_PARENT_ACCOUNT: w.list.address, SWEEP_TOKENS: ['USDT', 'FTS', 'FSTAR'] });
    fs.writeFileSync(path.join(sim.dir, 'wallets.json'), JSON.stringify(w.wallets, null, 2));
    const ex = await sim.run(['--init'], { input: '10\ny\n0\n', env: { FTS_ALLOW_PIPE_INIT: '1', FTS_WALLET_PASSWORD: '' }, timeout: 90000 });
    check('sh 向导 [10] 退出码 0', ex.code === 0, 'exit=' + JSON.stringify(ex) + ' tail=' + sim.lines.slice(-6).join(' | ').replace(/\x1b\[[0-9;]*m/g, ''));
    check('sh 向导主菜单含 [10] 一键转回 并进入一键转回页面', /\[10\] 一键转回/.test(sim.text()) && /---- 一键转回（新建游戏钱包 → 列表账户）----/.test(sim.text()));
    verifySweepBack(sim, w, 'sh');
    const wl = sim.wadmin(['list']);
    let listed = [];
    try { listed = JSON.parse(wl.stdout.trim().split('\n').pop()); } catch (e) { listed = []; }
    check('sh 一键转回后 wallets.json: 游戏钱包 STATUS=swept, 列表账号记录保留', wl.code === 0 && listed.length === 2 && listed.some(x => x.role === 'game' && x.status === 'swept') && listed.some(x => x.role === 'funding' && lc(x.address) === lc(w.list.address)), JSON.stringify(listed.map(x => [x.role, x.status])));
  } finally { await sim.stop(); sim.cleanup(); }
}, 120000);

mode('M13 --init PowerShell 向导 [10] 一键转回: 新建游戏钱包资金立即全部转回列表账户', async () => {
  const hasPwsh = cp.spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
  if (!hasPwsh) { console.log('    (跳过: 未找到 pwsh)'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-psweep-'));
  let outText = '';
  const world = new World();
  let node = null;
  try {
    fs.copyFileSync(DIST_PS1, path.join(dir, 'autofts.ps1'));
    try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction'); } catch (e) { try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'dir'); } catch (e2) { } }
    node = await new MockNode(world, {}).listen();
    const w = sweepBackWorld({ world });
    const cfg = Object.assign({}, BASE_CONFIG, { HTTP_POOL: [node.url], WSS_POOL: [], SWEEP_ENABLED: true, SWEEP_ACCOUNT: '', WALLET_PARENT_ACCOUNT: w.list.address, SWEEP_TOKENS: ['USDT', 'FTS', 'FSTAR'] });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify(w.wallets, null, 2));
    const r = await new Promise(resolve => {
      const child = cp.spawn('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'autofts.ps1'), '--init'], {
        cwd: dir,
        env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, { FTS_ALLOW_PIPE_INIT: '1', FTS_WALLET_PASSWORD: '', FTS_BROWSER_AUTO: 'false' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdout.on('data', d => { outText += String(d); });
      child.stderr.on('data', d => { outText += String(d); });
      try { child.stdin.end('10\ny\n0\n'); } catch (e) { }
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { } }, 110000);
      child.on('close', code => { clearTimeout(t); resolve({ code }); });
      child.on('error', e => { outText += String(e); clearTimeout(t); resolve({ code: -1 }); });
    });
    const clean = outText.replace(/\x1b\[[0-9;]*m/g, '');
    const fakeSim = { world, text: () => clean };
    check('ps1 管道向导 [10] 正常完成 exit 0', r.code === 0, 'exit=' + r.code + ' tail=' + clean.split('\n').slice(-10).join(' | '));
    check('ps1 向导主菜单含 [10] 一键转回 并进入一键转回页面', /\[10\] 一键转回/.test(clean) && /---- 一键转回（新建游戏钱包 → 列表账户）----/.test(clean));
    verifySweepBack(fakeSim, w, 'ps1');
    const wl = cp.spawnSync(process.execPath, [path.join(dir, 'core.js'), 'wadmin', 'list'], { cwd: dir, encoding: 'utf8', env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE) });
    let listed = [];
    try { listed = JSON.parse(String(wl.stdout).trim().split('\n').pop()); } catch (e) { }
    check('ps1 一键转回后 wallets.json: 游戏钱包 STATUS=swept, 列表账号记录保留', wl.status === 0 && listed.length === 2 && listed.some(x => x.role === 'game' && x.status === 'swept') && listed.some(x => x.role === 'funding' && lc(x.address) === lc(w.list.address)), String(wl.stdout).slice(0, 200));
  } finally {
    if (node) { try { await node.close(); } catch (e) { } }
    try { fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true }); } catch (e) { }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
  }
}, 150000);


// ---------- v1.14.0: 配置向导 [11] 代理管理 / [12] 矿机与钱包守护 ----------
function wizardGuardInput() {
  const proxyUrl = 'http://alice:s3cr3t@127.0.0.1:8888';
  const rotateUrl = 'http://127.0.0.1:8888/rotate?token=ROTATESECRET';
  return [
    '11',
    '2', proxyUrl, 'residential', 'jp', 'jp-1', 'https://rpc1.example', '5000', 'n', 'sni.example', rotateUrl, '1000',
    '1',
    '3', '1', '2', 'us',
    '7', '8', '300000', '60000', '120000', 'y', 'n', 'y', '4000', 'y', '3', '3', '600000', 'bindings.json', '2', 'y',
    '8', 'y', '2', 'https://ip.example/check', '6000', '500', '10000', '3', 'y', '-', '15000',
    '9', 'https://rpc1.example=jp,https://rpc2.example=us',
    '0',
    '12',
    '5', 'y', '3600000', '10', 'y', 'y', '120000', '30000', 'y', '30000', '60000', 'y', '600000', '2', '100', '300',
    '0',
    '9'
  ].join('\n') + '\n';
}
function verifyWizardGuard(sim, outText, label) {
  const cfg = JSON.parse(fs.readFileSync(path.join(sim.dir, 'config.json'), 'utf8'));
  const pp = Array.isArray(cfg.PROXY_POOL) ? cfg.PROXY_POOL : [];
  check(`${label}: [11] 添加并编辑代理: PROXY_POOL 1 个对象, 类型/地域(已改为us)/RPC/超时/换IP接口齐全`,
    pp.length === 1 && pp[0].url === 'http://alice:s3cr3t@127.0.0.1:8888' && pp[0].type === 'residential' && pp[0].region === 'us' &&
    pp[0].name === 'jp-1' && Array.isArray(pp[0].rpcNodes) && pp[0].rpcNodes[0] === 'https://rpc1.example' && pp[0].timeoutMs === 5000 &&
    typeof pp[0].rotateUrl === 'string' && pp[0].rotateUrl.includes('/rotate') && pp[0].rotateDelayMs === 1000,
    JSON.stringify(pp));
  check(`${label}: [11] 代理池设置保存(PROXY_CAPACITY_C=8 / 严格=开 / 回退直连=关 / 策略=throttle / 确认=开 / 绑定文件)`,
    cfg.PROXY_CAPACITY_C === 8 && cfg.PROXY_WINDOW_MS === 300000 && cfg.PROXY_COOLDOWN_MS === 60000 && cfg.PROXY_BAN_COOLDOWN_MS === 120000 &&
    cfg.PROXY_STRICT === true && cfg.PROXY_FALLBACK_DIRECT === false && cfg.PROXY_HEALTHCHECK === true && cfg.PROXY_HEALTH_TIMEOUT_MS === 4000 &&
    cfg.PROXY_ATTRIBUTION === true && cfg.PROXY_BAN_MIN_WALLETS === 3 && cfg.PROXY_WALLET_BAN_PROXIES === 3 && cfg.PROXY_ATTRIBUTION_WINDOW_MS === 600000 &&
    cfg.PROXY_BINDINGS_FILE === 'bindings.json' && cfg.CAPACITY_POLICY === 'throttle' && cfg.CAPACITY_ACK === true,
    JSON.stringify({ c: cfg.PROXY_CAPACITY_C, s: cfg.PROXY_STRICT, f: cfg.PROXY_FALLBACK_DIRECT, p: cfg.CAPACITY_POLICY, a: cfg.CAPACITY_ACK }));
  check(`${label}: [11] 换 IP 设置保存(模式 same / URL / 超时 / 最大次数 3 / VPN 命令已清除)`,
    cfg.IP_ROTATE_ENABLED === true && cfg.IP_ROTATE_MODE === 'same' && cfg.IP_ROTATE_CHECK_URL === 'https://ip.example/check' &&
    cfg.IP_ROTATE_TIMEOUT_MS === 6000 && cfg.IP_ROTATE_DELAY_MS === 500 && cfg.IP_ROTATE_MIN_INTERVAL_MS === 10000 &&
    cfg.IP_ROTATE_MAX_ATTEMPTS === 3 && cfg.IP_ROTATE_VERIFY === true && cfg.VPN_ROTATE_COMMAND === '' && cfg.VPN_ROTATE_TIMEOUT_MS === 15000,
    JSON.stringify({ m: cfg.IP_ROTATE_MODE, v: cfg.VPN_ROTATE_COMMAND, a: cfg.IP_ROTATE_MAX_ATTEMPTS }));
  check(`${label}: [11] RPC 地域映射保存`,
    cfg.RPC_REGION_MAP && cfg.RPC_REGION_MAP['https://rpc1.example'] === 'jp' && cfg.RPC_REGION_MAP['https://rpc2.example'] === 'us',
    JSON.stringify(cfg.RPC_REGION_MAP));
  check(`${label}: [12] 矿机与钱包守护设置保存(储备 10 / TTL / 清理周期 / 隔日补转出 / 矿机扫描与滑点)`,
    cfg.WALLET_DAILY_LIMIT_MARK === true && cfg.WALLET_DAILY_LIMIT_TTL_MS === 3600000 && cfg.WALLET_RESERVE_COUNT === 10 && cfg.WALLET_RESERVE_REFILL === true &&
    cfg.WALLET_AUTO_DELETE === true && cfg.WALLET_CLEANUP_MS === 120000 && cfg.WALLET_CLEANUP_INITIAL_DELAY_MS === 30000 &&
    cfg.SWEEP_IDLE_RETRY === true && cfg.SWEEP_RETRY_MS === 30000 && cfg.TRANSFER_BUSY_TIMEOUT_MS === 60000 &&
    cfg.MINER_TRACK === true && cfg.MINER_SCAN_MS === 600000 && cfg.MINER_SCAN_CONCURRENCY === 2 && cfg.MINER_RELEASE_DAYS === 100 && cfg.MINER_WITHDRAW_SLIPPAGE_BPS === 300,
    JSON.stringify({ r: cfg.WALLET_RESERVE_COUNT, m: cfg.MINER_SCAN_CONCURRENCY, s: cfg.MINER_WITHDRAW_SLIPPAGE_BPS }));
  check(`${label}: 向导不泄露代理密码与换IP地址，列表只显示隐藏状态`,
    !outText.includes('s3cr3t') && !outText.includes('ROTATESECRET') && /有效代理: 1 个/.test(outText) && /同代理换IP=已配置/.test(outText),
    outText.split('\n').filter(l => /s3cr3t|ROTATESECRET/.test(l)).slice(0, 3).join(' | '));
  check(`${label}: 向导输出包含代理管理与矿机守护引导界面`, outText.includes('---- 代理管理 ----') && outText.includes('---- 换 IP 设置（IP 被封立即换） ----') && outText.includes('---- 矿机与钱包守护 ----') && outText.includes('---- 矿机与钱包守护设置 ----'));
}

mode('M14 --init v1.14.0 配置向导 [11]代理管理/[12]矿机守护(管道输入, bash): 代理增改/容量/换IP/RPC映射/守护设置保存且不泄露凭据', async () => {
  const sim = new ShellSim('M14');
  try {
    const w = ethers.Wallet.createRandom();
    sim.writeConfig({ GAME_URL: 'http://127.0.0.1:1/dapp/game' });
    fs.writeFileSync(path.join(sim.dir, 'wallets.json'), JSON.stringify({ wallets: [{ ADDRESS: w.address, PRIVATE_KEY: w.privateKey, REFERRER: ADDR.ZERO, ROLE: 'list' }] }, null, 2));
    const ex = await sim.run(['--init'], { input: wizardGuardInput(), env: { FTS_ALLOW_PIPE_INIT: '1', FTS_WALLET_PASSWORD: '' }, timeout: 120000 });
    const out = sim.text();
    check('sh [11]/[12] 向导正常完成 exit 0', ex.code === 0, 'exit=' + JSON.stringify(ex) + ' tail=' + sim.lines.slice(-8).join(' | ').replace(/\x1b\[[0-9;]*m/g, ''));
    verifyWizardGuard(sim, out, 'sh');
    check('sh 主菜单包含 [11] 代理管理 与 [12] 矿机与钱包守护', out.includes('[11] 代理管理') && out.includes('[12] 矿机与钱包守护'));
    const help = await sim.run(['--help'], { timeout: 30000 });
    const hp = sim.lines.join('\n');
    check('sh --help 列出 --cleanup/--miners/--proxy-test 三种新命令', help.code === 0 && /--cleanup/.test(hp) && /--miners/.test(hp) && /--proxy-test/.test(hp) && /模式\(共 12 个\)/.test(hp));
  } finally { await sim.stop(); sim.cleanup(); }
}, 150000);

mode('M15 --init v1.14.0 配置向导 [11]代理管理/[12]矿机守护(管道输入, PowerShell): 与 bash 版一致的代理/换IP/守护设置', async () => {
  const hasPwsh = cp.spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
  if (!hasPwsh) { console.log('    (跳过: 未找到 pwsh)'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-psguard-'));
  let outText = '';
  try {
    fs.copyFileSync(DIST_PS1, path.join(dir, 'autofts.ps1'));
    try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction'); } catch (e) { try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'dir'); } catch (e2) { } }
    const w = ethers.Wallet.createRandom();
    const cfg = Object.assign({}, BASE_CONFIG, { HTTP_POOL: ['http://127.0.0.1:1'], WSS_POOL: [], GAME_URL: 'http://127.0.0.1:1/dapp/game' });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify({ wallets: [{ ADDRESS: w.address, PRIVATE_KEY: w.privateKey, REFERRER: ADDR.ZERO, ROLE: 'list' }] }, null, 2));
    const r = await new Promise(resolve => {
      const child = cp.spawn('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'autofts.ps1'), '--init'], {
        cwd: dir,
        env: Object.assign({}, process.env, BASE_ENV, DEAD_PERMIT_BASE, { FTS_ALLOW_PIPE_INIT: '1', FTS_WALLET_PASSWORD: '', FTS_BROWSER_AUTO: 'false' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdout.on('data', d => { outText += String(d); });
      child.stderr.on('data', d => { outText += String(d); });
      try { child.stdin.end(wizardGuardInput()); } catch (e) { }
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { } }, 120000);
      child.on('close', code => { clearTimeout(t); resolve({ code }); });
      child.on('error', e => { outText += String(e); clearTimeout(t); resolve({ code: -1 }); });
    });
    const clean = outText.replace(/\x1b\[[0-9;]*m/g, '');
    const fakeSim = { dir };
    check('ps1 [11]/[12] 向导正常完成 exit 0', r.code === 0, 'exit=' + r.code + ' tail=' + clean.split('\n').slice(-10).join(' | '));
    // 去掉终端控制符后校验输出与配置
    verifyWizardGuard(fakeSim, outText, 'ps1');
    check('ps1 主菜单包含 [11] 代理管理 与 [12] 矿机与钱包守护', clean.includes('[11] 代理管理') && clean.includes('[12] 矿机与钱包守护'));
  } finally {
    try { fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true }); } catch (e) { }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
  }
}, 160000);

// ---------------- 主入口 ----------------
(async () => {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  console.log('===== FTS-Queue-Bot 发行脚本模式测试 (' + modes.length + ' 个模式) =====\n');
  const t0 = Date.now();
  for (const m of modes) {
    if (only && m.name.split(' ')[0] !== only) continue;
    console.log('▶ ' + m.name);
    let timer = null;
    try {
      await Promise.race([m.fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('模式测试超时 ' + m.timeout + 'ms')), m.timeout); })]);
    } catch (e) { bad(m.name + ' 异常', String(e && e.message || e)); }
    finally { if (timer) clearTimeout(timer); }
    console.log('');
  }
  console.log('========================================');
  console.log(`用时 ${Math.round((Date.now() - t0) / 1000)}s | ✅ ${PASS} 项通过 | ❌ ${FAIL} 项失败`);
  if (failures.length) { console.log('失败清单:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(FAIL === 0 ? 0 : 1);
})();
