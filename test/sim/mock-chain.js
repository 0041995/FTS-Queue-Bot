'use strict';
/**
 * 模拟 BSC 链节点 (JSON-RPC over HTTP + WebSocket)
 *
 * 为 FTS-Queue-Bot 提供端到端仿真环境：实现 core.js 用到的全部 RPC 方法，
 * 内置 Fatris 合约族的状态机（队列/USDT/矿机金库/市场/DEX pair），支持:
 *   - 按函数级的业务 revert（已满/已领取/未结算/非中奖者/授权不足…）
 *   - 故障注入 profile: 半残节点(队列 eth_call 不支持) / 429 限流 / 黑洞超时 / 丢交易
 *   - 并发在飞计数(验证每节点闸门) 与交易流水(验证发了什么交易)
 *   - 区块推进 + WS newHeads 推送
 *
 * 合约地址使用与官网一致的真实地址（core 默认值即指向它们）。
 */
const http = require('http');
const { WebSocketServer } = require('ws');
const { Interface, AbiCoder, Wallet, Transaction, id, formatUnits, parseUnits, parseEther, getAddress } = require('ethers');

// ---------- 与官网/ core.js 一致的地址 ----------
const ADDR = {
  QUEUE: '0xe2E751cF79A5Ce03fED12Abf15acFA7383E296bF',
  USDT: '0x55d398326f99059fF775485246999027B3197955',
  LEGACY_QUEUE: '0x94DbcCFC460FA428755F0392ff282B83696B277d',
  MINING_V8: '0xeC388916991332C71548E9911A73802f0F459EC5',
  LEGACY_MINING: '0xa710e7e87efc10dc4d9d22dc6446c66f0897d868',
  MARKET: '0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075',
  PAIR: '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3',
  TOKEN: '0xe27023ef180541ce8dce4f507c7914b1f59fd96c',
  ZERO: '0x0000000000000000000000000000000000000000'
};

const QUEUE_ABI = [
  'function currentRound(uint8 room) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function enterQueue(uint8 room, address referrer)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
  'function claimRefundOnly(uint8 room, uint256 roundIndex)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)',
  'function formLP(uint8 room)',
  'function pendingQuotaUsd(address) view returns (uint256)',
  'function quotaMigrated(address) view returns (bool)',
  'function roomCount() view returns (uint8)',
  'function referrerOfV2(address) view returns (address)'
];
const USDT_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
];
const MINING_V8_ABI = [
  'function pendingOf(address) view returns (uint256)',
  'function trancheCount(address) view returns (uint256)',
  'function claim() returns (uint256)'
];
const MINING_LEGACY_ABI = [
  'function pendingReward(address) view returns (uint256)',
  'function claim() returns (uint256)'
];
const MARKET_ABI = [
  'function fts() view returns (address)',
  'function usdt() view returns (address)',
  'function pair() view returns (address)',
  'function poolPrice() view returns (uint256)',
  'function nextOrderId() view returns (uint256)',
  'function orders(uint256) view returns (address seller, uint256 ftsAmount, uint256 totalPriceU, uint256 createdAt, uint8 status, uint256 feeBps)',
  'function fillOrder(uint256 orderId)',
  'function createOrder(uint256 ftsAmount, uint256 totalPriceU) returns (uint256)',
  'function cancelOrder(uint256 orderId)'
];
const PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)'
];

const IF = {
  queue: new Interface(QUEUE_ABI),
  usdt: new Interface(USDT_ABI),
  miningV8: new Interface(MINING_V8_ABI),
  miningLegacy: new Interface(MINING_LEGACY_ABI),
  market: new Interface(MARKET_ABI),
  pair: new Interface(PAIR_ABI)
};
const coder = AbiCoder.defaultAbiCoder();
const lc = a => String(a).toLowerCase();
const hex = n => '0x' + BigInt(n).toString(16);
const revertData = msg => '0x08c379a0' + coder.encode(['string'], [msg]).slice(2);

// 假字节码: 把接口全部 selector 拼进去，让 probe.js 的"字节码含 selector"探测能命中
const fakeCode = iface => '0x60806040' + iface.fragments.filter(f => f.type === 'function').map(f => f.selector.slice(2)).join('');
const CODE = {
  [lc(ADDR.QUEUE)]: fakeCode(IF.queue),
  [lc(ADDR.LEGACY_QUEUE)]: fakeCode(IF.queue),
  [lc(ADDR.USDT)]: fakeCode(IF.usdt),
  [lc(ADDR.MINING_V8)]: fakeCode(IF.miningV8),
  [lc(ADDR.LEGACY_MINING)]: fakeCode(IF.miningLegacy),
  [lc(ADDR.MARKET)]: fakeCode(IF.market),
  [lc(ADDR.PAIR)]: fakeCode(IF.pair),
  [lc(ADDR.TOKEN)]: fakeCode(IF.usdt)
};

