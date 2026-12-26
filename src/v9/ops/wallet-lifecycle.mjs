/**
 * v1.14.0 钱包生命周期（纯逻辑，无网络 I/O）。
 *
 * 覆盖 1.txt 的以下需求:
 *   - 钱包被标记为不可用新增规则: 达到官方每日限制 → 只标记当天(UTC+8)，次日 00:00 自动取消；
 *   - 储备 1000 个钱包账号并保持稳定，暂时用不到的标为未启用(ENABLED=false / STATUS=reserve)；
 *   - 记录时间：每日场次(UTC+8 日界 + 带时间戳的入场记录)、归集/注资时间、待转出(PENDING_SWEEP)；
 *   - 第一天没转出的钱包，第二天在空闲时转出，并且不能和转入(重新注资)冲突；
 *   - 生成的钱包只有在「没有任何矿机 + 没有任何币 + 已经无法参加游戏」时才允许删除。
 *
 * 所有日期/日界一律 UTC+8 (CST)，与官方 dailyRoundLimit 的 todayRoundsDay 公式一致。
 */

export const CST_OFFSET_MS = 8 * 3600 * 1000;
export const DAY_MS = 86400 * 1000;

/** YYYY-MM-DD in UTC+8. */
export function cstDayKey(ms = Date.now()) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  try { return new Date(n + CST_OFFSET_MS).toISOString().slice(0, 10); } catch { return ''; }
}

/** Day number used by official contracts: floor((nowSec + 8h) / 86400). */
export function cstDayNumber(ms = Date.now()) {
  return Math.floor((Math.floor(Number(ms) / 1000) + 8 * 3600) / 86400);
}

/** Milliseconds timestamp of the next 00:00 UTC+8 strictly after `ms`. */
export function cstNextMidnightMs(ms = Date.now()) {
  const n = Number(ms);
  const dayStart = Math.floor((n + CST_OFFSET_MS) / DAY_MS) * DAY_MS - CST_OFFSET_MS;
  return dayStart + DAY_MS;
}

/** HH:MM in UTC+8. */
export function cstHHMM(ms = Date.now()) {
  const d = new Date(Number(ms) + CST_OFFSET_MS);
  return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
}

// ---------------- 官方每日限制 ----------------
const DAILY_LIMIT_CODES = new Set([
  'DAILY_LIMIT', 'DAILY_ROUND_LIMIT', 'DAILY_LIMIT_REACHED', 'DAILY_ROUND_LIMIT_REACHED',
  'DAILY_QUOTA_EXCEEDED', 'DAILY_ENTRY_LIMIT', 'ROUNDS_REMAINING_ZERO', 'NO_ROUNDS_REMAINING',
]);
const DAILY_LIMIT_RE = /daily\s*round\s*limit|daily\s*limit|daily\s*quota|rounds?\s*remaining|每日.*(限制|上限|已满|用完)|今日.*(已满|用完)/i;

export function isDailyLimitCode(code) {
  return DAILY_LIMIT_CODES.has(String(code || '').trim().toUpperCase());
}

export function isDailyLimitMessage(text) {
  return DAILY_LIMIT_RE.test(String(text || ''));
}

/** True when a permit-API error / chain revert means "official daily limit reached (for today)". */
export function isDailyLimitError(err) {
  if (!err) return false;
  if (isDailyLimitCode(err.code)) return true;
  const parts = [err.message, err.shortMessage, err.reason, err.info && err.info.error && err.info.error.message, err.data];
  return parts.some(p => p && isDailyLimitMessage(p));
}

export function normalizeDailyScope(scope) {
  const s = String(scope || '').trim().toLowerCase();
  if (s === 'v9' || s === 'fstar') return s;
  return 'all';
}

/**
 * Patch to mark a wallet daily-limited. 只标记当天: `DAILY_LIMITED_DAY` = 当日 UTC+8 日期，
 * `DAILY_LIMITED_UNTIL` = 次日 00:00 UTC+8 (或 ttlMs 覆盖，用于测试/自定义)。
 * 不删除记录、不改变私钥；次日由 clearExpiredDailyLimit 取消。
 */
