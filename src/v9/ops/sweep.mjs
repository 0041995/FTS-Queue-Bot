/**
 * v1.12.0 日终资金归集（纯规划 + 注入式执行器，无网络 I/O）。
 *
 * 规则:
 *   - 归集目标：指定列表账户/母账户（SWEEP_ACCOUNT，须在白名单内；白名单非空时强制校验）；
 *   - 主账户/列表账户（protectedAddresses）的资产绝不被归集，也绝不被当作工作钱包；
 *   - 顺序：先归集代币（USDT/FTS/FSTAR…），再归集原生 BNB；
 *   - 归集 BNB 必须预留本次转账 gas（gasLimit × gasPrice × bufferPct/100，bufferPct=130 即 1.3 倍 gas），精确余额 = 余额 − 预留；
 *   - 低于 gas 成本 / 灰尘阈值的余额跳过；
 *   - 每笔发送后核验链上回执与状态变化；失败换节点重试，重试前按 txHash 查链上状态，防止重复转账；
 *   - 归集完成后调用方把钱包标记为空/待回收。
 */
import { normalizeReceipt, verifyReceipt, reconcilePendingTx, SILENT_KINDS } from './silent-failure.mjs';

export const DEFAULT_SWEEP_TOKENS = Object.freeze(['USDT', 'FTS', 'FSTAR']);
export const DEFAULT_NATIVE_GAS_LIMIT = 21000n;
export const DEFAULT_TOKEN_GAS_LIMIT = 65000n;

const lc = (s) => String(s || '').toLowerCase();
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));

/**
 * Address whitelist / protected account checks. Must pass before any sweep tx is built.
 * @returns {{ok:boolean, code:string, message?:string}}
 */
export function sweepSafety({ wallet, target, whitelist = [], protectedAddresses = [] } = {}) {
  if (!isAddr(wallet)) return { ok: false, code: 'WALLET_INVALID', message: '源钱包地址无效' };
  if (!isAddr(target)) return { ok: false, code: 'TARGET_INVALID', message: '归集目标地址无效' };
  if (lc(wallet) === lc(target)) return { ok: false, code: 'SELF_TARGET', message: '归集目标不能是钱包自身' };
  const prot = new Set((protectedAddresses || []).map(lc).filter(Boolean));
  if (prot.has(lc(wallet))) return { ok: false, code: 'PROTECTED_SOURCE', message: '源钱包是主账户/列表账户(受保护)，严禁归集其资产' };
  const wl = (whitelist || []).map(lc).filter(Boolean);
  if (wl.length && !wl.includes(lc(target))) return { ok: false, code: 'TARGET_NOT_WHITELISTED', message: '归集目标不在白名单内' };
  return { ok: true, code: 'ok' };
}

/**
 * Plan native BNB sweep: amount = balance − (gasLimit × gasPrice × bufferPct/100) − pendingTokenGasWei.
 * @returns {{skip:boolean, reason?:string, amount:bigint, gasReserveWei:bigint}}
 */
export function planNativeStep({
  nativeBalanceWei = 0n, gasPriceWei = 0n, gasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130, dustWei = 0n, pendingTokenGasWei = 0n,
} = {}) {
  const bal = BigInt(nativeBalanceWei);
  const selfReserve = (BigInt(gasLimit) * BigInt(gasPriceWei) * BigInt(bufferPct)) / 100n;   // bufferPct: 130 = 130% (预留 1.3 倍 gas)
  const reserve = selfReserve + BigInt(pendingTokenGasWei || 0n);
  if (bal <= 0n) return { skip: true, reason: 'zero', amount: 0n, gasReserveWei: reserve };
  if (bal <= reserve) return { skip: true, reason: 'insufficient-for-gas-reserve', amount: 0n, gasReserveWei: reserve };
  const amount = bal - reserve;
  if (amount <= BigInt(dustWei || 0n)) return { skip: true, reason: 'dust', amount, gasReserveWei: reserve };
  return { skip: false, reason: null, amount, gasReserveWei: reserve };
}

/**
 * Full per-wallet plan: tokens first (in `tokens` order), then native BNB with gas reserved.
 * quoteToNative(token, amountWei) may return an estimated native value to skip below-gas-cost dust.
 */
