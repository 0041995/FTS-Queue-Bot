import { formatUnits, parseUnits } from 'ethers';

/**
 * Pure on-chain economic preflight. No network or signing here.
 * All reasons are explicit; the caller must stop on any failed guard.
 */
export function evaluateEntryGuards(state, opts = {}) {
  const reasons = [];
  const roomNumber = Number(opts.room);
  const room = state?.rooms?.find((r) => Number(r.room) === roomNumber);
  const nowMs = opts.nowMs ?? Date.now();
  const dayKey = opts.dayKey || new Date(nowMs).toISOString().slice(0, 10);
  const maxTicketUsd = Number(opts.maxTicketUsdPerEntry ?? 10);
  const maxDailyEntries = Number(opts.maxEntriesPerInstancePerDay ?? 1);
  const localEntries = Array.isArray(opts.localEntries) ? opts.localEntries : [];

  if (state?.riskOk === false || (state?.riskCircuitTripped == null && opts.blockIfRiskUnknown !== false)) {
    reasons.push({ code: 'RISK_UNKNOWN', message: '无法读取链上风控熔断状态，按失败关闭处理' });
  }
  if (state?.riskCircuitTripped === true) {
    reasons.push({ code: 'RISK_CIRCUIT_TRIPPED', message: '链上风控全局熔断中，暂停入场' });
  }
  if (!room) {
    reasons.push({ code: 'ROOM_NOT_FOUND', message: `房间 ${roomNumber} 不在当前链上 roomCount 范围内` });
    return { ok: false, reasons };
  }
  if (!room.enabled) reasons.push({ code: 'ROOM_DISABLED', message: `房间 ${roomNumber} 当前未启用` });
  if (room.expectedRound == null || BigInt(room.expectedRound) === 0n) {
    reasons.push({ code: 'NO_ACTIVE_ROUND', message: `房间 ${roomNumber} 当前没有可入场轮次` });
  }
  if (!(room.dailyRoundLimit > 0) || Number(room.todayRounds) >= Number(room.dailyRoundLimit)) {
    reasons.push({ code: 'DAILY_ROUND_LIMIT_REACHED', message: `房间 ${roomNumber} 今日全局轮次额度已满 (${room.todayRounds}/${room.dailyRoundLimit})` });
  }
  const ticketUsd = Number(formatUnits(BigInt(room.ticketWei ?? room.ticketPrice ?? 0), 18));
  if (!(ticketUsd > 0) || ticketUsd > maxTicketUsd) {
    reasons.push({ code: 'TICKET_ABOVE_LIMIT', message: `门票 ${ticketUsd} USDT 超出本地单次上限 ${maxTicketUsd} USDT` });
  }
  if (maxTicketUsd > 0 && ticketUsd > 0) {
    const minBalance = parseUnits(String(maxTicketUsd), 18);
    if (opts.usdtBalanceWei != null && BigInt(opts.usdtBalanceWei) < parseUnits(ticketUsd.toString(), 18)) {
      reasons.push({ code: 'INSUFFICIENT_USDT', message: 'USDT 余额不足以支付门票' });
    }
    void minBalance;
  }
  const sameRound = localEntries.filter((e) => Number(e.room) === roomNumber && String(e.round) === String(room.expectedRound) && e.status !== 'failed');
  if (sameRound.length > 0) {
    reasons.push({ code: 'ALREADY_ENTERED_ROUND', message: '本地记录显示该钱包已入场本轮（每轮每地址一次）' });
  }
  const today = localEntries.filter((e) => e.dayKey === dayKey && e.status !== 'failed');
  if (today.length >= maxDailyEntries) {
    reasons.push({ code: 'LOCAL_DAILY_LIMIT_REACHED', message: `实例今日入场次数已达上限 ${maxDailyEntries}` });
  }
  return { ok: reasons.length === 0, reasons, ticketUsd, dayKey };
}