export function dailyLimitPatch({ scope = 'all', reason = '', nowMs = Date.now(), ttlMs = 0, prevStatus = null, prevScopes = [] } = {}) {
  const unscoped = normalizeDailyScope(scope);
  let scopes = Array.isArray(prevScopes) ? prevScopes.map(normalizeDailyScope).filter(Boolean) : [];
  if (unscoped === 'all') scopes = ['all'];
  else if (!scopes.includes('all') && !scopes.includes(unscoped)) scopes.push(unscoped);
  const until = Number(ttlMs) > 0 ? Number(nowMs) + Number(ttlMs) : cstNextMidnightMs(nowMs);
  return {
    STATUS: 'daily_limited',
    DAILY_LIMITED: true,
    DAILY_LIMITED_SCOPE: scopes.join(','),
    DAILY_LIMITED_DAY: cstDayKey(nowMs),
    DAILY_LIMITED_UNTIL: new Date(until).toISOString(),
    DAILY_LIMITED_REASON: String(reason || 'daily-limit').slice(0, 200),
    DAILY_LIMITED_AT: new Date(nowMs).toISOString(),
    DAILY_LIMITED_PREV_STATUS: prevStatus || 'active',
  };
}

export function parseDailyScopes(rec) {
  const raw = rec && rec.DAILY_LIMITED_SCOPE ? String(rec.DAILY_LIMITED_SCOPE) : '';
  const out = new Set();
  for (const s of raw.split(',')) { const n = normalizeDailyScope(s); if (n) out.add(n); }
  return out;
}

/** Daily limit expires at next 00:00 UTC+8 (or custom ttl): the mark is always only for one day. */
export function isDailyLimitExpired(rec, nowMs = Date.now()) {
  if (!rec) return true;
  const untilMs = Date.parse(String(rec.DAILY_LIMITED_UNTIL || ''));
  if (Number.isFinite(untilMs)) return Number(nowMs) >= untilMs;
  const day = String(rec.DAILY_LIMITED_DAY || '');
  if (day && day !== cstDayKey(nowMs)) return true;
  return !rec.DAILY_LIMITED && String(rec.STATUS || '').toLowerCase() !== 'daily_limited';
}

/**
 * Patch that cancels an expired daily-limit mark (次日取消). Returns null when nothing changes.
 * `restoreStatus` allows the caller to restore to swept/empty when the wallet was swept while limited.
 */
export function clearDailyLimitPatch(rec, nowMs = Date.now(), { restoreStatus = null } = {}) {
  if (!rec) return null;
  const hasMark = rec.DAILY_LIMITED === true || String(rec.STATUS || '').toLowerCase() === 'daily_limited' || !!rec.DAILY_LIMITED_UNTIL || !!rec.DAILY_LIMITED_DAY;
  if (!hasMark) return null;
  if (!isDailyLimitExpired(rec, nowMs)) return null;
  let status = restoreStatus || rec.DAILY_LIMITED_PREV_STATUS || 'active';
  if (String(rec.STATUS || '').toLowerCase() === 'swept' || String(rec.STATUS || '').toLowerCase() === 'empty') status = rec.STATUS;
  return {
    STATUS: status,
    DAILY_LIMITED: false,
    clearDaily: true,
  };
}

export function clearDailyLimitFields(rec) {
  if (!rec) return rec;
  delete rec.DAILY_LIMITED;
  delete rec.DAILY_LIMITED_SCOPE;
  delete rec.DAILY_LIMITED_DAY;
  delete rec.DAILY_LIMITED_UNTIL;
  delete rec.DAILY_LIMITED_REASON;
  delete rec.DAILY_LIMITED_AT;
  delete rec.DAILY_LIMITED_PREV_STATUS;
  return rec;
}

// ---------------- 钱包角色 / 储备 ----------------
export function isGameRecord(w) {
  return !!(w && (w.ROLE === 'game' || w.MANAGED === true || w.ORIGIN === 'auto-created' || w.ORIGIN === 'reserve'));
}

/** 储备钱包 = 储备池里的游戏钱包（RESERVE=true / STATUS=reserve / ORIGIN=reserve 且 ENABLED=false）。
 *  注意: 已停用(disabled)的游戏钱包不等同于储备钱包(仍可被安全清理/人工处置)。 */
export function isReserveRecord(w) {
  if (!isGameRecord(w)) return false;
  const st = String(w.STATUS || '').toLowerCase();
  if (w.RESERVE === true || st === 'reserve') return true;
  return w.ENABLED === false && w.ORIGIN === 'reserve';
}

/** 在岗(名单内)游戏钱包: 启用的游戏钱包，排除隔离/已删除/储备。包含 swept/empty/daily_limited(占位，次日恢复)。 */
export function isRosterRecord(w) {
  if (!isGameRecord(w) || isReserveRecord(w)) return false;
  const st = String(w.STATUS || '').toLowerCase();
  if (st === 'quarantined' || st === 'deleted' || st === 'retired') return false;
  return w.ENABLED !== false;
}