// ---------- 世界状态 ----------
class World {
  constructor() {
    this.height = 47000000;
    this.timestamp = Math.floor(Date.now() / 1000);
    this.accounts = new Map();   // lc addr -> {bnb, usdt, fts, nonce, unmined: Map<nonce,hash>}
    this.allowance = new Map();  // owner|spender -> BigInt
    this.rooms = {
      0: { ticket: parseUnits('10', 18), cap: 100n, winners: 2n, airdrop: parseUnits('0.06', 18), threshold: parseUnits('100', 18), enabled: true, dailyLimit: 100, todayRounds: 10 },
      1: { ticket: parseUnits('50', 18), cap: 100n, winners: 2n, airdrop: parseUnits('0.3', 18), threshold: parseUnits('100', 18), enabled: true, dailyLimit: 4, todayRounds: 1 },
      2: { ticket: parseUnits('100', 18), cap: 100n, winners: 2n, airdrop: parseUnits('0.6', 18), threshold: parseUnits('200', 18), enabled: true, dailyLimit: 0, todayRounds: 0 }
    };
    this.currentRound = { 0: 0, 1: 0, 2: 0 };          // room -> rId (0=尚无轮次)
    this.rounds = new Map();                            // 'room:r' -> {count, state, startTime, deadline, winners[]}
    this.joined = new Set();                            // 'addr:room:r'
    this.claimed = new Set();                           // 'addr:room:r'
    this.quota = new Map();                             // 新队列额度 lc addr -> BigInt
    this.legacyQuota = new Map();                       // 老队列额度
    this.referrers = new Map();                         // lc addr -> referrer
    this.miningPending = new Map();                     // v8 金库可领 FTS
    this.legacyMiningPending = new Map();               // 老金库可领 FTS(无记录 = revert)
    this.transientClaims = new Set();                   // 'room:r' 强制 "please wait"(可恢复 revert)
    this.orders = new Map();                            // id -> {seller, ftsAmount, totalPriceU, createdAt, status, feeBps}
    this.nextOrderId = 1;
    this.pair = { r0: parseUnits('100000', 18), r1: parseUnits('46635', 18), token0: ADDR.TOKEN }; // FTS/USDT 价 ≈ 0.4664
    this.machines = new Set();                          // 组过矿机的地址
    this.txs = new Map();                               // hash -> {receipt, from, to, fn, args, value}
    this.dropNextSend = false;                          // 丢下一笔广播(制造 nonce 断档)
    this.stats = { sends: [], bySelector: {}, calls: 0, estimate: 0, roundInfoCalls: [], fnCalls: {} };
    this.wsSubs = new Set();
  }
  acct(addr) {
    const k = lc(addr);
    if (!this.accounts.has(k)) this.accounts.set(k, { bnb: 0n, usdt: 0n, fts: 0n, nonce: 0, unmined: new Map() });
    return this.accounts.get(k);
  }
  fund(addr, { bnb, usdt, fts }) {
    const a = this.acct(addr);
    if (bnb !== undefined) a.bnb = typeof bnb === 'bigint' ? bnb : parseEther(String(bnb));
    if (usdt !== undefined) a.usdt = typeof usdt === 'bigint' ? usdt : parseUnits(String(usdt), 18);
    if (fts !== undefined) a.fts = typeof fts === 'bigint' ? fts : parseUnits(String(fts), 18);
  }
  setAllowance(owner, spender, amt) { this.allowance.set(lc(owner) + '|' + lc(spender), amt); }
  getAllowance(owner, spender) { return this.allowance.get(lc(owner) + '|' + lc(spender)) || 0n; }
  // 开一轮新 round(state 0=进行中)
  openRound(room, { count = 0, startTime = null } = {}) {
    const r = ++this.currentRound[room];
    this.rounds.set(room + ':' + r, {
      count: BigInt(count), state: 0,
      startTime: BigInt(startTime !== null ? startTime : Math.floor(Date.now() / 1000) - 5),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 172800), winners: []
    });
    return r;
  }
  round(room, r) { return this.rounds.get(room + ':' + r); }
  settle(room, r, { winners = [], state = 2 } = {}) {
    const rd = this.round(room, r);
    if (!rd) throw new Error('round 不存在: ' + room + ':' + r);
    rd.state = state; rd.winners = winners.map(lc);
  }
  advance(n = 1) {
    this.height += n; this.timestamp += n * 3;
    const blk = { number: hex(this.height), hash: id('blk' + this.height), parentHash: id('blk' + (this.height - 1)), timestamp: hex(this.timestamp) };
    for (const sub of this.wsSubs) { try { sub(blk); } catch (e) { } }
  }
  addOrder(seller, fts, totalU, status = 1) {
    const oid = this.nextOrderId++;
    this.orders.set(oid, { seller: lc(seller), ftsAmount: parseUnits(String(fts), 18), totalPriceU: parseUnits(String(totalU), 18), createdAt: BigInt(this.timestamp), status, feeBps: 100n });
    return oid;
  }
  pendingNonce(addr) { const a = this.acct(addr); return a.nonce + a.unmined.size; }

  // ---------- 合约调用模拟: 返回 {ok, result?} 或 {ok:false, reason, data?} ----------
  simulate(to, data, from, value, apply) {
    to = lc(to);
    const fail = reason => ({ ok: false, reason, data: revertData(reason) });
    const okR = result => ({ ok: true, result: result === undefined ? '0x' : result });
    // 函数级调用计数(场景断言用, 如"终态短路后 claimRefundOnly 零调用")
    try {
      const pf = this.parseTxAny(to, data);
      if (pf) this.stats.fnCalls[pf.name] = (this.stats.fnCalls[pf.name] || 0) + 1;
    } catch (e) { }
    // 原生 BNB 转账(nonce 自愈的 0 值自转 / 灵活决策匀 gas): 无 data，不走合约逻辑
    if (!data || data === '0x') {
      const amt = BigInt(value || 0);
      if (apply && amt > 0n) {
        const src = this.acct(from), dst = this.acct(to);
        if (src.bnb < amt) return fail('insufficient funds for gas * price + value');
        src.bnb -= amt; dst.bnb += amt;
      }
      return okR('0x');
    }
    let parsed = null, iface = null;
    const tryParse = (i) => { try { return i.parseTransaction({ data, value: value || 0n }); } catch (e) { return null; } };
    if (to === lc(ADDR.USDT) || to === lc(ADDR.TOKEN)) {
      iface = IF.usdt; parsed = tryParse(iface);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'decimals') return okR(coder.encode(['uint8'], [18]));
      if (fn === 'symbol') return okR(coder.encode(['string'], [to === lc(ADDR.TOKEN) ? 'FTS' : 'Tether USD']));
      if (fn === 'balanceOf') {
        const a = this.acct(args[0]);
        return okR(coder.encode(['uint256'], [to === lc(ADDR.TOKEN) ? a.fts : a.usdt]));
      }
      if (fn === 'allowance') return okR(coder.encode(['uint256'], [this.getAllowance(args[0], args[1])]));
      if (fn === 'approve') {
        if (apply) this.setAllowance(from, args[0], BigInt(args[1]));
        return okR(coder.encode(['bool'], [true]));
      }
      if (fn === 'transfer') {
        const amt = BigInt(args[1]); const src = this.acct(from); const dst = this.acct(args[0]);
        const bal = to === lc(ADDR.TOKEN) ? src.fts : src.usdt;
        if (bal < amt) return fail('transfer amount exceeds balance');
        if (apply) {
          if (to === lc(ADDR.TOKEN)) { src.fts -= amt; dst.fts += amt; }
          else { src.usdt -= amt; dst.usdt += amt; }
        }
        return okR(coder.encode(['bool'], [true]));
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.QUEUE) || to === lc(ADDR.LEGACY_QUEUE)) {
      const legacy = to === lc(ADDR.LEGACY_QUEUE);
      iface = IF.queue; parsed = tryParse(iface);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'roomCount') return okR(coder.encode(['uint8'], [4]));
      if (fn === 'roomConfigs') {
        const room = Number(args[0]); const rc = this.rooms[room];
        if (!rc) return fail('room not configured');
        return okR(coder.encode(
          ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'uint16', 'uint16', 'uint32'],
          [rc.ticket, rc.cap, rc.winners, rc.airdrop, rc.threshold, rc.enabled, rc.dailyLimit, rc.todayRounds, 20261129]
        ));
      }
      if (fn === 'currentRound') return okR(coder.encode(['uint256'], [BigInt(this.currentRound[Number(args[0])] || 0)]));
      if (fn === 'roundInfo') {
        this.stats.roundInfoCalls.push(Number(args[0]) + ':' + Number(args[1]));
        const rd = this.round(Number(args[0]), Number(args[1]));
        if (!rd) return { ok: false, reason: 'ARRAY_RANGE_ERROR' };   // 无 revert data(与真实合约一致)
        return okR(coder.encode(['uint256', 'uint256', 'uint8', 'uint256', 'address[]'],
          [rd.count, rd.startTime, rd.state, rd.deadline, rd.winners.map(w => w.length === 42 ? w : ADDR.ZERO)]));
      }
      if (fn === 'referrerOfV2') return okR(coder.encode(['address'], [this.referrers.get(lc(args[0])) || ADDR.ZERO]));
      if (fn === 'quotaMigrated') return okR(coder.encode(['bool'], [false]));
      if (fn === 'pendingQuotaUsd') {
        const m = legacy ? this.legacyQuota : this.quota;
        return okR(coder.encode(['uint256'], [m.get(lc(args[0])) || 0n]));
      }
      if (fn === 'enterQueue') {
        const room = Number(args[0]); const rc = this.rooms[room];
        if (!rc) return fail('room not configured');
        if (!rc.enabled) return fail('Queue: room disabled');
        const r = this.currentRound[room]; const rd = this.round(room, r);
        if (!rd || rd.state !== 0) return fail('Queue: round not open');
        if (rd.count >= rc.cap) return fail('Queue: full');
        if (rc.dailyLimit > 0 && rc.todayRounds >= rc.dailyLimit) return fail('Queue: daily round limit');
        const jk = lc(from) + ':' + room + ':' + r;
        if (this.joined.has(jk)) return fail('Queue: already joined');
        if (this.getAllowance(from, to) < rc.ticket) return fail('ERC20: insufficient allowance');
        if (this.acct(from).usdt < rc.ticket) return fail('ERC20: transfer amount exceeds balance');
        if (apply) {
          this.acct(from).usdt -= rc.ticket;
          this.joined.add(jk); rd.count++;
        }
        return okR();
      }
      if (fn === 'claimRefundAndAirdrop' || fn === 'claimRefundOnly') {
        const room = Number(args[0]), r = Number(args[1]);
        const rd = this.round(room, r);
        if (!rd) return fail('Queue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!this.joined.has(ck)) return fail('Queue: not in round');
        if (this.claimed.has(ck)) return fail('Queue: already claimed');
        if (this.transientClaims.has(room + ':' + r)) return fail('Queue: please wait');
        if (rd.winners.includes(lc(from))) return fail('Queue: not eligible');
        if (fn === 'claimRefundAndAirdrop' && rd.state === 3) return fail('Queue: not refunding');
        if (rd.state === 0) return fail('Queue: not settled');
        if (apply) {
          this.claimed.add(ck);
          const rc = this.rooms[room];
          this.acct(from).usdt += rc.ticket;                 // 退本金
          this.acct(from).fts += rc.airdrop;                 // 空投(按U计, 简化为FTS数量)
        }
        return okR();
      }
      if (fn === 'claimWin') {
        const room = Number(args[0]), r = Number(args[1]);
        const rd = this.round(room, r);
        if (!rd) return fail('Queue: not in round');
        const ck = lc(from) + ':' + room + ':' + r;
        if (!rd.winners.includes(lc(from))) return fail('Queue: not winner');
        if (this.claimed.has(ck)) return fail('Queue: already claimed');
        if (this.transientClaims.has(room + ':' + r)) return fail('Queue: please wait');
        if (rd.state !== 2) return fail('Queue: not settled');
        if (apply) {
          this.claimed.add(ck);
          const m = legacy ? this.legacyQuota : this.quota;
          m.set(lc(from), (m.get(lc(from)) || 0n) + this.rooms[room].ticket);
        }
        return okR();
      }
      if (fn === 'formLP') {
        const room = Number(args[0]); const rc = this.rooms[room];
        if (!rc) return fail('room not configured');
        const m = legacy ? this.legacyQuota : this.quota;
        const q = m.get(lc(from)) || 0n;
        if (q < rc.threshold) return fail('quota insufficient');
        const pay = legacy ? parseUnits('100', 18) : q;
        if (this.getAllowance(from, to) < pay) return fail('ERC20: insufficient allowance');
        if (this.acct(from).usdt < pay) return fail('ERC20: transfer amount exceeds balance');
        if (apply) {
          this.acct(from).usdt -= pay;
          m.set(lc(from), q - pay);
          this.machines.add(lc(from));
        }
        return okR();
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.MINING_V8)) {
      parsed = tryParse(IF.miningV8);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'pendingOf') return okR(coder.encode(['uint256'], [this.miningPending.get(lc(parsed.args[0])) || 0n]));
      if (parsed.name === 'trancheCount') return okR(coder.encode(['uint256'], [0n]));
      if (parsed.name === 'claim') {
        const p = this.miningPending.get(lc(from)) || 0n;
        if (p <= 0n) return fail('nothing to claim');
        if (apply) { this.miningPending.set(lc(from), 0n); this.acct(from).fts += p; }
        return okR(coder.encode(['uint256'], [p]));
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.LEGACY_MINING)) {
      parsed = tryParse(IF.miningLegacy);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'pendingReward') {
        if (!this.legacyMiningPending.has(lc(parsed.args[0]))) return { ok: false, reason: 'no machine' }; // 无data revert(与真链一致)
        return okR(coder.encode(['uint256'], [this.legacyMiningPending.get(lc(parsed.args[0]))]));
      }
      if (parsed.name === 'claim') {
        const p = this.legacyMiningPending.get(lc(from)) || 0n;
        if (p <= 0n) return fail('nothing to claim');
        if (apply) { this.legacyMiningPending.set(lc(from), 0n); this.acct(from).fts += p; }
        return okR(coder.encode(['uint256'], [p]));
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.MARKET)) {
      parsed = tryParse(IF.market);
      if (!parsed) return fail('unknown selector');
      const fn = parsed.name, args = parsed.args;
      if (fn === 'fts') return okR(coder.encode(['address'], [ADDR.TOKEN]));
      if (fn === 'usdt') return okR(coder.encode(['address'], [ADDR.USDT]));
      if (fn === 'pair') return okR(coder.encode(['address'], [ADDR.PAIR]));
      if (fn === 'poolPrice') return okR(coder.encode(['uint256'], [parseUnits('0.4664', 18)]));
      if (fn === 'nextOrderId') return okR(coder.encode(['uint256'], [BigInt(this.nextOrderId)]));
      if (fn === 'orders') {
        const o = this.orders.get(Number(args[0]));
        if (!o) return okR(coder.encode(['address', 'uint256', 'uint256', 'uint256', 'uint8', 'uint256'], [ADDR.ZERO, 0n, 0n, 0n, 0, 0n]));
        return okR(coder.encode(['address', 'uint256', 'uint256', 'uint256', 'uint8', 'uint256'],
          [o.seller.length === 42 ? o.seller : ADDR.ZERO, o.ftsAmount, o.totalPriceU, o.createdAt, o.status, o.feeBps]));
      }
      if (fn === 'fillOrder') {
        const o = this.orders.get(Number(args[0]));
        if (!o || o.status !== 1) return fail('order not active');
        if (o.seller === lc(from)) return fail('cannot fill own order');
        if (this.acct(from).usdt < o.totalPriceU) return fail('insufficient balance');
        if (apply) {
          this.acct(from).usdt -= o.totalPriceU; this.acct(from).fts += o.ftsAmount;
          this.acct(o.seller).usdt += o.totalPriceU;
          o.status = 2;
        }
        return okR();
      }
      if (fn === 'createOrder') {
        if (apply) this.addOrder(from, Number(formatUnits(args[0], 18)), Number(formatUnits(args[1], 18)), 1);
        return okR(coder.encode(['uint256'], [BigInt(this.nextOrderId)]));
      }
      if (fn === 'cancelOrder') {
        const o = this.orders.get(Number(args[0]));
        if (!o || o.seller !== lc(from) || o.status !== 1) return fail('not your active order');
        if (apply) o.status = 3;
        return okR();
      }
      return fail('unknown fn');
    }
    if (to === lc(ADDR.PAIR)) {
      parsed = tryParse(IF.pair);
      if (!parsed) return fail('unknown selector');
      if (parsed.name === 'getReserves') return okR(coder.encode(['uint112', 'uint112', 'uint32'], [this.pair.r0, this.pair.r1, BigInt(this.timestamp)]));
      if (parsed.name === 'token0') return okR(coder.encode(['address'], [this.pair.token0]));
      if (parsed.name === 'token1') return okR(coder.encode(['address'], [this.pair.token0 === ADDR.TOKEN ? ADDR.USDT : ADDR.TOKEN]));
      return fail('unknown fn');
    }
    return fail('no such contract');
  }

  // ---------- 交易上链 ----------
  sendRaw(raw, nodeStats) {
    const tx = Transaction.from(raw);
    const from = tx.from;
    const a = this.acct(from);
    if (tx.nonce < a.nonce) { const e = new Error('nonce too low: address ' + from + ', tx: ' + tx.nonce + ' state: ' + a.nonce); e.code = 'NONCE_EXPIRED'; throw e; }
    const sim = this.simulate(tx.to, tx.data, from, tx.value, false);
    if (!sim.ok) { const e = new Error('execution reverted: ' + sim.reason); e.code = 'CALL_EXCEPTION'; e.data = sim.data; throw e; }
    const hash = tx.hash;
    if (this.dropNextSend) {
      // 模拟"广播成功但被 mempool 丢弃": 返回 hash、pending nonce +1、永远没有 receipt
      this.dropNextSend = false;
      a.unmined.set(tx.nonce, hash);
      this.txs.set(hash, { dropped: true, from, to: tx.to, fn: '?', value: tx.value });
      return hash;
    }
    // 即时打包: 应用到世界状态并推进一个区块
    this.simulate(tx.to, tx.data, from, tx.value, true);
    a.nonce = tx.nonce + 1;
    // 清掉同 nonce 的 dropped 记录(被替换)
    if (a.unmined.has(tx.nonce)) a.unmined.delete(tx.nonce);
    this.height += 1; this.timestamp += 3;
    let fnName = 'transfer-native', args = [];
    try { const p = this.parseTxAny(tx.to, tx.data); if (p) { fnName = p.name; args = [...p.args].map(String); } } catch (e) { }
    this.stats.sends.push({ hash, from: lc(from), to: lc(tx.to), fn: fnName, args, value: tx.value.toString(), height: this.height });
    this.stats.bySelector[fnName] = (this.stats.bySelector[fnName] || 0) + 1;
    this.txs.set(hash, {
      from, to: tx.to, fn: fnName,
      receipt: {
        status: '0x1', blockNumber: hex(this.height), blockHash: id('blk' + this.height),
        transactionHash: hash, transactionIndex: '0x0', from: tx.from, to: tx.to,
        contractAddress: null, gasUsed: hex(tx.gasLimit / 2n), cumulativeGasUsed: hex(tx.gasLimit / 2n),
        effectiveGasPrice: hex(tx.gasPrice || 0n), logsBloom: '0x' + '00'.repeat(256), logs: [], type: '0x0',
        root: undefined
      }
    });
    // WS 推块(交易确认驱动 tx.wait)
    const blk = { number: hex(this.height), hash: id('blk' + this.height), parentHash: id('blk' + (this.height - 1)), timestamp: hex(this.timestamp) };
    for (const sub of this.wsSubs) { try { sub(blk); } catch (e) { } }
    return hash;
  }
  parseTxAny(to, data) {
    for (const i of Object.values(IF)) { try { const p = i.parseTransaction({ data, value: 0n }); if (p) return p; } catch (e) { } }
    return null;
  }
  receipt(hash) { const t = this.txs.get(hash); return t && t.receipt ? t.receipt : null; }
}

