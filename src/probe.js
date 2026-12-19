#!/usr/bin/env node
'use strict';
/**
 * FTS 链上只读探针 (probe) —— 完全不需要私钥/钱包
 *
 * 用途: 在真机上验证"这个合约到底长什么样"，再决定要不要跑交易。
 * 只发 eth_call / eth_getCode 这类只读请求，不会签名、不会广播、不花一分钱。
 *
 * 用法:
 *   node probe.js                          # 用 config.json 或默认地址
 *   node probe.js 0x你的队列合约地址        # 指定要探测的合约
 *   node probe.js <合约> <你的钱包地址>     # 额外查该地址余额/授权(只读, 仍不需要私钥)
 */

// console.log 写管道是异步的，直接 process.exit 可能在 flush 前退出、截断最后几行
// (探测结论/建议的下一步最容易丢)。这里等 stdout 排空再退。
function exitFlush(code) {
  process.exitCode = code;
  try { process.stdout.write('', () => process.exit(code)); }
  catch (e) { process.exit(code); }
}

let ethers;
try { ethers = require('ethers'); }
catch (e) { console.error('缺少 ethers，请先: npm install ethers@6'); process.exit(20); }
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
let userCfg = {};
try { userCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^﻿/, '')); } catch (e) { }

// v1.9.0: 官网主队列已切到 V9；旧 V8 地址 0xe2E7... 仅作历史后代。
const TARGET = process.argv[2] || process.env.FTS_QUEUE_ADDR || userCfg.QUEUE_ADDR || '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E';
const USDT_ADDR = process.env.FTS_USDT_ADDR || userCfg.USDT_ADDR || '0x55d398326f99059fF775485246999027B3197955';
const WATCH_ADDR = process.argv[3] || process.env.FTS_WATCH_ADDR || '';
const CHAIN_ID = Number(process.env.FTS_CHAIN_ID || userCfg.CHAIN_ID || 56);
const RPCS = (process.env.FTS_HTTP_POOL || (userCfg.HTTP_POOL || [
  // v1.8.6: 与 core.js 默认池保持一致(2026-11-29 真实链基准测试 + 100 账号压测定稿:
  // 三项加严探测 + 并发稳定性 + 并发脆弱筛查 + revert data 完整性)。
  // bsc.drpc.org: 串行OK并发全400, bsc.blockrazor.xyz: 负载下剥离 revert data, 均剔除。
  'https://bsc-dataseed3.bnbchain.org',
  'https://bsc-dataseed4.bnbchain.org',
  'https://bsc-dataseed.bnbchain.org',
  'https://bsc-dataseed1.bnbchain.org',
  'https://bsc-dataseed2.bnbchain.org',
  'https://bsc-dataseed2.defibit.io',
  'https://bsc-dataseed3.defibit.io',
  'https://bsc-dataseed3.ninicoin.io',
  'https://bsc-dataseed2.ninicoin.io',
  'https://bsc-rpc.publicnode.com',
  'https://bsc.publicnode.com',
  'https://rpc-bsc.48.club',
  'https://bsc-mainnet.public.blastapi.io',
  'https://bsc.rpc.blxrbdn.com',
  'https://56.rpc.thirdweb.com'
]).join(',')).split(',').map(s => s.trim()).filter(Boolean);

