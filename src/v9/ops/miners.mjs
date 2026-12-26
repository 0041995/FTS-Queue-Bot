/**
 * v1.14.0 矿机（V9 母币 + FStar 子币）仓位归一化、释放期与撤仓计算（纯逻辑，无网络 I/O）。
 *
 * 链上事实来源（2026-12-26 官网 bundle 核对）:
 *   V9 新版仓位金库 0x5eA94E38D6ea83AC95871990052Edb91126c50bc:
 *     activePositionCount(address), activePositionIdsOf(address,uint256), positionIdsOf(address,uint256),
 *     positions(uint256) returns (account, lpAmount, initialUsdtLeg, initialFtsLeg, quotaUsd, releasedUsd,
 *       startDay, claimedDays, machineDone, lockActive, source, offeredTo, transferCount)
 *     pendingPosition(id), claimPosition(id), claimAllPositions(), withdrawPosition(id, minUsdt, minFts)
 *   V9 老版锁仓: gameLockV7.gameLockOf(address) -> (lpAmount, usdtLeg, ftsLeg, active); withdrawGameLP()
 *   FStar 仓位金库 0x747988547359E82e1D4F4c1800625f52F1bFa999:
 *     activePositionCount(user), userPositionIds(user), positions(id) returns (id, owner, room, lpAmount,
 *       initialFtsLeg, initialFstarLeg, totalQuotaUsd, releasedUsd, totalClaimedFstar, startDay, claimedDays,
 *       machineDone, lockActive)
 *     pendingPositionReward(id), claimPosition(id), claimAllPositions(), withdrawPosition(id, minFtsOut, minFstarOut)
 *   FStar 矿机激活: lotteryQueue.activateMiner(room) -> positionId
 *
 * 释放周期: 100 天（startDay 为合约 day 编号 = floor((nowSec + 8h) / 86400)，UTC+8 日界）。
 * 只要 lockActive 或 !machineDone，就视为该钱包仍有矿机 → 严禁删除 / 不参与安全清理。
 */

export const MINER_RELEASE_DAYS = 100;
const DAY_MS = 86400 * 1000;
const CST_OFFSET_MS = 8 * 3600 * 1000;

function big(v, d = 0n) { try { return BigInt(v ?? d); } catch { return BigInt(d); } }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function lc(s) { return String(s || '').toLowerCase(); }

/** Day-end (UTC+8) timestamp for the last release day `startDay + releaseDays - 1`. */
export function releaseEndMs(startDay, releaseDays = MINER_RELEASE_DAYS) {
  const sd = num(startDay, 0);
  if (!sd) return 0;
  const days = Math.max(1, Math.floor(num(releaseDays, MINER_RELEASE_DAYS)));
  // 第 startDay 天开始，共 days 天：最后一天是 startDay+days-1；次日 00:00 CST = (startDay+days)*86400s - 8h
  return (sd + days) * DAY_MS - CST_OFFSET_MS;
}

export function normalizeV9Position(id, raw) {
  const r = raw || {};
  const p = {
    channel: 'v9-position',
    id: String(id !== undefined ? id : (r.id ?? r[0] ?? '0')),
    account: lc(r.account !== undefined ? r.account : r[0]),
    lpAmount: big(r.lpAmount !== undefined ? r.lpAmount : r[1]),
    initialUsdtLeg: big(r.initialUsdtLeg !== undefined ? r.initialUsdtLeg : r[2]),
    initialFtsLeg: big(r.initialFtsLeg !== undefined ? r.initialFtsLeg : r[3]),
    quotaUsd: big(r.quotaUsd !== undefined ? r.quotaUsd : r[4]),
    releasedUsd: big(r.releasedUsd !== undefined ? r.releasedUsd : r[5]),
    startDay: num(r.startDay !== undefined ? r.startDay : r[6]),
    claimedDays: num(r.claimedDays !== undefined ? r.claimedDays : r[7]),
    machineDone: Boolean(r.machineDone !== undefined ? r.machineDone : r[8]),
    lockActive: Boolean(r.lockActive !== undefined ? r.lockActive : r[9]),
    source: num(r.source !== undefined ? r.source : r[10]),
    offeredTo: lc(r.offeredTo !== undefined ? r.offeredTo : r[11]),
    transferCount: num(r.transferCount !== undefined ? r.transferCount : r[12]),
  };
  return p;
}