// ---------- RPC 分发 ----------
function makeDispatcher(world, node) {
  return async function dispatch(req) {
    const { method, params = [] } = req;
    node.stats.requests++;
    // 故障注入
    if (node.profile === 'http429') {
      // HTTP 层 429: ethers v6 会内部静默重试, 引擎侧表现为 TIMEOUT -> 走 isNetworkErr 冷却路径
      return { __http: 429, error: { code: -32005, message: 'Too Many Requests: rate limit exceeded' } };
    }
    if (node.profile === 'rpcRateLimit') {
      // JSON-RPC 层限流(HTTP 200 + error): ethers 抛 SERVER_ERROR -> 命中引擎 isRateLimited 专用路径
      return { error: { code: -32005, message: 'Too Many Requests: rate limit exceeded' } };
    }
    if (node.profile === 'blackhole') {
      await new Promise(r => setTimeout(r, 30000));
    }
    const err = (code, message, data) => ({ error: { code, message, ...(data ? { data } : {}) } });
    switch (method) {
      case 'eth_chainId': return { result: '0x38' };
      case 'net_version': return { result: '56' };
      case 'eth_syncing': return { result: false };
      case 'eth_blockNumber': return { result: hex(world.height) };
      case 'eth_gasPrice': return { result: hex(parseUnits('1', 'gwei')) };
      case 'eth_maxPriorityFeePerGas': return { result: hex(parseUnits('0.5', 'gwei')) };
      case 'eth_getBlockByNumber': {
        const num = params[0] === 'latest' || params[0] === 'pending' ? world.height : parseInt(params[0], 16);
        if (num > world.height) return { result: null };
        return {
          result: {
            hash: id('blk' + num), parentHash: id('blk' + (num - 1)), number: hex(num),
            timestamp: hex(world.timestamp), gasLimit: hex(140000000n), gasUsed: hex(70000000n),
            miner: ADDR.ZERO, extraData: '0x', logsBloom: '0x' + '00'.repeat(256),
            baseFeePerGas: null, transactions: [], sha3Uncles: '0x' + '00'.repeat(32),
            stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32), transactionsRoot: '0x' + '00'.repeat(32),
            difficulty: '0x2', totalDifficulty: '0x2', size: '0x100', nonce: '0x0000000000000000', mixHash: '0x' + '00'.repeat(32), uncles: []
          }
        };
      }
      case 'eth_getBalance': return { result: hex(world.acct(params[0]).bnb) };
      case 'eth_getTransactionCount': {
        const a = world.acct(params[0]);
        const tag = params[1] || 'latest';
        return { result: hex(tag === 'pending' ? a.nonce + a.unmined.size : a.nonce) };
      }
      case 'eth_getCode': return { result: CODE[lc(params[0])] || '0x' };
      case 'eth_getStorageAt': return { result: '0x' + '00'.repeat(32) };
      case 'eth_call': {
        node.stats.inflight++; node.stats.peakInflight = Math.max(node.stats.peakInflight, node.stats.inflight);
        try {
          world.stats.calls++;
          const { to, data, from, value } = params[0] || {};
          // 半残节点: 块高/USDT 能读，队列合约 eth_call 明确拒绝(v1.8.5 事故复现)
          if (node.profile === 'queueCallUnsupported' && lc(to || '') === lc(ADDR.QUEUE)) {
            return err(-32601, 'The method eth_call is not supported.');
          }
          if (node.failCalls.has(lc(to) + ':' + (data || '').slice(0, 10))) {
            return err(-32603, node.failCalls.get(lc(to) + ':' + (data || '').slice(0, 10)));
          }
          const sim = world.simulate(to, data || '0x', from || ADDR.ZERO, value ? BigInt(value) : 0n, false);
          if (!sim.ok) return sim.data ? err(3, 'execution reverted: ' + sim.reason, sim.data) : err(3, 'execution reverted: ' + sim.reason);
          return { result: sim.result };
        } finally { node.stats.inflight--; }
      }
      case 'eth_estimateGas': {
        world.stats.estimate++;
        const { to, data, from, value } = params[0] || {};
        if (node.profile === 'queueCallUnsupported' && lc(to || '') === lc(ADDR.QUEUE)) {
          return err(-32601, 'The method eth_call is not supported.');
        }
        const sim = world.simulate(to, data || '0x', from || ADDR.ZERO, value ? BigInt(value) : 0n, false);
        if (!sim.ok) return sim.data ? err(3, 'execution reverted: ' + sim.reason, sim.data) : err(3, 'execution reverted: ' + sim.reason);
        return { result: hex(300000) };
      }
      case 'eth_sendRawTransaction': {
        node.stats.inflight++; node.stats.peakInflight = Math.max(node.stats.peakInflight, node.stats.inflight);
        try {
          if (node.dropSends) return err(-32000, 'transaction underpriced');
          const hash = world.sendRaw(params[0], node.stats);
          return { result: hash };
        } catch (e) {
          if (e.code === 'NONCE_EXPIRED') return err(-32000, 'nonce too low: ' + e.message);
          return e.data ? err(3, 'execution reverted: ' + e.reason || e.message, e.data) : err(-32000, e.message);
        } finally { node.stats.inflight--; }
      }
      case 'eth_getTransactionReceipt': {
        const r = world.receipt(params[0]);
        return { result: r || null };
      }
      case 'eth_getTransactionByHash': {
        const t = world.txs.get(params[0]);
        if (!t || !t.receipt) return { result: null };
        return { result: { hash: params[0], blockNumber: t.receipt.blockNumber, blockHash: t.receipt.blockHash, from: t.receipt.from, to: t.receipt.to, gas: hex(300000), gasPrice: hex(parseUnits('0.05', 'gwei')), input: '0x', nonce: '0x0', transactionIndex: '0x0', value: '0x0', type: '0x0', v: '0x0', r: '0x1', s: '0x2' } };
      }
      case 'eth_getLogs': return { result: [] };
      case 'eth_feeHistory': return { result: { oldestBlock: hex(world.height), baseFeePerGas: [null, null], gasUsedRatio: [0.5], reward: [['0x12a05f200', '0x12a05f200']] } };
      case 'eth_subscribe': return { result: node.__subId || (node.__subId = id('sub' + Math.random())) };
      case 'eth_unsubscribe': return { result: true };
      default: return err(-32601, 'The method ' + method + ' does not exist/is not available');
    }
  };
}