export function planWalletSweep({
  address = null,
  nativeBalanceWei = 0n,
  tokenBalances = {},
  tokens = DEFAULT_SWEEP_TOKENS,
  gasPriceWei = 0n,
  tokenGasLimit = {},
  nativeGasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  dustWei = {},
  nativeDustWei = 0n,
  quoteToNative = null,
} = {}) {
  const steps = [];
  const skipped = [];
  let tokenGasCostWei = 0n;
  const gp = BigInt(gasPriceWei || 0n);
  const buf = BigInt(bufferPct || 130);   // 百分数: 130 = 130%
  for (const token of tokens) {
    const bal = BigInt(tokenBalances[token] ?? 0n);
    if (bal <= 0n) { skipped.push({ asset: token, reason: 'zero' }); continue; }
    const gasLimit = BigInt(tokenGasLimit[token] ?? tokenGasLimit.default ?? DEFAULT_TOKEN_GAS_LIMIT);
    const gasCost = (gasLimit * gp * buf) / 100n;
    const dust = BigInt(dustWei[token] ?? 0n);
    if (dust > 0n && bal <= dust) { skipped.push({ asset: token, reason: 'dust', amount: bal }); continue; }
    if (typeof quoteToNative === 'function') {
      let valued = null;
      try { valued = quoteToNative(token, bal); } catch { valued = null; }
      if (valued !== null && valued !== undefined && BigInt(valued) > 0n && BigInt(valued) <= gasCost) {
        skipped.push({ asset: token, reason: 'below-gas-cost', amount: bal, valueWei: BigInt(valued), gasCostWei: gasCost });
        continue;
      }
    }
    steps.push({ kind: 'token', asset: token, amount: bal, gasLimit, gasReserveWei: gasCost });
    tokenGasCostWei += gasCost;
  }
  const native = planNativeStep({
    nativeBalanceWei, gasPriceWei: gp, gasLimit: nativeGasLimit, bufferPct,
    dustWei: nativeDustWei, pendingTokenGasWei: tokenGasCostWei,
  });
  // 本次 BNB 转账自身需要的 gas 预留(不含代币 gas) —— planNativeStep 返回的 gasReserveWei 已含 pendingTokenGasWei
  const selfNativeReserve = (BigInt(nativeGasLimit) * gp * buf) / 100n;
  let nativeStep = null;
  if (native.skip) skipped.push({ asset: 'BNB', reason: native.reason, amount: native.amount, reserveWei: native.gasReserveWei });
  else {
    nativeStep = { kind: 'native', asset: 'BNB', amount: native.amount, gasLimit: BigInt(nativeGasLimit), gasReserveWei: selfNativeReserve };
    steps.push(nativeStep);
  }
  return {
    address, steps, skipped,
    tokenGasCostWei,
    nativeGasReserveWei: selfNativeReserve,
    reserveWei: selfNativeReserve + tokenGasCostWei,
    gasPriceWei: gp,
  };
}

/**
 * Execute a sweep for one wallet through an injected `chain` adapter:
 *   chain.getNativeBalance(addr) -> bigint
 *   chain.getTokenBalance(token, addr) -> bigint
 *   chain.getGasPrice() -> bigint
 *   chain.sendNative({from,to,value,gasLimit}) -> Promise<hash>
 *   chain.sendToken({token,from,to,amount,gasLimit}) -> Promise<hash>
 *   chain.getReceipt(hash) -> receipt|null          (optional: waitReceipt(hash) -> receipt|null)
 *   chain.getTransaction(hash) -> tx|null           (optional)
 *   chain.failover(reason) -> Promise<void>         (optional: switch node on failure)
 * Optional: onEvent(event, data), sleep, pollMs, retryDelayMs.
 */