export function normalizeFstarPosition(id, raw) {
  const r = raw || {};
  const p = {
    channel: 'fstar-position',
    id: String(id !== undefined ? id : (r.id ?? r[0] ?? '0')),
    owner: lc(r.owner !== undefined ? r.owner : r[1]),
    room: num(r.room !== undefined ? r.room : r[2]),
    lpAmount: big(r.lpAmount !== undefined ? r.lpAmount : r[3]),
    initialFtsLeg: big(r.initialFtsLeg !== undefined ? r.initialFtsLeg : r[4]),
    initialFstarLeg: big(r.initialFstarLeg !== undefined ? r.initialFstarLeg : r[5]),
    totalQuotaUsd: big(r.totalQuotaUsd !== undefined ? r.totalQuotaUsd : r[6]),
    releasedUsd: big(r.releasedUsd !== undefined ? r.releasedUsd : r[7]),
    totalClaimedFstar: big(r.totalClaimedFstar !== undefined ? r.totalClaimedFstar : r[8]),
    startDay: num(r.startDay !== undefined ? r.startDay : r[9]),
    claimedDays: num(r.claimedDays !== undefined ? r.claimedDays : r[10]),
    machineDone: Boolean(r.machineDone !== undefined ? r.machineDone : r[11]),
    lockActive: Boolean(r.lockActive !== undefined ? r.lockActive : r[12]),
  };
  return p;
}

export function normalizeLegacyLock(raw) {
  const r = raw || {};
  return {
    channel: 'v9-gamelock',
    lpAmount: big(r.lpAmount !== undefined ? r.lpAmount : r[0]),
    usdtLeg: big(r.usdtLeg !== undefined ? r.usdtLeg : r[1]),
    ftsLeg: big(r.ftsLeg !== undefined ? r.ftsLeg : r[2]),
    active: Boolean(r.active !== undefined ? r.active : r[3]),
  };
}

export function normalizeLegacyMachine(raw, { channel = 'v9-legacy-machine', startDay = null } = {}) {
  const r = raw || {};
  return {
    channel,
    quotaUsd: big(r.quotaUsd !== undefined ? r.quotaUsd : r[0]),
    releasedUsd: big(r.releasedUsd !== undefined ? r.releasedUsd : r[1]),
    startDay: startDay !== null ? num(startDay) : num(r.startDay !== undefined ? r.startDay : r[2]),
    claimedDays: num(r.claimedDays !== undefined ? r.claimedDays : r[3]),
    active: Boolean(r.active !== undefined ? r.active : r[4]),
  };
}

/** Annotate a normalized position with release window + whether it still blocks deletion. */
export function positionStatus(pos, { releaseDays = MINER_RELEASE_DAYS, nowMs = Date.now() } = {}) {
  const nowDay = Math.floor((Math.floor(nowMs / 1000) + 8 * 3600) / 86400);
  if (pos.channel === 'v9-gamelock') {
    return {
      ...pos,
      hasMiner: Boolean(pos.active),
      withdrawable: Boolean(pos.active),
      startDay: pos.startDay || nowDay,
      releaseEndAt: pos.active ? releaseEndMs(pos.startDay || nowDay, releaseDays) : 0,
      remainingDays: 0,
    };
  }
  const lockActive = pos.lockActive !== undefined ? Boolean(pos.lockActive) : Boolean(pos.active);
  const machineDone = pos.machineDone !== undefined ? Boolean(pos.machineDone) : !lockActive;
  const hasMiner = lockActive || !machineDone;
  const endAt = releaseEndMs(pos.startDay || nowDay, releaseDays);
  const lastDay = (pos.startDay || nowDay) + Math.max(1, releaseDays) - 1;
  const remainingDays = Math.max(0, lastDay - nowDay + 1);
  return {
    ...pos,
    lockActive, machineDone, hasMiner,
    withdrawable: lockActive,
    releaseEndAt: hasMiner ? endAt : 0,
    remainingDays,
    releasedPct: pos.quotaUsd && pos.quotaUsd > 0n ? Math.min(100, Number((pos.releasedUsd || 0n) * 100n / pos.quotaUsd)) : 0,
  };
}

/**
 * Summarize scan result for one wallet.
 * @param {object} p { address, v9Positions:[], fstarPositions:[], gameLocks:[], machines:[], errors:[] }
 */
