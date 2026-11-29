'use strict';
/**
 * 真实链基准测试 (只读, 不需要私钥, 不花一分钱)
 *
 * 目的: 用 BSC 主网真实数据决定/校验脚本关键参数:
 *   1) 15 个默认节点的并发-延迟曲线 -> NODE_TIER_CONCURRENCY (fast/slow 闸门)
 *   2) 持续请求间隔 -> RPC_MIN_SPACING_MS 下限(429 触发点)
 *   3) 真实出块间隔 -> POLL_INTERVAL_MS 是否合理
 *   4) 真实合约 revert 文本 -> isTransientClaimRevert / isTerminalClaimSkipReason 正则是否命中
 *   5) referrerOfV2 / roomCount / roomConfigs / 市场 orders 真实读数(对齐复核)
 *
 * 用法: node test/real/bench.js [--quick]
 * 礼貌约束: 每节点总请求量控制在千级以内, 出现 429 立即退避该节点。
 */
const path = require('path');
const REPO = path.resolve(__dirname, '..', '..');
const { JsonRpcProvider, Contract, id, formatUnits, Wallet, Interface } = require(path.join(REPO, 'node_modules', 'ethers'));

const QUICK = process.argv.includes('--quick');
const CHAIN = 56;
const QUEUE = '0xe2E751cF79A5Ce03fED12Abf15acFA7383E296bF';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const MARKET = '0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075';

// 与 core.js v1.8.6 默认池一致
const POOL = [
  ['https://bsc-dataseed3.bnbchain.org', 'fast'],
  ['https://bsc-dataseed4.bnbchain.org', 'fast'],
  ['https://bsc-dataseed.bnbchain.org', 'fast'],
  ['https://bsc-dataseed1.bnbchain.org', 'fast'],
  ['https://bsc-dataseed2.bnbchain.org', 'fast'],
  ['https://bsc-rpc.publicnode.com', 'slow'],
  ['https://bsc.publicnode.com', 'slow'],
  ['https://rpc-bsc.48.club', 'slow'],
  ['https://bsc-dataseed2.defibit.io', 'fast'],
  ['https://bsc-dataseed3.defibit.io', 'fast'],
  ['https://bsc-dataseed3.ninicoin.io', 'fast'],
  ['https://bsc-dataseed2.ninicoin.io', 'fast'],
  ['https://bsc-mainnet.public.blastapi.io', 'slow'],
  ['https://bsc.rpc.blxrbdn.com', 'slow'],
  ['https://56.rpc.thirdweb.com', 'slow']
];

const QUEUE_ABI = [
  'function currentRound(uint8 room) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function referrerOfV2(address) view returns (address)',
  'function roomCount() view returns (uint8)'
];
const MARKET_ABI = [
  'function nextOrderId() view returns (uint256)',
  'function orders(uint256 orderId) view returns (address seller, uint256 ftsAmount, uint256 totalPriceU, uint256 createdAt, uint8 status, uint256 feeBps)'
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const p95 = arr => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * 0.95))] : -1; };
const p50 = arr => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : -1; };

// 带并发的请求批: 返回 {lats, errs, rateLimited}
async function burst(provider, mkCall, total, conc) {
  const lats = [], errs = [];
  let rateLimited = 0, idx = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (idx < total) {
      const i = idx++;
      const t0 = Date.now();
      try { await mkCall(provider, i); lats.push(Date.now() - t0); }
      catch (e) {
        const s = String(e.shortMessage || e.message || e);
        errs.push(s.slice(0, 90));
        if (/429|too many|rate limit/i.test(s)) rateLimited++;
      }
    }
  }));
  return { lats, errs, rateLimited };
}