// ---------- 节点(HTTP + 可选 WS) ----------
class MockNode {
  constructor(world, { name = 'n1', profile = 'ok', ws = false } = {}) {
    this.world = world;
    this.name = name;
    this.profile = profile;      // ok | queueCallUnsupported | http429 | blackhole
    this.dropSends = false;
    this.failCalls = new Map();  // 'to:selector' -> message
    this.stats = { requests: 0, inflight: 0, peakInflight: 0 };
    this.ws = ws;
    this.httpServer = null;
    this.wsServer = null;
    this.url = null;
    this.wsUrl = null;
    this.dispatch = makeDispatcher(world, this);
  }
  setProfile(p) { this.profile = p; }
  async listen() {
    this.httpServer = http.createServer(async (req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', async () => {
        let payload;
        try { payload = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end('{}'); }
        const one = async (r) => {
          const out = await this.dispatch(r);
          if (out.__http) {
            return { __http: out.__http, body: { jsonrpc: '2.0', id: r.id, error: out.error } };
          }
          return { body: { jsonrpc: '2.0', id: r.id, ...(out.error ? { error: out.error } : { result: out.result === undefined ? null : out.result }) } };
        };
        if (Array.isArray(payload)) {
          const outs = await Promise.all(payload.map(one));
          const bad = outs.find(o => o.__http);
          res.writeHead(bad ? bad.__http : 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(outs.map(o => o.body)));
        } else {
          const o = await one(payload);
          res.writeHead(o.__http || 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(o.body));
        }
      });
    });
    await new Promise(r => this.httpServer.listen(0, '127.0.0.1', r));
    const port = this.httpServer.address().port;
    this.url = 'http://127.0.0.1:' + port;
    if (this.ws) {
      await this.startWs(0);
    }
    return this;
  }
  // 启动(或重启) WS 服务; restartWs 用原端口重建，模拟"WS 闪断后恢复"
  async startWs(port) {
    this.wsServer = new WebSocketServer({ port, host: '127.0.0.1' });
    await new Promise(r => this.wsServer.once('listening', r));
    this.wsPort = this.wsServer.address().port;
    this.wsUrl = 'ws://127.0.0.1:' + this.wsPort;
    const worldSubs = this.world.wsSubs;
    this.wsServer.on('connection', (sock) => {
      let pusher = null;
      sock.on('message', async (buf) => {
        let msg; try { msg = JSON.parse(String(buf)); } catch (e) { return; }
        const handle = async (r) => {
          if (r.method === 'eth_subscribe' && (r.params || []).includes('newHeads')) {
            const subId = id('sub' + Math.random() + r.id);
            pusher = (blk) => { try { sock.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: subId, result: blk } })); } catch (e) { } };
            worldSubs.add(pusher);
            return { jsonrpc: '2.0', id: r.id, result: subId };
          }
          const out = await this.dispatch(r);
          return { jsonrpc: '2.0', id: r.id, ...(out.error ? { error: out.error } : { result: out.result === undefined ? null : out.result }) };
        };
        const resp = Array.isArray(msg) ? await Promise.all(msg.map(handle)) : await handle(msg);
        try { sock.send(JSON.stringify(resp)); } catch (e) { }
      });
      sock.on('close', () => { if (pusher) worldSubs.delete(pusher); });
    });
  }
  async restartWs() {
    if (this.wsServer) {
      for (const s of this.wsServer.clients) { try { s.terminate(); } catch (e) { } }
      await new Promise(r => this.wsServer.close(r));
    }
    await this.startWs(this.wsPort);
  }
  async close() {
    try { this.httpServer && this.httpServer.closeAllConnections && this.httpServer.closeAllConnections(); } catch (e) { }
    if (this.wsServer) {
      for (const s of this.wsServer.clients) { try { s.terminate(); } catch (e) { } }
      await new Promise(r => { this.wsServer.close(r); });
    }
    if (this.httpServer) await new Promise(r => { this.httpServer.close(r); });
  }
}

// 动态注入合约代码(网页同步场景: 让"新地址"也能通过 getCode 校验)
function injectCode(addr, code) { CODE[lc(addr)] = code || '0x608060'; }

module.exports = { World, MockNode, ADDR, IF, coder, revertData, lc, hex, injectCode, CODE };
