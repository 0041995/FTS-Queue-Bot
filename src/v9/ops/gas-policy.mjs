/**
 * v1.12.0 Gas 策略与统计（纯逻辑，无网络 I/O）。
 *
 * 节省 BNB 的核心约定:
 *   - gasPrice 保守/动态: 固定低档或链上价 × 系数，一律受 [GAS_MIN_GWEI, GAS_MAX_GWEI] 夹紧；
 *     只有显式开启 GAS_ACCELERATE 时才在重试(attempt>1)时加价 30%；默认不加速。
 *   - gasLimit = 外部 RPC estimateGas × 安全余量%（默认 105%），封顶 GAS_LIMIT_CAP；绝不调用 /api/v9-rpc estimateGas（403）。
 *   - 统计每钱包/每日 gas 消耗（gasUsed × effectiveGasPrice，日界 UTC+8），支持阈值告警与异常尖峰告警。
 */
import { parseUnits, formatUnits } from 'ethers';

export const GWEI = 1000000000n;

export function toWei(gweiLike) {
  return parseUnits(String(gweiLike), 'gwei');
}

export function fromWei(wei, decimals = 18) {
  return formatUnits(BigInt(wei), decimals);
}

export function clampGasPrice(wei, { minGwei = 0.01, maxGwei = 10 } = {}) {
  let v = BigInt(wei);
  const max = toWei(maxGwei);
  const min = toWei(minGwei);
  if (min > max) return max;
  if (v > max) v = max;
  if (v < min) v = min;
  return v;
}

/** Legacy (type 0) gas price. Fixed low price unless configured auto (fixedGwei=null/undefined). */
export function computeLegacyGasPrice({ baseGasPriceWei = null, fixedGwei = null, minGwei = 0.01, maxGwei = 10, mult = 1.25, accelerate = false, attempt = 1 } = {}) {
  let gp;
  if (fixedGwei !== null && fixedGwei !== undefined && fixedGwei !== '' && Number(fixedGwei) > 0) {
    gp = toWei(fixedGwei);
  } else {
    const base = baseGasPriceWei !== null && baseGasPriceWei !== undefined ? BigInt(baseGasPriceWei) : GWEI;
    gp = (base * BigInt(Math.round(Number(mult) * 100))) / 100n;
  }
  if (accelerate && Number(attempt) > 1) gp = (gp * 130n) / 100n;
  return clampGasPrice(gp, { minGwei, maxGwei });
}

/** EIP-1559 (type 2) fees, capped. */
export function computeEip1559Fees({ baseFeeWei = 0n, priorityFeeWei = null, priorityMaxGwei = 1.5, minGwei = 0.01, maxGwei = 10, mult = 1.25, fixedGwei = null, accelerate = false, attempt = 1 } = {}) {
  const prioMax = toWei(priorityMaxGwei);
  const bump = accelerate && Number(attempt) > 1 ? 130n : 100n;
  let prio = priorityFeeWei !== null && priorityFeeWei !== undefined ? BigInt(priorityFeeWei) : toWei('0.5');
  prio = (prio * bump) / 100n;
  if (prio > prioMax) prio = prioMax;
  let maxFee = ((BigInt(baseFeeWei || 0n) * 2n + prio) * BigInt(Math.round(Number(mult) * 100)) * bump) / 10000n;
  if (maxFee === 0n) maxFee = GWEI;
  maxFee = clampGasPrice(maxFee, { minGwei, maxGwei });
  if (fixedGwei !== null && fixedGwei !== undefined && fixedGwei !== '' && Number(fixedGwei) > 0) {
    const g = clampGasPrice(toWei(fixedGwei), { minGwei, maxGwei });
    maxFee = g;
    prio = g > prioMax ? prioMax : g;
  }
  if (prio > maxFee) prio = maxFee;
  return { maxFeePerGas: maxFee, maxPriorityFeePerGas: prio };
}

/** gasLimit = estimate × bufferPct / 100 (at least estimate, capped). */
export function computeGasLimit(estimate, { bufferPct = 105, cap = 800000 } = {}) {
  const est = BigInt(estimate);
  let g = (est * BigInt(Math.round(Number(bufferPct) || 105))) / 100n;
  if (g < est) g = est;
  const capB = BigInt(cap);
  if (capB > 0n && g > capB) g = capB;
  return g;
}

export function txGasWei({ gasUsed, effectiveGasPrice }) {
  return BigInt(gasUsed || 0) * BigInt(effectiveGasPrice || 0);
}