export function rosterCount(wallets) {
  return (wallets || []).filter(isRosterRecord).length;
}

export function reserveCount(wallets) {
  return (wallets || []).filter(isReserveRecord).length;
}

/** How many reserve wallet records must be generated to keep the reserve stable at `target`. */
export function planReserveTopUp(wallets, target) {
  const t = Math.max(0, Math.floor(Number(target) || 0));
  if (t <= 0) return 0;
  return Math.max(0, t - reserveCount(wallets));
}

export function makeReserveRecord({ address, privateKey, referrer = null, fundedBy = null, nowMs = Date.now() } = {}) {
  return {
    PRIVATE_KEY: String(privateKey || '').replace(/^0x/i, ''),
    ADDRESS: address,
    REFERRER: referrer || '0x0000000000000000000000000000000000000000',
    ROLE: 'game', ORIGIN: 'reserve', MANAGED: true,
    ENABLED: false, STATUS: 'reserve', RESERVE: true,
    FUNDED_BY: fundedBy || '', SOURCE: fundedBy || '',
    CREATED_AT: new Date(nowMs).toISOString(),
  };
}

// ---------------- 安全删除条件 ----------------
/**
 * 生成的钱包只有同时满足以下条件才允许删除:
 *   1) 它确实是脚本生成的游戏钱包，且已无法参加游戏(隔离/封禁/停用)；
 *   2) 链上没有任何矿机(V9 母币与 FStar 子币都扫描，且扫描必须成功)；
 *   3) 所有币(BNB + 配置的 ERC20 代币)余额都 ≤ 灰尘阈值；
 *   4) 记录里没有未结束的矿机保护期(MINER_UNTIL 晚于当前时间)。
 * @returns {{ok:boolean, code:string, reasons:string[]}}
 */
export function canDeleteWallet({ record, balances = null, dustWei = {}, miners = null, nowMs = Date.now() } = {}) {
  const reasons = [];
  if (!record || !/^0x[a-fA-F0-9]{40}$/.test(String(record.ADDRESS || ''))) return { ok: false, code: 'BAD_RECORD', reasons: ['记录无效'] };
  if (!isGameRecord(record)) return { ok: false, code: 'NOT_GAME_WALLET', reasons: ['不是脚本生成的游戏钱包(列表/资金账户永不删除)'] };
  if (record.PROTECTED === true) return { ok: false, code: 'PROTECTED', reasons: ['受保护账户'] };
  const st = String(record.STATUS || '').toLowerCase();
  const cannotParticipate = st === 'quarantined' || record.QUARANTINED === true || st === 'disabled' || record.RETIRED === true || record.ENABLED === false && st !== 'reserve';
  if (!cannotParticipate) reasons.push('仍可参加游戏(只有已隔离/封禁/停用的钱包才允许删除)');
  if (record.MINER_UNTIL) {
    const until = Date.parse(String(record.MINER_UNTIL));
    if (Number.isFinite(until) && until > Number(nowMs)) reasons.push(`矿机释放期未结束(保护至 ${record.MINER_UNTIL})`);
  }
  if (record.MINER_ACTIVE === true) reasons.push('记录显示仍有在产矿机');
  // 矿机扫描结果: 必须明确成功且无任何矿机
  if (!miners || miners.ok !== true) {
    reasons.push(`无法确认链上无矿机(${miners && miners.error ? miners.error : '未扫描'})`);
  } else if (miners.hasMiner) {
    reasons.push(`仍有 ${miners.positions ? miners.positions.length : '?'} 个矿机仓位(需先撤仓至释放结束或提前撤仓)`);
  }
  // 余额: 必须全部读取成功且不超过灰尘
  if (!balances || balances.ok !== true) {
    reasons.push(`无法确认钱包已无余额(${balances && balances.error ? balances.error : '未读取'})`);
  } else {
    const native = BigInt(balances.nativeWei ?? balances.bnbWei ?? 0n);
    const nativeDust = BigInt(dustWei.BNB ?? dustWei.native ?? 0n);
    if (native > nativeDust) reasons.push(`仍有 BNB ${native.toString()} wei > 灰尘阈值 ${nativeDust.toString()}`);
    for (const [sym, balRaw] of Object.entries(balances.tokens || {})) {
      const bal = BigInt(balRaw || 0n);
      const dust = BigInt(dustWei[sym] ?? 0n);
      if (bal > dust) reasons.push(`仍有 ${sym} ${bal.toString()} > 灰尘阈值 ${dust.toString()}`);
    }
    if (balances.balancesOk === false) reasons.push(balances.balanceError || '部分代币余额读取失败');
  }
  return { ok: reasons.length === 0, code: reasons.length ? 'NOT_SAFE' : 'ok', reasons };
}