export function evaluateApproval(allowanceWei, ticketWei, maxApprovalWei) {
  const allowance = BigInt(allowanceWei);
  const ticket = BigInt(ticketWei);
  const max = BigInt(maxApprovalWei);
  if (ticket <= 0n) return { ok: false, code: 'INVALID_TICKET', message: '门票金额无效' };
  if (allowance >= ticket) return { ok: true, needed: false, amount: 0n };
  if (ticket > max) return { ok: false, code: 'APPROVAL_CAP', message: '门票超过本地授权上限，拒绝授权' };
  return { ok: true, needed: true, amount: ticket };
}

export function validatePermit(data, expected = {}) {
  const fail = (code, message) => {
    const err = new Error(message);
    err.code = code;
    throw err;
  };
  if (!data || typeof data !== 'object' || !data.permit || typeof data.permit !== 'object') {
    fail('PERMIT_INVALID', '许可响应缺少 permit');
  }
  const p = data.permit;
  const player = String(p.player || '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(player)) fail('PERMIT_INVALID', '许可 player 地址无效');
  if (expected.wallet && player.toLowerCase() !== String(expected.wallet).toLowerCase()) {
    fail('PERMIT_BINDING_MISMATCH', '许可 player 与请求钱包不一致');
  }
  const room = Number(p.room);
  if (!Number.isInteger(room) || room < 0 || room > 255) fail('PERMIT_INVALID', '许可 room 无效');
  if (expected.room != null && room !== Number(expected.room)) fail('PERMIT_BINDING_MISMATCH', '许可 room 与请求房间不一致');
  const decimal = (v) => {
    if (typeof v === 'bigint') return v >= 0n ? v.toString() : null;
    if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
    if (typeof v === 'string' && /^\d+$/.test(v)) return v;
    return null;
  };
  const round = decimal(p.round);
  const expiry = decimal(p.expiry);
  const nonce = decimal(p.nonce);
  if (round == null) fail('PERMIT_INVALID', '许可 round 不是非负十进制整数');
  if (expiry == null) fail('PERMIT_INVALID', '许可 expiry 不是非负十进制整数');
  if (nonce == null) fail('PERMIT_INVALID', '许可 nonce 不是非负十进制整数');
  if (typeof data.signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data.signature) || data.signature.length <= 2 || data.signature.length % 2 !== 0) {
    fail('PERMIT_INVALID', '许可 signature 格式无效');
  }
  if (expected.expectedRound != null && round !== String(expected.expectedRound)) {
    fail('PERMIT_ROUND_MISMATCH', '许可 round 与当前链上 expectedRound 不一致');
  }
  const nowSec = expected.nowSec ?? Math.floor(Date.now() / 1000);
  if (BigInt(expiry) <= BigInt(nowSec)) fail('PERMIT_EXPIRED', '许可已过期');
  return {
    permit: { player, room, round, expiry, nonce },
    signature: data.signature,
  };
}

export function normalizeRoomForUi(room) {
  let status = 'unknown';
  if (!room.enabled) status = 'disabled';
  else if (room.expectedRound == null || BigInt(room.expectedRound) === 0n) status = 'no_round';
  else if (room.dailyRoundLimit > 0 && Number(room.todayRounds) >= Number(room.dailyRoundLimit)) status = 'daily_full';
  else status = 'open';
  const label = room.label || ({ 0: '10U 房', 1: '50U 房', 2: '100U 房' }[room.room] ?? `房间 #${room.room}`);
  return {
    room: room.room,
    label,
    enabled: Boolean(room.enabled),
    ticketUsd: room.ticketUsd,
    ticketWei: String(room.ticketWei),
    maxCapacity: room.maxCapacity,
    winnerCount: room.winnerCount,
    loserAirdropUsd: room.loserAirdropUsd,
    quotaThresholdUsd: room.quotaThresholdUsd,
    dailyRoundLimit: room.dailyRoundLimit,
    todayRounds: room.todayRounds,
    currentRound: room.currentRound == null ? null : String(room.currentRound),
    expectedRound: room.expectedRound == null ? null : String(room.expectedRound),
    hasActiveRound: room.expectedRound != null && BigInt(room.expectedRound) > 0n,
    status,
    fetchedAtBlock: room.fetchedAtBlock ?? null,
  };
}