const G = '\x1b[32m', R = '\x1b[31m', Y = '\x1b[33m', B = '\x1b[36m', D = '\x1b[0m';
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, j) => setTimeout(() => j(Object.assign(new Error('超时'), { code: 'TIMEOUT' })), ms))]);
const errText = e => `${e.code || '?'} ${String(e.shortMessage || e.reason || e.message || e).slice(0, 150)}`;
// 提示文案按平台显示对应的启动命令
const LAUNCH = process.env.FTS_LAUNCHER === 'ps1'
  ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1'
  : (process.env.FTS_LAUNCHER === 'bash'
    ? 'bash autofts.sh'
    : (process.platform === 'win32' ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1' : 'bash autofts.sh'));

// ---------- 函数签名候选 ----------
// 只写函数名+参数类型(不写返回类型)，这样即使猜错返回类型也能探测存在性
const CANDIDATES = {
  currentRound: ['currentRound(uint8)', 'currentRound(uint256)', 'currentRound(uint16)', 'currentRound()', 'currentRound(uint32)'],
  roundInfo: ['roundInfo(uint8,uint256)', 'roundInfo(uint256,uint256)', 'roundInfo(uint256)', 'roundInfo(uint8,uint256,address)', 'roundInfo(uint256,address)'],
  roomConfigs: ['roomConfigs(uint8)', 'roomConfigs(uint256)', 'roomConfigs()', 'roomConfigs(uint8,uint256)'],
  enterQueue: ['enterQueue(uint8,address)', 'enterQueue(uint256,address)', 'enterQueue(address)', 'enterQueue(uint8,address,uint256)', 'enterQueue(uint256)'],
  claimRefundAndAirdrop: ['claimRefundAndAirdrop(uint8,uint256)', 'claimRefundAndAirdrop(uint256,uint256)', 'claimRefundAndAirdrop(uint256)', 'claimRefundAndAirdrop()', 'claimRefundAndAirdrop(uint8,uint256,address)'],
  claimRefundOnly: ['claimRefundOnly(uint8,uint256)', 'claimRefundOnly(uint256,uint256)', 'claimRefundOnly(uint256)'],
  claimWin: ['claimWin(uint8,uint256,uint256)', 'claimWin(uint8,uint256)', 'claimWin(uint256,uint256,uint256)'],
  formLP: ['formLP(uint8)', 'formLP(uint256)'],
  roomCount: ['roomCount()'],
  pendingQuotaUsd: ['pendingQuotaUsd(address)']
};
// 写函数没有返回值，eth_call 通常返回空 -> 只能靠"字节码里有没有这个 selector"判断
const WRITE_FNS = new Set(['enterQueue', 'claimRefundAndAirdrop', 'claimRefundOnly', 'claimWin', 'formLP']);

const nParams = sig => sig.slice(sig.indexOf('(') + 1, -1).split(',').filter(Boolean).length;
const selectorOf = sig => { try { return ethers.FunctionFragment.from(sig).selector; } catch (e) { return null; } };

function fakeArgs(sig) {
  const fr = ethers.FunctionFragment.from(sig);
  return fr.inputs.map(i => {
    const t = i.type;
    if (t.startsWith('uint')) return 1;
    if (t === 'address') return '0x0000000000000000000000000000000000000001';
    if (t === 'bool') return true;
    if (t.startsWith('bytes')) return '0x';
    if (t === 'string') return 'x';
    return 0;
  });
}

// 宽松解码: 不知道返回类型时，按 32 字节切分，逐个给出"最像什么"的解读
function looseDecode(ret) {
  if (!ret || ret === '0x') return [];
  const body = ret.slice(2);
  const words = [];
  for (let i = 0; i + 64 <= body.length; i += 64) words.push('0x' + body.slice(i, i + 64));
  return words.map((w, idx) => {
    const v = BigInt(w);
    const hex = w.slice(2);
    const isAddr = /^0{24}[0-9a-fA-F]{40}$/.test(w);
    let guess;
    if (isAddr) guess = `address ${ethers.getAddress('0x' + hex.slice(24))}`;
    else if (v === 0n) guess = 'uint 0';
    else if (v === 1n) guess = 'uint 1 (也可能是 bool true)';
    else if (v > 1e15) guess = `uint ${v} (若按18位小数 = ${ethers.formatUnits(v, 18)})`;
    else if (v > 1_600_000_000 && v < 2_500_000_000) guess = `uint ${v} (看起来像时间戳 ${new Date(Number(v) * 1000).toLocaleString('zh-CN')})`;
    else guess = `uint ${v}`;
    return `      word[${idx}] ${guess}`;
  });
}

// v1.8.6: 节点连通性升级为三项加严探测(与 core 的选点口径一致):
// getBlockNumber + USDT decimals eth_call + 队列合约 roomCount eth_call。
// 只放行块高、屏蔽合约读取的半残节点(如 meowrpc 对队列合约报
// "The method eth_call is not supported.")旧版能通过这里，--run 却每轮读轮次都失败。
// 注意: roomCount 固定打默认队列合约(而不是命令行指定的 TARGET)——TARGET 可能是
// 任意待验证地址，对它 revert 不代表节点坏了。
const HEALTH_QUEUE_ADDR = process.env.FTS_QUEUE_ADDR || userCfg.QUEUE_ADDR || '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E';
async function pickRpc() {
  const probeOne = async (u) => {
    const t0 = Date.now();
    let p;
    try {
      p = new ethers.JsonRpcProvider(u, CHAIN_ID, { staticNetwork: true });
      const bn = await withTimeout(p.getBlockNumber(), 8000);
      const cid = await withTimeout(p.getNetwork().then(n => Number(n.chainId)), 8000).catch(() => null);
      const d = await withTimeout(p.call({ to: USDT_ADDR, data: '0x313ce567' }), 8000);
      if (!d || d === '0x') throw new Error('USDT decimals eth_call 返回空');
      const q = await withTimeout(p.call({ to: HEALTH_QUEUE_ADDR, data: '0xdf93a4e3' }), 8000);
      if (!q || q === '0x') throw new Error('队列 roomCount eth_call 返回空');
      // v1.8.6: 并发脆弱筛查(与 core 同口径): 串行正常但并发报错的节点(如 drpc HTTP)
      // 在多账号负载下会持续失败，这里用 4 路并发 getBlockNumber 提前拦下。
      const burst = await Promise.allSettled(Array.from({ length: 4 }, () => withTimeout(p.getBlockNumber(), 8000)));
      const burstFail = burst.filter(x => x.status === 'rejected').length;
      if (burstFail >= 2) throw new Error(`并发脆弱(4 路并发 ${burstFail} 路失败，串行正常)`);
      // v1.8.6: revert data 完整性筛查(与 core 同口径): 负载下剥离 revert data 的节点
      // (如 blockrazor)会让"已领取/未领取"分类失灵, 用必然 revert 的调用验证 data 回传。
      try {
        await withTimeout(p.call({ to: HEALTH_QUEUE_ADDR, data: '0xd526ec6c' + '0'.repeat(64) + '0'.repeat(56) + '3b9ac9ff' }), 8000);
        throw new Error('revert 探测未按预期失败');
      } catch (e2) {
        if (/revert 探测未按预期失败/.test(String(e2.message))) throw e2;
        const hasData = !!(e2.data || (e2.info && e2.info.error && e2.info.error.data));
        const isRevert = e2.code === 'CALL_EXCEPTION' || /revert/i.test(String(e2.shortMessage || e2.message || ''));
        if (isRevert && !hasData) throw new Error('节点剥离 revert data(会破坏领取分类)');
        if (!isRevert) throw e2;
      }
      return { u, ok: true, lat: Date.now() - t0, bn: Number(bn), cid, roomCount: Number(BigInt(q)) };
    } catch (e) {
      return { u, ok: false, lat: Date.now() - t0, err: errText(e) };
    } finally { try { p && p.destroy && p.destroy(); } catch (e) { } }
  };
  // 并行探测(并发5): 死节点的 8s 超时不再线性拖长整个 --probe
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(5, RPCS.length) }, async () => {
    while (i < RPCS.length) { const idx = i++; out[idx] = await probeOne(RPCS[idx]); }
  }));
  return out.filter(Boolean);
}