export async function runWalletSweep({
  wallet, target, chain,
  tokens = DEFAULT_SWEEP_TOKENS,
  whitelist = [], protectedAddresses = [],
  dustWei = {}, nativeDustWei = 0n, tokenGasLimit = {}, nativeGasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130, quoteToNative = null, maxAttempts = 3, onEvent = null,
} = {}) {
  const emit = (ev, data) => { try { if (typeof onEvent === 'function') onEvent(ev, Object.assign({ wallet }, data || {})); } catch { /* logging must not break sweep */ } };
  const safety = sweepSafety({ wallet, target, whitelist, protectedAddresses });
  if (!safety.ok) {
    emit('refused', safety);
    return { ok: false, status: 'refused', reason: safety.code, message: safety.message, swept: [], skipped: [], gasSpentWei: 0n };
  }
  const w = String(wallet), t = String(target);
  const sleep = typeof chain.sleep === 'function' ? chain.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const timeoutMs = Number(chain.receiptTimeoutMs) || 30000;
  const pollMs = Number(chain.pollMs) || 250;
  const waitReceipt = async (hash) => {
    if (typeof chain.waitReceipt === 'function') { try { return await chain.waitReceipt(hash); } catch { return null; } }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let r = null;
      try { r = await chain.getReceipt(hash); } catch { r = null; }
      if (r) return r;
      if (Date.now() >= deadline) return null;
      await sleep(pollMs);
    }
  };
  const failover = async (reason) => { if (typeof chain.failover === 'function') { try { await chain.failover(reason); } catch { /* ignore */ } } };

  const swept = [];
  const skipped = [];
  let gasSpentWei = 0n;

  const finish = async (step, hash, receipt, verifyFn) => {
    const v = verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: hash });
    void normalizeReceipt;
    if (!v.ok) {
      if (v.kind === SILENT_KINDS.RECEIPT_STATUS_ZERO) return { ok: false, hash, reverted: true, error: 'reverted', receipt: v.receipt };
      await failover(v.kind);   // 回执结构异常 → 节点静默失败
      return { ok: false, hash, error: v.kind, receipt: v.receipt };
    }
    let stateOk = true;
    try { stateOk = verifyFn ? Boolean(await verifyFn(v.receipt)) : true; } catch { stateOk = false; }
    if (!stateOk) {
      // 回执成功但状态未按预期变化: 换节点后复核一次(读取可能滞后), 仍不符则判失败(不重发, 避免双花)
      await failover('state-not-verified');
      try { stateOk = verifyFn ? Boolean(await verifyFn(v.receipt)) : true; } catch { stateOk = false; }
    }
    if (!stateOk) return { ok: false, hash, error: 'state-not-verified', receipt: v.receipt };
    return { ok: true, hash, receipt: v.receipt };
  };

  const executeStep = async (step, sendFn, verifyFn) => {
    let lastHash = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (lastHash) {
        let receipt = null;
        try { receipt = await chain.getReceipt(lastHash); } catch { receipt = null; }
        if (receipt) {
          const fin = await finish(step, lastHash, receipt, verifyFn);
          if (fin.ok || fin.reverted) return fin;
          lastErr = new Error(fin.error);
          continue;
        }
        if (typeof chain.getTransaction === 'function') {
          let tx = null; try { tx = await chain.getTransaction(lastHash); } catch { tx = null; }
          if (tx) { return { ok: false, pending: true, hash: lastHash, error: 'still-pending' }; }   // 在途: 绝不重发
        }
        // 链上查不到回执/tx → 上一笔被丢弃, 允许换节点重发
        await failover('previous-tx-dropped');
      }
      try {
        const hash = await sendFn();
        if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(String(hash))) {
          lastErr = new Error('节点返回的 txHash 异常: ' + String(hash).slice(0, 40));
          await failover('bad-hash');
          continue;
        }
        lastHash = hash;
        emit('sent', { asset: step.asset, hash, attempt });
        const receipt = await waitReceipt(hash);
        if (!receipt) {
          lastErr = new Error('等待回执超时: ' + hash);
          await failover('receipt-missing');
          continue;   // 下一轮先按 txHash 对账: 已确认→成功; 在途→不重发; 查无→重发
        }
        const fin = await finish(step, lastHash, receipt, verifyFn);
        if (fin.ok || fin.reverted) return fin;
        lastErr = new Error(fin.error);
        if (fin.error === 'state-not-verified' || fin.error === SILENT_KINDS.RECEIPT_MISSING) return fin;   // 已上链, 不重发
        await sleep(Number(chain.retryDelayMs) || 50);
      } catch (e) {
        lastErr = e;
        emit('send-failed', { asset: step.asset, error: String(e && e.message || e).slice(0, 200), attempt });
        await failover('send-failed');
        await sleep(Number(chain.retryDelayMs) || 50);
      }
    }
    return { ok: false, error: lastErr ? String(lastErr.message || lastErr) : 'max-attempts' };
  };

  // ---- 1) tokens first ----
  for (const token of tokens) {
    let bal = 0n;
    try { bal = BigInt(await chain.getTokenBalance(token, w)); } catch (e) { skipped.push({ asset: token, reason: 'balance-read-failed', error: String(e && e.message || e) }); continue; }
    if (bal <= 0n) { skipped.push({ asset: token, reason: 'zero' }); continue; }
    const gasLimit = BigInt(tokenGasLimit[token] ?? tokenGasLimit.default ?? DEFAULT_TOKEN_GAS_LIMIT);
    let gasPrice = 0n; try { gasPrice = BigInt(await chain.getGasPrice()); } catch { gasPrice = 0n; }
    const gasCost = (gasLimit * gasPrice * BigInt(bufferPct)) / 100n;
    const dust = BigInt(dustWei[token] ?? 0n);
    if (dust > 0n && bal <= dust) { skipped.push({ asset: token, reason: 'dust', amount: bal }); emit('skipped', { asset: token, reason: 'dust', amount: bal }); continue; }
    if (typeof quoteToNative === 'function') {
      let valued = null; try { valued = quoteToNative(token, bal); } catch { valued = null; }
      if (valued !== null && valued !== undefined && BigInt(valued) > 0n && BigInt(valued) <= gasCost) {
        skipped.push({ asset: token, reason: 'below-gas-cost', amount: bal, valueWei: BigInt(valued), gasCostWei: gasCost });
        emit('skipped', { asset: token, reason: 'below-gas-cost', amount: bal });
        continue;
      }
    }
    const step = { kind: 'token', asset: token, amount: bal, gasLimit };
    const fin = await executeStep(
      step,
      () => chain.sendToken({ token, from: w, to: t, amount: bal, gasLimit }),
      async () => { const after = BigInt(await chain.getTokenBalance(token, w)); return after < bal; },
    );
    if (fin.ok) {
      swept.push({ asset: token, kind: 'token', amount: bal, hash: fin.hash, gasUsed: fin.receipt?.gasUsed ?? null });
      emit('swept', { asset: token, amount: bal, hash: fin.hash });
    } else {
      emit('failed', { asset: token, error: fin.error || 'unknown', hash: fin.hash || null });
      return { ok: false, status: 'failed', failedAsset: token, error: fin.error || 'unknown', swept, skipped, gasSpentWei, pending: Boolean(fin.pending) };
    }
  }

  // ---- 2) native BNB last, gas reserved against the *current* balance ----
  let nativeBal = 0n;
  try { nativeBal = BigInt(await chain.getNativeBalance(w)); } catch (e) { return { ok: false, status: 'failed', failedAsset: 'BNB', error: 'balance-read-failed: ' + String(e && e.message || e), swept, skipped, gasSpentWei }; }
  let gasPrice = 0n; try { gasPrice = BigInt(await chain.getGasPrice()); } catch { gasPrice = 0n; }
  const native = planNativeStep({ nativeBalanceWei: nativeBal, gasPriceWei: gasPrice, gasLimit: nativeGasLimit, bufferPct, dustWei: nativeDustWei, pendingTokenGasWei: 0n });
  if (native.skip) {
    skipped.push({ asset: 'BNB', reason: native.reason, amount: native.amount, reserveWei: native.gasReserveWei });
    emit('skipped', { asset: 'BNB', reason: native.reason, amount: native.amount });
  } else {
    const amount = native.amount;
    const step = { kind: 'native', asset: 'BNB', amount, gasLimit: BigInt(nativeGasLimit) };
    const fin = await executeStep(
      step,
      () => chain.sendNative({ from: w, to: t, value: amount, gasLimit: BigInt(nativeGasLimit) }),
      async () => { const after = BigInt(await chain.getNativeBalance(w)); return after < nativeBal && after <= native.gasReserveWei; },
    );
    if (fin.ok) {
      swept.push({ asset: 'BNB', kind: 'native', amount, hash: fin.hash, gasUsed: fin.receipt?.gasUsed ?? null, reserveWei: native.gasReserveWei });
      emit('swept', { asset: 'BNB', amount, hash: fin.hash });
    } else {
      emit('failed', { asset: 'BNB', error: fin.error || 'unknown', hash: fin.hash || null });
      return { ok: false, status: 'failed', failedAsset: 'BNB', error: fin.error || 'unknown', swept, skipped, gasSpentWei, pending: Boolean(fin.pending) };
    }
  }
  const status = swept.length ? 'swept' : 'empty';
  return { ok: true, status, swept, skipped, gasSpentWei };
}