(async () => {
  console.log('===== 1. 真实合约读数复核 (via 首个可用节点) =====');
  let base = null;
  for (const [u] of POOL) {
    try {
      const p = new JsonRpcProvider(u, CHAIN, { staticNetwork: true });
      await Promise.race([p.getBlockNumber(), sleep(6000).then(() => Promise.reject(new Error('t/o')))]);
      base = { url: u, p }; break;
    } catch (e) { }
  }
  if (!base) { console.log('❌ 无可用节点, 退出'); process.exit(2); }
  console.log('基准节点:', base.url);
  const q = new Contract(QUEUE, QUEUE_ABI, base.p);
  const rc0 = await q.roomConfigs(0);
  const cur0 = Number(await q.currentRound(0));
  console.log(`roomCount=${Number(await q.roomCount())} currentRound(0)=${cur0}`);
  console.log(`room0: ticket=${formatUnits(rc0.ticketPrice, 18)}U cap=${rc0.maxCapacity} winners=${rc0.winnerCount} enabled=${rc0.enabled} daily=${rc0.todayRounds}/${rc0.dailyRoundLimit}`);
  const randAddr = Wallet.createRandom().address;
  console.log('referrerOfV2(随机新地址) =', await q.referrerOfV2(randAddr), '(应为零地址, 证明 ABI 修复对真实合约有效)');

  console.log('\n===== 2. 真实 revert 文本 vs 脚本分类正则 =====');
  const TRANSIENT = /not refunding|vrf pending|not drawn|please wait|try again|still open|not settled|not ended|not complete|round not|insufficient funds|insufficient balance|not enough|too early|not ready|window|gas too low|underpriced/i;
  const TERMINAL = /already claimed|already refunded|already paid|already received|not in round|not\s+(?:a\s+|the\s+)?winner|not eligible|no refund|nothing to claim|已经领|已领取|没有可领/i;
  const qFull = new Contract(QUEUE, [...QUEUE_ABI,
    'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
    'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)'], base.p);
  const cases = [
    ['claimRefundAndAirdrop(未参与的历史轮)', () => qFull.claimRefundAndAirdrop.staticCall(0, Math.max(1, cur0 - 2), { from: randAddr })],
    ['claimWin(非中奖者)', () => qFull.claimWin.staticCall(0, Math.max(1, cur0 - 2), 0, { from: randAddr })]
  ];
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ${name}: 意外成功?!`); }
    catch (e) {
      const txt = String(e.reason || e.shortMessage || e.message || '');
      const dataTxt = e.data ? String(e.data).slice(0, 20) : '无data';
      console.log(`  ${name}:`);
      console.log(`    真实revert文本: ${txt.slice(0, 110)} (data: ${dataTxt})`);
      console.log(`    -> TRANSIENT命中=${TRANSIENT.test(txt)} TERMINAL命中=${TERMINAL.test(txt)} (期望: 非参与者应命中 TERMINAL "not in round"类, 不被误标)`);
    }
  }

  console.log('\n===== 3. 出块间隔实测 (45s 采样) =====');
  {
    const stamps = [];
    let last = -1;
    const t0 = Date.now();
    while (Date.now() - t0 < (QUICK ? 20000 : 45000)) {
      try {
        const b = await base.p.getBlock('latest');
        if (b && Number(b.number) !== last) {
          if (last !== -1) stamps.push({ dt: Date.now() - t0, num: Number(b.number), ts: Number(b.timestamp) });
          last = Number(b.number);
        }
      } catch (e) { }
      await sleep(400);
    }
    if (stamps.length > 2) {
      const gaps = stamps.slice(1).map((s, i) => s.num - stamps[i].num === 1 ? s.dt - stamps[i].dt : null).filter(Boolean);
      const tsGaps = stamps.slice(1).map((s, i) => (s.ts - stamps[i].ts) * 1000).filter(g => g > 0 && g < 60000);
      console.log(`  观测块数: ${stamps.length + 1} | 客户端见块间隔 p50=${p50(gaps)}ms | 链上 timestamp 间隔 p50=${p50(tsGaps)}ms`);
      console.log(`  -> POLL_INTERVAL_MS=1500 意味着最多落后 ${Math.max(1, Math.round(1500 / Math.max(1, p50(tsGaps) || 750)))} 个块`);
    } else console.log('  采样不足');
  }

  console.log('\n===== 4. 节点并发-延迟曲线 (真实 eth_call 混合负载) =====');
  const LEVELS = QUICK ? [4, 8, 12, 16] : [4, 8, 12, 14, 16, 20];
  const PER = QUICK ? 24 : 60;
  const results = [];
  for (const [url, tier] of POOL) {
    const p = new JsonRpcProvider(url, CHAIN, { staticNetwork: true });
    const row = { url: url.replace('https://', ''), tier, levels: {}, dead: false, rl: 0 };
    // 连通
    try { await Promise.race([p.getBlockNumber(), sleep(6000).then(() => Promise.reject(new Error('t/o')))]); }
    catch (e) { row.dead = true; results.push(row); console.log(`  ❌ ${row.url}: 不可用 (${String(e.message).slice(0, 40)})`); try { p.destroy(); } catch (e2) { } continue; }
    const mkCall = (prov, i) => {
      const c = new Contract(QUEUE, QUEUE_ABI, prov);
      const m = new Contract(MARKET, MARKET_ABI, prov);
      switch (i % 5) {
        case 0: return c.currentRound(0);
        case 1: return c.roomConfigs(i % 3);
        case 2: return c.roundInfo(0, Math.max(1, cur0 - (i % 5)));
        case 3: return m.nextOrderId();
        default: return c.referrerOfV2(randAddr);
      }
    };
    let line = `  ${row.url.padEnd(34)} [${tier}]`;
    for (const L of LEVELS) {
      const r = await burst(p, mkCall, PER, L);
      row.rl += r.rateLimited;
      row.levels[L] = { p50: p50(r.lats), p95: p95(r.lats), err: r.errs.length, rl: r.rateLimited };
      line += ` c${L}:${p95(r.lats)}ms${r.errs.length ? '(e' + r.errs.length + ')' : ''}${r.rateLimited ? '(429!)' : ''}`;
      if (r.rateLimited) break;   // 已被限流, 停止加压
      await sleep(300);
    }
    console.log(line);
    results.push(row);
    try { p.destroy(); } catch (e) { }
    await sleep(500);
  }

  console.log('\n===== 5. 拐点分析 (p95 相对 c4 的恶化倍数) =====');
  for (const r of results) {
    if (r.dead) continue;
    const b = r.levels[4] && r.levels[4].p95 > 0 ? r.levels[4].p95 : 1;
    let knee = null;
    for (const L of LEVELS) {
      const v = r.levels[L];
      if (!v) break;
      if (v.rl > 0 || v.p95 > Math.max(b * 3, b + 1500)) { knee = L; break; }
    }
    const suggest = knee ? Math.max(4, knee - 2) : LEVELS[LEVELS.length - 1];
    console.log(`  ${r.url.padEnd(34)} [${r.tier}] 拐点=${knee || '>' + LEVELS[LEVELS.length - 1]} 建议闸门<=${suggest} 429次数=${r.rl}`);
  }

  console.log('\n===== 6. 持续请求间隔 vs 429 (取 2 个代表节点) =====');
  for (const url of ['https://bsc-rpc.publicnode.com', 'https://bsc-mainnet.public.blastapi.io']) {
    const p = new JsonRpcProvider(url, CHAIN, { staticNetwork: true });
    const c = new Contract(QUEUE, QUEUE_ABI, p);
    for (const gap of QUICK ? [20, 40] : [10, 20, 40]) {
      let n = 0, rl = 0, err = 0;
      const tEnd = Date.now() + 4000;
      const lats = [];
      while (Date.now() < tEnd) {
        const t0 = Date.now();
        try { await c.currentRound(0); lats.push(Date.now() - t0); n++; }
        catch (e) { err++; if (/429|too many|rate limit/i.test(String(e.shortMessage || e.message))) rl++; }
        const wait = gap - (Date.now() - t0);
        if (wait > 0) await sleep(wait);
      }
      console.log(`  ${url.replace('https://', '')} 间隔${gap}ms: ${n} 请求/4s (≈${Math.round(n / 4)}/s) p95=${p95(lats)}ms 错误=${err} 429=${rl}`);
      if (rl > 0) { console.log('    -> 已触发限流, 停止更密集测试, 冷却 10s'); await sleep(10000); break; }
      await sleep(2000);
    }
    try { p.destroy(); } catch (e) { }
  }

  console.log('\n===== 完成 =====');
  process.exit(0);
})().catch(e => { console.error('BENCH FATAL:', e); process.exit(1); });