(async () => {
  console.log(B + '\n================ FTS 链上只读探针 ================' + D);
  console.log(`探测合约: ${TARGET}`);
  console.log(`USDT    : ${USDT_ADDR}`);
  console.log(`链 ID   : ${CHAIN_ID}`);
  console.log('说明    : 全程只读，不签名、不广播、不需要私钥\n');

  // ---------- 1. RPC ----------
  console.log(B + '--- 1. RPC 连通性 ---' + D);
  const rs = await pickRpc();
  let anyOk = false;
  for (const r of rs) {
    if (r.ok) {
      anyOk = true;
      const warn = (r.cid && r.cid !== CHAIN_ID) ? ` ${Y}⚠️ 链ID与目标(${CHAIN_ID})不符${D}` : '';
      console.log(`  ${G}✅${D} ${r.u} 延迟=${r.lat}ms 高度=${r.bn} chainId=${r.cid} roomCount=${r.roomCount}${warn}`);
    } else console.log(`  ${R}❌${D} ${r.u} -> ${r.err}`);
  }
  if (!anyOk) { console.log(R + '\n结论: 没有任何 RPC 可用。检查网络 / 换节点(FTS_HTTP_POOL) / 确认没被防火墙拦。' + D); exitFlush(22); return; }
  const best = rs.filter(r => r.ok).sort((a, b) => a.lat - b.lat)[0];
  const provider = new ethers.JsonRpcProvider(best.u, CHAIN_ID, { staticNetwork: true });
  console.log(`  ${G}主用节点: ${best.u}${D}`);

  // ---------- 2. 合约存在性 ----------
  console.log(B + '\n--- 2. 目标地址上有没有合约 ---' + D);
  const code = await withTimeout(provider.getCode(TARGET), 20000).catch(e => { console.log('  读取字节码失败: ' + errText(e)); return '0x'; });
  const isContract = code && code !== '0x' && code !== '0x0';
  console.log(`  字节码长度: ${(code.length - 2) / 2} 字节`);
  if (!isContract) {
    console.log(R + '  ❌ 该地址上没有合约代码 —— 不是合约地址，脚本里的合约地址很可能是错的！' + D);
    console.log(Y + '  请到项目官方渠道重新核对地址，并确认链一致(BSC / ETH 地址不通用)。' + D);
    exitFlush(1);
    return;
  }
  console.log(`  ${G}✅ 是合约${D}` + ((code.length - 2) / 2 < 500 ? ` ${Y}(代码很短，很可能是代理合约 Proxy)${D}` : ''));

  // ---------- 3. 代理探测 ----------
  console.log(B + '\n--- 3. 代理合约探测 (真合约可能藏在小代码后面) ---' + D);
  const implSet = new Set();
  const SLOTS = ['0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3'];
  for (const slot of SLOTS) {
    try {
      const v = await withTimeout(provider.getStorage(TARGET, slot), 20000).catch(() => null);
      if (v && v !== '0x' + '0'.repeat(64)) {
        const a = ethers.getAddress('0x' + v.slice(-40));
        if (a !== ethers.ZeroAddress) { implSet.add(a); console.log(`  槽位 ${slot.slice(0, 14)}... -> 实现合约 ${a}`); }
      }
    } catch (e) { }
  }
  for (const sig of ['implementation()', 'getImplementation()', 'target()', 'masterCopy()']) {
    try {
      const r = await withTimeout(provider.call({ to: TARGET, data: selectorOf(sig) }), 8000);
      if (r && r.length >= 66) {
        const a = ethers.getAddress('0x' + r.slice(-40));
        if (a !== ethers.ZeroAddress) { implSet.add(a); console.log(`  ${sig} -> ${a}`); }
      }
    } catch (e) { }
  }
  const implList = [...implSet];
  console.log(implList.length ? `  ${G}发现 ${implList.length} 个实现合约，一并扫描其字节码${D}` : '  未发现代理结构(按普通合约处理)');

  // ---------- 4. 函数签名探测 ----------
  console.log(B + '\n--- 4. 函数签名探测 (脚本能不能调得动，全看这里) ---' + D);
  const scan = [TARGET, ...implList];
  const bcs = new Map();
  for (const a of scan) { try { bcs.set(a, (await withTimeout(provider.getCode(a), 20000)).toLowerCase()); } catch (e) { bcs.set(a, ''); } }

  const found = {};
  for (const [fn, sigs] of Object.entries(CANDIDATES)) {
    console.log(`\n  ${B}[${fn}]${D}${WRITE_FNS.has(fn) ? ' (写函数: 主要看字节码是否命中)' : ''}`);
    found[fn] = [];
    for (const sig of sigs) {
      const sel = selectorOf(sig);
      if (!sel) continue;
      let inCode = false, where = '';
      for (const [a, bc] of bcs) { if (bc && bc.includes(sel.slice(2).toLowerCase())) { inCode = true; where = a === TARGET ? '主合约' : '实现合约'; break; } }
      let callOk = false, retLen = 0, note = '';
      try {
        const fr = ethers.FunctionFragment.from(sig);
        const enc = fr.inputs.length ? ethers.AbiCoder.defaultAbiCoder().encode(fr.inputs.map(i => i.type), fakeArgs(sig)).slice(2) : '';
        const r = await withTimeout(provider.call({ to: TARGET, data: sel + enc, from: '0x0000000000000000000000000000000000000001' }), 10000);
        retLen = (r.length - 2) / 2;
        callOk = retLen > 0;
        note = callOk ? `调用返回 ${retLen} 字节` : '调用返回空(写函数属正常)';
      } catch (e) { note = '调用失败: ' + errText(e).slice(0, 100); }

      const matched = WRITE_FNS.has(fn) ? inCode : (inCode || callOk);
      if (matched) {
        found[fn].push({ sig, sel, inCode, callOk });
        console.log(`    ${G}✔${D} ${sig}`);
        console.log(`      selector=${sel} | 字节码命中=${inCode ? '是(' + where + ')' : '否'} | ${note}`);
      } else {
        console.log(`    ${R}✘${D} ${sig}  (字节码无 / 调用失败)`);
      }
    }
    if (!found[fn].length) console.log(`    ${R}⚠️ 没找到匹配签名：这个函数可能不叫这个名字，或不在该合约上${D}`);
  }

  // ---------- 5. 读取真实数据 ----------
  console.log(B + '\n--- 5. 读取真实链上数据 ---' + D);
  const readRaw = async (label, sig, args) => {
    const sel = selectorOf(sig);
    const fr = ethers.FunctionFragment.from(sig);
    const enc = args.length ? ethers.AbiCoder.defaultAbiCoder().encode(fr.inputs.map(i => i.type), args).slice(2) : '';
    try {
      const r = await withTimeout(provider.call({ to: TARGET, data: sel + enc }), 10000);
      if (!r || r === '0x') { console.log(`  ${Y}○${D} ${label}: 无返回数据(写函数或该轮次不存在)`); return null; }
      const lines = looseDecode(r);
      console.log(`  ${G}✅${D} ${label} -> ${(r.length - 2) / 2} 字节:`);
      lines.slice(0, 12).forEach(l => console.log(l));
      if (lines.length > 12) console.log(`      ... 还有 ${lines.length - 12} 个字段`);
      return r;
    } catch (e) { console.log(`  ${R}❌${D} ${label}: ${errText(e)}`); return null; }
  };

  const curSig = (found.currentRound[0] && found.currentRound[0].sig) || 'currentRound(uint8)';
  const roomSig = (found.roomConfigs[0] && found.roomConfigs[0].sig) || 'roomConfigs(uint8)';
  const infoSig = (found.roundInfo[0] && found.roundInfo[0].sig) || 'roundInfo(uint8,uint256)';

  const curRaw = await readRaw('currentRound(0)', curSig, nParams(curSig) === 0 ? [] : [0]);
  // 逐个房间查票价(0=10U 1=50U 2=100U)，哪个房间在链上存在、票价多少，一眼看清
  // 候选里还有 roomConfigs(uint8,uint256) 这种 2 参数变体，只传一个参数会抛 ABI 编码错，
  // 和 roundInfo 一样处理: 参数个数对不上就跳过，别让它变成一行看不懂的 ❌
  const roomArgCount = nParams(roomSig);
  if (roomArgCount > 1) {
    console.log(`  ○ roomConfigs 候选(${roomSig})参数过多，跳过`);
  } else {
    for (const room of [0, 1, 2]) {
      await readRaw(`roomConfigs(${room})`, roomSig, roomArgCount === 0 ? [] : [room]);
    }
  }
  let curVal = null;
  if (curRaw) { try { curVal = BigInt('0x' + curRaw.slice(2, 66)); } catch (e) { } }
  // 候选签名里可能有 3 个参数的变体(roundInfo(uint8,uint256,address))，
  // 类型未知没法瞎补参数，参数个数对不上就直接跳过这条候选，别让它抛 ABI 编码错误
  const infoArgCount = nParams(infoSig);
  if (infoArgCount <= 2) {
    const infoArgs = infoArgCount === 0 ? []
      : (infoArgCount === 1 ? [0] : [0, curVal === null ? 1 : curVal]);
    await readRaw(`roundInfo(0, ${curVal === null ? '?' : curVal})`, infoSig, infoArgs);
  } else {
    console.log('  ○ roundInfo 候选参数过多，跳过');
  }

  // ---------- 6. USDT ----------
  console.log(B + '\n--- 6. USDT 合约 ---' + D);
  const uCode = await withTimeout(provider.getCode(USDT_ADDR), 20000).catch(() => '0x');
  console.log(`  USDT 地址有合约: ${uCode && uCode !== '0x' ? G + '是' : R + '否(地址错?)'}${D}`);
  const uRead = new ethers.Contract(USDT_ADDR, ['function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)'], provider);
  try { console.log(`  symbol=${await withTimeout(uRead.symbol(), 20000)} decimals=${await withTimeout(uRead.decimals(), 20000)}`); }
  catch (e) { console.log(`  ${Y}读取 symbol/decimals 失败(不影响使用): ${errText(e)}${D}`); }

  // ---------- 7. 钱包体检 ----------
  console.log(B + '\n--- 7. 钱包体检 (只读，不需要私钥) ---' + D);
  if (!WATCH_ADDR) {
    console.log(`  ${Y}未提供观察地址。用法: node probe.js <合约地址> <你的钱包地址>${D}`);
    console.log(`  ${Y}余额和授权额度都是链上公开信息，任何人可查，无需私钥。${D}`);
  } else if (!/^0x[a-fA-F0-9]{40}$/.test(WATCH_ADDR)) {
    console.log(`  ${R}地址格式不对: ${WATCH_ADDR}${D}`);
  } else {
    try {
      const bnb = await withTimeout(provider.getBalance(WATCH_ADDR), 20000);
      console.log(`  BNB 余额  : ${ethers.formatEther(bnb)} ${bnb < ethers.parseEther('0.01') ? Y + '(偏少，gas 可能不够)' + D : G + '(够用)' + D}`);
      const usdt = await withTimeout(uRead.balanceOf(WATCH_ADDR), 20000);
      console.log(`  USDT 余额 : ${ethers.formatUnits(usdt, 18)}`);
      const allow = await withTimeout(uRead.allowance(WATCH_ADDR, TARGET), 20000);
      console.log(`  已授权额度: ${ethers.formatUnits(allow, 18)} ${allow === 0n ? Y + '(0，首次入场需先发授权交易)' + D : G + '(已授权)' + D}`);
      // 老系统矿机额度(只有达到房间阈值才能 formLP 组机)
      try {
        const qRead = new ethers.Contract(TARGET, ['function pendingQuotaUsd(address) view returns (uint256)', 'function roomConfigs(uint8 room) view returns (uint256,uint256,uint256,uint256,uint256,bool,uint16,uint16,uint32)'], provider);
        const q = await withTimeout(qRead.pendingQuotaUsd(WATCH_ADDR), 20000);
        const rc = await withTimeout(qRead.roomConfigs(0), 20000);
        console.log(`  矿机额度  : ${ethers.formatUnits(q, 18)}U / 阈值 ${ethers.formatUnits(rc[4], 18)}U`);
      } catch (e) { /* 新队列也可能没有老额度接口，忽略 */ }
    } catch (e) { console.log(`  ${R}读取失败: ${errText(e)}${D}`); }
  }

  // ---------- 结论 ----------
  console.log(B + '\n================ 探测结论 ================' + D);
  const missing = Object.entries(found).filter(([, v]) => !v.length).map(([k]) => k);
  if (missing.length) {
    console.log(R + `❌ 链上找不到这些函数: ${missing.join(', ')}` + D);
    console.log(Y + '   常见原因: 合约地址错了 / 链选错了 / 函数名或参数类型变过 / 合约是代理且实现已更换。' + D);
    console.log(Y + '   处理: 用上面标 ✔ 的签名更新 config.json，或向项目方索取正确地址与 ABI。' + D);
  } else {
    console.log(G + '✅ 脚本用到的函数在链上都找得到，合约地址与 ABI 基本对得上。' + D);
  }
  console.log('\n建议的下一步:');
  console.log('  1) 若上面有 ❌，先修地址/ABI，别急着跑交易');
  console.log('  2) 确认无误后: ' + LAUNCH + ' --init 配置账号');
  console.log('  3) 先跑: ' + LAUNCH + ' --selftest  (只读体检，不花钱)');
  console.log('  4) 再跑: ' + LAUNCH + ' --dry-run   (全流程演练，交易不上链)');
  console.log('  5) 最后: ' + LAUNCH + ' --run       (正式交易)');
  console.log(`\n本次使用节点: ${best.u}`);
  exitFlush(missing.length ? 1 : 0);
})().catch(e => { console.error(R + '探针自身异常: ' + (e.stack || e.message) + D); exitFlush(23); });