export function summarizeMinerScan({ address, v9Positions = [], fstarPositions = [], gameLocks = [], machines = [], errors = [], releaseDays = MINER_RELEASE_DAYS, nowMs = Date.now() } = {}) {
  const items = [];
  for (const raw of v9Positions) items.push(positionStatus(raw.channel ? raw : normalizeV9Position(raw.id, raw), { releaseDays, nowMs }));
  for (const raw of fstarPositions) items.push(positionStatus(raw.channel ? raw : normalizeFstarPosition(raw.id, raw), { releaseDays, nowMs }));
  for (const raw of gameLocks) {
    const g = raw.channel ? raw : normalizeLegacyLock(raw);
    if (g.active || g.lpAmount > 0n) items.push(positionStatus(Object.assign({ id: 'gamelock' }, g), { releaseDays, nowMs }));
  }
  for (const raw of machines) {
    const m = raw.channel ? raw : normalizeLegacyMachine(raw);
    if (m.active || (!m.machineDone && m.quotaUsd > 0n)) items.push(positionStatus(Object.assign({ id: raw.id || 'legacy-machine' }, m), { releaseDays, nowMs }));
  }
  const active = items.filter(x => x.hasMiner);
  const until = active.reduce((mx, x) => Math.max(mx, x.releaseEndAt || 0), 0);
  const ok = !(errors && errors.length);
  return {
    address,
    ok,
    error: ok ? null : errors.join('; ').slice(0, 240),
    hasMiner: active.length > 0,
    positions: items,
    activePositions: active,
    releaseEndAt: until,
    protectedUntil: until ? new Date(until).toISOString() : null,
    channels: {
      v9: active.some(x => String(x.channel).startsWith('v9')),
      fstar: active.some(x => String(x.channel).startsWith('fstar')),
    },
  };
}

export function hasActiveMiner(scan) { return !!(scan && (scan.hasMiner || (scan.activePositions && scan.activePositions.length))); }

export function minerProtectionUntil(scan) {
  if (!scan) return 0;
  return Number(scan.releaseEndAt || (scan.protectedUntil ? Date.parse(scan.protectedUntil) : 0) || 0);
}

/**
 * Withdraw min-out amounts (mirror official frontends):
 *   FStar: share = lpAmount * reserve / totalSupply; minOut = share > 100 ? share * (10000-slippageBps)/10000 : 1
 *   V9:    minOut = share * (10000-slippageBps)/10000 (95% on official page)
 */
export function buildFstarWithdrawMins({ lpAmount, totalSupply, reserveFts, reserveFstar, slippageBps = 200 } = {}) {
  const lp = big(lpAmount), ts = big(totalSupply);
  if (ts <= 0n || lp <= 0n) return { minFtsOut: 1n, minFstarOut: 1n };
  const bps = BigInt(Math.max(0, Math.min(9000, Math.floor(num(slippageBps, 200)))));
  const calc = (reserve) => {
    const share = (lp * big(reserve)) / ts;
    return share > 100n ? (share * (10000n - bps)) / 10000n : 1n;
  };
  return { minFtsOut: calc(reserveFts), minFstarOut: calc(reserveFstar) };
}

export function buildV9WithdrawMins({ lpAmount, totalSupply, reserveUsdt, reserveFts, slippageBps = 500 } = {}) {
  const lp = big(lpAmount), ts = big(totalSupply);
  if (ts <= 0n || lp <= 0n) return { minUsdt: 1n, minFts: 1n };
  const bps = BigInt(Math.max(0, Math.min(9000, Math.floor(num(slippageBps, 500)))));
  const calc = (reserve) => {
    const share = (lp * big(reserve)) / ts;
    return share > 100n ? (share * (10000n - bps)) / 10000n : 1n;
  };
  return { minUsdt: calc(reserveUsdt), minFts: calc(reserveFts) };
}

/** Plan early withdraw steps for one wallet scan result. */
export function planMinerWithdraw(scan) {
  const steps = [];
  for (const pos of (scan && scan.positions) || []) {
    if (!pos.withdrawable) continue;
    if (pos.channel === 'fstar-position') {
      steps.push({ kind: 'contract', channel: pos.channel, positionId: String(pos.id), contract: 'fstar-position', method: 'withdrawPosition', args: [String(pos.id)], needMins: 'fstar', lpAmount: pos.lpAmount });
    } else if (pos.channel === 'v9-position') {
      steps.push({ kind: 'contract', channel: pos.channel, positionId: String(pos.id), contract: 'v9-position', method: 'withdrawPosition', args: [String(pos.id)], needMins: 'v9', lpAmount: pos.lpAmount });
    } else if (pos.channel === 'v9-gamelock') {
      steps.push({ kind: 'contract', channel: pos.channel, contract: 'game-lock', contractAddr: pos.contractAddr || null, method: 'withdrawGameLP', args: [], lpAmount: pos.lpAmount });
    }
  }
  return steps;
}