/** Daily threshold + abnormal spike detection. */
export function evaluateGasAlert({ spentTodayWei = 0n, dailyLimitWei = 0n, txGasWei: txWei = 0n, prevAvgTxWei = 0n, spikeFactor = 5 } = {}) {
  const reasons = [];
  const limit = BigInt(dailyLimitWei || 0);
  if (limit > 0n && BigInt(spentTodayWei || 0) >= limit) reasons.push('daily-limit-exceeded');
  const avg = BigInt(prevAvgTxWei || 0);
  const factor = BigInt(Math.max(1, Math.round(Number(spikeFactor) * 100)));
  if (avg > 0n && BigInt(txWei || 0) > (avg * factor) / 100n) reasons.push('spike');
  return { alert: reasons.length > 0, reasons };
}

/** UTC+8 calendar day key, e.g. '2026-12-25'. */
export function dayKeyCn(ts = Date.now()) {
  return new Date(Number(ts) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Per-wallet / per-day gas ledger (persistable via toJSON/fromJSON). */
export class GasLedger {
  constructor({ now = () => Date.now(), dayKeyFn = dayKeyCn } = {}) {
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.dayKeyFn = dayKeyFn;
    this.days = new Map(); // day -> { wallets: Map(addr -> {txCount, gasUsed, gasWei}), totalGasUsed, totalWei }
  }

  _day(day) {
    if (!this.days.has(day)) this.days.set(day, { wallets: new Map(), totalGasUsed: 0n, totalWei: 0n });
    return this.days.get(day);
  }

  record({ address, gasUsed, effectiveGasPrice = 0n, at = null } = {}) {
    const ts = at === null || at === undefined ? this.now() : Number(at);
    const day = this.dayKeyFn(ts);
    const d = this._day(day);
    const addr = String(address || '').toLowerCase();
    if (!d.wallets.has(addr)) d.wallets.set(addr, { txCount: 0, gasUsed: 0n, gasWei: 0n });
    const w = d.wallets.get(addr);
    const prevAvgTxWei = w.txCount > 0 ? w.gasWei / BigInt(w.txCount) : 0n;
    const used = BigInt(gasUsed || 0);
    const wei = used * BigInt(effectiveGasPrice || 0);
    w.txCount++;
    w.gasUsed += used;
    w.gasWei += wei;
    d.totalGasUsed += used;
    d.totalWei += wei;
    return {
      day, address: addr, txGasWei: wei, prevAvgTxWei,
      walletDay: { txCount: w.txCount, gasUsed: w.gasUsed, gasWei: w.gasWei },
      dayTotalWei: d.totalWei,
    };
  }

  walletDay(address, day = null) {
    const k = day || this.dayKeyFn(this.now());
    const d = this.days.get(k);
    if (!d) return { txCount: 0, gasUsed: 0n, gasWei: 0n };
    return d.wallets.get(String(address || '').toLowerCase()) || { txCount: 0, gasUsed: 0n, gasWei: 0n };
  }

  dayTotals(day = null) {
    const k = day || this.dayKeyFn(this.now());
    const d = this.days.get(k);
    return d ? { totalGasUsed: d.totalGasUsed, totalWei: d.totalWei } : { totalGasUsed: 0n, totalWei: 0n };
  }

  toJSON() {
    const out = { version: 1, days: {} };
    for (const [day, d] of this.days) {
      const wallets = {};
      for (const [addr, w] of d.wallets) wallets[addr] = { txCount: w.txCount, gasUsed: w.gasUsed.toString(), gasWei: w.gasWei.toString() };
      out.days[day] = { wallets, totalGasUsed: d.totalGasUsed.toString(), totalWei: d.totalWei.toString() };
    }
    return out;
  }

  load(obj) {
    if (!obj || typeof obj !== 'object' || !obj.days) return this;
    this.days = new Map();
    for (const [day, d] of Object.entries(obj.days)) {
      const wallets = new Map();
      for (const [addr, w] of Object.entries((d && d.wallets) || {})) {
        wallets.set(addr, { txCount: Number(w.txCount) || 0, gasUsed: BigInt(w.gasUsed || 0), gasWei: BigInt(w.gasWei || 0) });
      }
      this.days.set(day, { wallets, totalGasUsed: BigInt(d.totalGasUsed || 0), totalWei: BigInt(d.totalWei || 0) });
    }
    return this;
  }
}