// ---------------- 归集/注资 时间与待转出 ----------------
export function parseTimeMs(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

/** 记录是否标记为「待转出」(第一天未转出，需次日空闲时补转出)。 */
export function isPendingSweepRecord(rec) {
  return !!(rec && (rec.PENDING_SWEEP === true || String(rec.STATUS || '').toLowerCase() === 'pending_sweep'));
}

/**
 * 发现「第一天没有转出」的钱包: 在岗游戏钱包，上次注资/创建发生在更早的 UTC+8 日期，
 * 且没有在注资之后成功归集的记录(SWEPT_AT 早于 LAST_FUNDED_AT 或缺失) → 应在次日空闲时转出。
 */
export function findMissedSweeps(wallets, nowMs = Date.now()) {
  const today = cstDayKey(nowMs);
  const out = [];
  for (const w of wallets || []) {
    if (!isGameRecord(w) || isReserveRecord(w) || w.PROTECTED === true) continue;
    if (String(w.STATUS || '').toLowerCase() === 'quarantined') continue;
    if (isPendingSweepRecord(w)) continue;
    const fundedAt = parseTimeMs(w.LAST_FUNDED_AT) || parseTimeMs(w.REACTIVATED_AT) || parseTimeMs(w.CREATED_AT);
    if (!fundedAt) continue;
    const fundedDay = cstDayKey(fundedAt);
    if (!fundedDay || fundedDay >= today) continue;                 // 今天才注资/创建 → 不是昨天遗留
    const sweptAt = parseTimeMs(w.SWEPT_AT);
    if (sweptAt && sweptAt >= fundedAt) continue;                   // 注资后已成功转出
    if (String(w.STATUS || '').toLowerCase() === 'swept' || String(w.STATUS || '').toLowerCase() === 'empty') {
      // 已归集状态但 SWEPT_AT 不可解析/早于注资 → 保守视为待转出
      if (sweptAt) continue;
    }
    out.push(w.ADDRESS);
  }
  return out;
}

export function pendingSweepPatch(nowMs = Date.now(), error = '') {
  return {
    PENDING_SWEEP: true,
    PENDING_SWEEP_SINCE: new Date(nowMs).toISOString(),
    SWEEP_FAILED_AT: new Date(nowMs).toISOString(),
    SWEEP_LAST_ERROR: String(error || '').slice(0, 200),
  };
}

export function sweepSuccessPatch({ nowMs = Date.now(), trigger = 'manual', target = '', status = 'swept', quarantined = false, prevStatus = 'active' } = {}) {
  const at = new Date(nowMs).toISOString();
  const patch = {
    SWEPT_AT: at,
    LAST_SWEEP_AT: at,
    SWEEP_DAY: cstDayKey(nowMs),
    SWEEP_TRIGGER: trigger,
    SWEEP_TARGET: target,
    PENDING_SWEEP: false,
    SWEEP_ATTEMPTS: 0,
    SWEEP_LAST_ERROR: undefined,
  };
  if (quarantined) { patch.QUARANTINE_SWEEP_AT = at; } else { patch.STATUS = status === 'swept' ? 'swept' : 'empty'; }
  if (prevStatus && !quarantined) patch.DAILY_LIMITED_PREV_STATUS = status === 'swept' ? 'swept' : 'empty';
  return patch;
}

export function fundSuccessPatch({ nowMs = Date.now(), funder = '' } = {}) {
  const at = new Date(nowMs).toISOString();
  return {
    STATUS: 'active', ENABLED: true,
    REACTIVATED_AT: at, LAST_FUNDED_AT: at, FUND_DAY: cstDayKey(nowMs), LAST_FUNDED_BY: funder,
    PENDING_SWEEP: false, DAILY_LIMITED: false,
  };
}

/** 重新注资前必须确认: 该钱包没有待转出、没有被转出/注资锁占用。 */
export function blocksFunding(rec, { transferBusy = false } = {}) {
  if (transferBusy) return 'transfer-busy';
  if (isPendingSweepRecord(rec)) return 'pending-sweep';
  return null;
}
