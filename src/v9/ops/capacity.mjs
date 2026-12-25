/**
 * v1.12.0 资源不足提醒（代理数 P / 每代理安全容量 C / 活跃钱包数 W）。
 *
 * 依据：单机房 IP 短时间窗约 6–8 次 permit 触发 CAPTCHA_REQUIRED（IP 级频控）。
 * 配置了每代理安全容量 C（保守默认 6）后：承载上限 = P × C。
 * 若 P × C < W（或未来一个时间窗的发证需求 > P × C），必须明确提醒：
 *   当前 P、W、C、缺口、建议补充代理数 / 减少钱包数、继续运行的排队/冷却/CAPTCHA 风险。
 * 提醒策略 policy:
 *   - warn     : 仅告警，继续运行（调度器仍按每代理容量排队，不会在同一 IP 超额发证）
 *   - throttle : 自动排队节流到代理容量（只放行前 P×C 个钱包，其余入队等待）
 *   - block    : 阻止启动，等待用户确认（CAPACITY_ACK=true 可显式确认后继续）
 */
export const CAPACITY_POLICIES = Object.freeze(['warn', 'throttle', 'block']);

export function normalizeCapacityPolicy(policy) {
  const s = String(policy || '').trim().toLowerCase();
  return CAPACITY_POLICIES.includes(s) ? s : 'warn';
}

function countUsableProxies(proxies) {
  if (proxies === null || proxies === undefined) return 0;
  if (typeof proxies === 'number') return Math.max(0, Math.floor(proxies));
  if (!Array.isArray(proxies)) return 0;
  return proxies.filter((p) => p === true || (p && p.usable !== false && p.usable !== 0 && !p.banned)).length;
}

/**
 * @param {object} opts
 * @param {number} opts.wallets    active wallet count W
 * @param {Array|number} opts.proxies usable proxies (array of {usable}|boolean, or a count P)
 * @param {number} [opts.capacity=6] per-proxy safe capacity C
 * @param {string} [opts.policy='warn']
 * @param {number} [opts.windowDemand=0] expected permits needed in one window (optional)
 */
export function evaluateCapacity({ wallets = 0, proxies = [], capacity = 6, policy = 'warn', windowDemand = 0 } = {}) {
  const C = Math.max(1, Math.floor(Number(capacity) || 6));
  const P = countUsableProxies(proxies);
  const W = Math.max(0, Math.floor(Number(wallets) || 0));
  const demand = Math.max(0, Math.ceil(Number(windowDemand) || 0));
  const pol = normalizeCapacityPolicy(policy);
  const totalCapacity = P * C;
  const neededProxies = W > 0 ? Math.ceil(W / C) : 0;
  const neededForDemand = demand > 0 ? Math.ceil(demand / C) : 0;
  const gapProxies = Math.max(0, neededProxies - P);
  const gapSlots = Math.max(0, W - totalCapacity);
  const demandGap = Math.max(0, demand - totalCapacity);
  const insufficient = gapSlots > 0 || demandGap > 0;
  let severity = 'ok';
  if (insufficient) {
    if (P === 0) severity = 'critical';
    else if (gapSlots >= W || gapProxies >= Math.max(1, Math.ceil(neededProxies / 2)) || demandGap >= Math.max(1, C)) severity = 'high';
    else severity = 'medium';
  }
  let action = 'none';
  if (insufficient) action = pol === 'block' ? 'block' : pol === 'throttle' ? 'throttle' : 'warn';
  const suggestAddProxies = Math.max(gapProxies, demandGap > 0 ? neededForDemand - P : 0);
  const activeLimit = Math.min(W, totalCapacity);
  const queued = Math.max(0, W - activeLimit);
  const suggestReduceWallets = gapSlots;
  let message;
  if (!insufficient) {
    message = `资源充足: 可用代理 P=${P}, 活跃钱包 W=${W}, 每代理安全容量 C=${C} -> 承载 ${totalCapacity} >= ${W}`;
  } else {
    const risk = action === 'throttle'
      ? `已按策略自动排队节流: 仅放行 ${activeLimit} 个钱包, 其余 ${queued} 个排队等待, 不会在同一 IP 超额发证`
      : action === 'block'
        ? '按策略阻止启动，等待确认 (CAPACITY_ACK=true 可确认继续)'
        : `继续运行将导致排队/冷却/CAPTCHA 风险上升 (调度器仍按每代理容量 C 排队, 不会在同一 IP 超额发证)`;
    message = `资源不足: 可用代理 P=${P}, 活跃钱包 W=${W}, 每代理安全容量 C=${C} -> 承载上限 ${totalCapacity} < 需求 ${Math.max(W, demand)}; `
      + `缺口 ${Math.max(gapSlots, demandGap)} 个发证位(需再补 ${suggestAddProxies} 个代理 或 减少 ${suggestReduceWallets} 个钱包); ${risk}`;
  }
  return {
    insufficient, severity, policy: pol, action,
    P, W, C, windowDemand: demand,
    totalCapacity, neededProxies, neededForDemand,
    gapProxies, gapSlots, demandGap, suggestAddProxies, suggestReduceWallets,
    activeLimit, queued, message,
  };
}

/** One-line CLI alert text (used for console + alerts.jsonl). */
export function formatCapacityAlert(ev) {
  return `[ALERT][CAPACITY] ${ev.message}`;
}
