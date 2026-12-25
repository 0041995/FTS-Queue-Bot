/**
 * v1.12.0 节点静默失败检测与切换（纯逻辑 + 注入式异步核验，无网络 I/O）。
 *
 * 静默失败定义（HTTP 200 但结果不可信）:
 *   - 空返回 / 结构异常（result 缺失、null、'0x'、malformed）
 *   - sendRawTransaction 返回 hash 但链上无回执 / 长期 pending / 被丢弃
 *   - receipt status=0
 *   - eth_call 返回可疑空值 / 与第二节点或订阅状态不一致
 *   - nonce 未推进
 *   - 节点限流伪装成成功（HTTP 200 + result 里塞了 error / rate limit 文本）
 *
 * 原则: 所有关键操作「发出后核验」; 判定静默失败 → 标记节点失败、冷却/切换；若交易可能已广播，
 * 重试前必须按 txHash / pending nonce 查链上状态（reconcilePendingTx），防止重复发送/双花/重复入场。
 */

export const SILENT_KINDS = Object.freeze({
  OK: 'ok',
  EMPTY_RESULT: 'empty-result',
  MALFORMED_RESULT: 'malformed-result',
  RATE_LIMIT_AS_SUCCESS: 'rate-limit-as-success',
  RECEIPT_MISSING: 'receipt-missing',
  RECEIPT_STATUS_ZERO: 'receipt-status-zero',
  NONCE_NOT_ADVANCED: 'nonce-not-advanced',
  STATE_STALE: 'state-stale',
  STATE_MISMATCH: 'state-mismatch',
  TX_HASH_MISMATCH: 'tx-hash-mismatch',
});

const RESULT_REQUIRED = new Set([
  'eth_blockNumber', 'eth_chainId', 'eth_getBalance', 'eth_getTransactionCount', 'eth_getCode',
  'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_sendRawTransaction', 'eth_getBlockByNumber',
  'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_maxPriorityFeePerGas',
]);
const HEX_REQUIRED = new Set(['eth_blockNumber', 'eth_gasPrice', 'eth_estimateGas', 'eth_maxPriorityFeePerGas']);

/**
 * Classify a JSON-RPC outcome for silent-failure signals.
 * @returns {{silent:boolean, ok:boolean, kind:string, detail?:string}}
 */
export function classifyRpcOutcome({ method, result, error = null, httpStatus = 200 } = {}) {
  const m = String(method || '');
  if (error) return { silent: false, ok: false, kind: 'rpc-error', detail: String(error.message || error.code || '').slice(0, 160) };
  if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) return { silent: false, ok: false, kind: 'http-error', detail: 'HTTP ' + httpStatus };
  if (result === undefined) return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: 'result 缺失' };
  if (result === null) {
    if (m === 'eth_getTransactionReceipt' || m === 'eth_getTransactionByHash' || m === 'eth_getBlockByNumber') {
      return { silent: false, ok: false, kind: 'not-found', detail: 'null' };
    }
    if (RESULT_REQUIRED.has(m)) return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: 'result=null' };
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  if (typeof result === 'string') {
    const s = result.trim();
    if (/rate.?limit|too many requests|over rate/i.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.RATE_LIMIT_AS_SUCCESS, detail: s.slice(0, 120) };
    if (s === '') return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: 'empty string' };
    if (m === 'eth_sendRawTransaction') {
      if (!/^0x[0-9a-fA-F]{64}$/.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: 'tx hash 格式异常: ' + s.slice(0, 40) };
      return { silent: false, ok: true, kind: SILENT_KINDS.OK };
    }
    if (s === '0x' && (m === 'eth_call' || m === 'eth_blockNumber' || m === 'eth_getBalance' || m === 'eth_getTransactionCount' || m === 'eth_getCode' || m === 'eth_chainId' || m === 'eth_estimateGas' || m === 'eth_gasPrice')) {
      return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: '0x' };
    }
    if (HEX_REQUIRED.has(m) && !/^0x[0-9a-fA-F]+$/.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: s.slice(0, 60) };
    if (m === 'eth_chainId' && s === '0x0') return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: 'chainId=0x0' };
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  if (typeof result === 'object') {
    const msg = String((result && result.error && result.error.message) || (result && result.message) || '');
    if ((result && result.error) || /rate.?limit|too many requests/i.test(msg)) {
      return { silent: true, ok: false, kind: SILENT_KINDS.RATE_LIMIT_AS_SUCCESS, detail: msg.slice(0, 120) };
    }
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  return { silent: false, ok: true, kind: SILENT_KINDS.OK };
}

/** Per-node silent-failure bookkeeping. Consecutive silent failures beyond threshold → node cooldown. */
export class SilentFailureTracker {
  constructor({ threshold = 2, cooldownMs = 60000, now = () => Date.now() } = {}) {
    this.threshold = Math.max(1, Math.floor(Number(threshold) || 2));
    this.cooldownMs = Math.max(1000, Number(cooldownMs) || 60000);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.nodes = new Map();
  }

  _rec(nodeId) {
    const id = String(nodeId || 'unknown');
    if (!this.nodes.has(id)) {
      this.nodes.set(id, { nodeId: id, total: 0, streak: 0, successes: 0, cooldownUntil: 0, cooldownCount: 0, byKind: {}, last: null });
    }
    return this.nodes.get(id);
  }

  report(nodeId, kind, detail = '') {
    const rec = this._rec(nodeId);
    const now = this.now();
    rec.total++;
    rec.streak++;
    rec.byKind[kind] = (rec.byKind[kind] || 0) + 1;
    rec.last = { kind, detail: String(detail || '').slice(0, 200), at: now };
    if (rec.streak >= this.threshold) {
      rec.cooldownUntil = Math.max(rec.cooldownUntil, now + this.cooldownMs);
      rec.cooldownCount++;
      rec.streak = 0;
    }
    return rec;
  }

  success(nodeId) {
    const rec = this._rec(nodeId);
    rec.streak = 0;
    rec.successes++;
    return rec;
  }

  isCooling(nodeId) {
    const rec = this.nodes.get(String(nodeId || 'unknown'));
    return Boolean(rec && rec.cooldownUntil > this.now());
  }

  cooldownLeft(nodeId) {
    const rec = this.nodes.get(String(nodeId || 'unknown'));
    return rec ? Math.max(0, rec.cooldownUntil - this.now()) : 0;
  }

  score(nodeId) {
    const rec = this.nodes.get(String(nodeId || 'unknown'));
    if (!rec) return 0;
    return rec.total - rec.successes * 0.1;
  }

  stats() {
    return [...this.nodes.values()].map((r) => ({ ...r, byKind: { ...r.byKind }, last: r.last ? { ...r.last } : null }));
  }
}

export function defaultEqual(a, b) {
  const norm = (v) => {
    if (v === null || v === undefined) return String(v);
    if (typeof v === 'bigint') return 'b:' + v.toString();
    if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return typeof v + ':' + String(v);
    if (Array.isArray(v) || (typeof v === 'object' && typeof v.length === 'number')) return '[' + Array.from(v, norm).join(',') + ']';
    if (typeof v === 'object') {
      try { return JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? 'b:' + x.toString() : x)); } catch { return String(v); }
    }
    return String(v);
  };
  return norm(a) === norm(b);
}

/**
 * Cross-check a critical read against a second source (another node / subscription / event log).
 * Secondary failure never breaks the primary read; a value mismatch is reported as state-mismatch.
 */
export async function crossCheckRead({ primary, secondary, equal = defaultEqual, label = null } = {}) {
  if (typeof primary !== 'function') throw new Error('crossCheckRead 需要 primary()');
  let a;
  try { a = await primary(); } catch (e) { return { ok: false, kind: 'primary-error', label, error: String(e && e.message || e) }; }
  if (typeof secondary !== 'function') return { ok: true, value: a, crossChecked: false, label };
  let b;
  try { b = await secondary(); } catch (e) { return { ok: true, value: a, crossChecked: false, label, secondaryError: String(e && e.message || e).slice(0, 160) }; }
  if (!equal(a, b)) return { ok: false, kind: SILENT_KINDS.STATE_MISMATCH, label, primary: a, secondary: b };
  return { ok: true, value: a, crossChecked: true, label };
}

export function normalizeReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const status = typeof receipt.status === 'string' ? parseInt(receipt.status, 16) : Number(receipt.status);
  const blockNumber = typeof receipt.blockNumber === 'string' ? parseInt(receipt.blockNumber, 16) : Number(receipt.blockNumber);
  const gasUsed = receipt.gasUsed !== undefined ? BigInt(receipt.gasUsed) : null;
  const priceRaw = receipt.effectiveGasPrice !== undefined && receipt.effectiveGasPrice !== null ? receipt.effectiveGasPrice : receipt.gasPrice;
  const effectiveGasPrice = priceRaw !== undefined && priceRaw !== null ? BigInt(priceRaw) : null;
  const txHash = receipt.transactionHash || receipt.hash || null;
  return { status: Number.isFinite(status) ? status : null, blockNumber: Number.isFinite(blockNumber) ? blockNumber : null, gasUsed, effectiveGasPrice, txHash };
}

/** Verify a receipt: status must be success, blockNumber must be positive, hash must match (when expected). */
export function verifyReceipt(receipt, { expectedStatus = 1, expectTxHash = null } = {}) {
  const r = normalizeReceipt(receipt);
  if (!r) return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: 'receipt 不存在' };
  if (r.status !== expectedStatus) return { ok: false, kind: SILENT_KINDS.RECEIPT_STATUS_ZERO, detail: `status=${r.status}`, receipt: r };
  if (!(r.blockNumber > 0)) return { ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: 'blockNumber 无效', receipt: r };
  if (expectTxHash && r.txHash && String(r.txHash).toLowerCase() !== String(expectTxHash).toLowerCase()) {
    return { ok: false, kind: SILENT_KINDS.TX_HASH_MISMATCH, detail: `receipt=${r.txHash} expected=${expectTxHash}`, receipt: r };
  }
  return { ok: true, receipt: r };
}

/**
 * "发出后核验": poll a receipt by txHash, then check status/blockNumber/nonce advance/state predicate.
 * getReceipt gets a raw or ethers receipt (or null). getLatestNonce is optional (nonce must become > expectedNonce).
 */
export async function verifyTransaction({
  txHash, getReceipt, getLatestNonce = null, expectedNonce = null, checkState = null,
  timeoutMs = 30000, pollMs = 500, sleepFn = null,
} = {}) {
  const sleep = typeof sleepFn === 'function' ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let lastReceipt = null;
  for (;;) {
    try { lastReceipt = await getReceipt(txHash); } catch { lastReceipt = null; }
    if (lastReceipt) break;
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  if (lastReceipt) {
    const v = verifyReceipt(lastReceipt, { expectedStatus: 1, expectTxHash: txHash });
    if (!v.ok) return { ok: false, kind: v.kind, detail: v.detail, receipt: v.receipt };
    if (typeof checkState === 'function') {
      let stateOk = false;
      try { stateOk = Boolean(await checkState(v.receipt)); } catch { stateOk = false; }
      if (!stateOk) return { ok: false, kind: SILENT_KINDS.STATE_MISMATCH, detail: '链上状态未按预期变化', receipt: v.receipt };
    }
    if (expectedNonce !== null && typeof getLatestNonce === 'function') {
      try {
        const latest = Number(await getLatestNonce());
        if (Number.isFinite(latest) && latest <= Number(expectedNonce)) {
          return { ok: false, kind: SILENT_KINDS.NONCE_NOT_ADVANCED, detail: `latest nonce=${latest} <= ${expectedNonce}`, receipt: v.receipt };
        }
      } catch { /* inconclusive */ }
    }
    return { ok: true, receipt: v.receipt };
  }
  // No receipt within the window → decide whether the node is silently failing or the tx is truly absent.
  let latest = null, pending = null;
  if (typeof getLatestNonce === 'function') { try { latest = Number(await getLatestNonce()); } catch { latest = null; } }
  if (expectedNonce !== null && latest !== null && Number.isFinite(latest) && latest > Number(expectedNonce)) {
    return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: 'nonce 已推进但回执缺失(可能已上链, 需换节点按 txHash 核验, 不得重发)', nonceAdvanced: true };
  }
  return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: '等待回执超时', nonceAdvanced: false, latest, pending };
}

/**
 * Before any retry after a timeout/ambiguous broadcast: look up the tx on chain by hash and pending/latest nonce.
 * status: confirmed | reverted | pending | dropped | unknown
 */
export async function reconcilePendingTx({ txHash, nonce, getReceipt, getTransaction = null, getLatestNonce = null, getPendingNonce = null } = {}) {
  let receipt = null;
  try { receipt = await getReceipt(txHash); } catch { receipt = null; }
  if (receipt) {
    const v = verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: txHash });
    if (v.ok) return { status: 'confirmed', receipt: v.receipt };
    if (v.kind === SILENT_KINDS.RECEIPT_STATUS_ZERO) return { status: 'reverted', receipt: v.receipt };
    return { status: 'unknown', receipt: v.receipt, detail: v.detail };
  }
  let latest = null, pending = null;
  if (typeof getLatestNonce === 'function') { try { latest = Number(await getLatestNonce()); } catch { latest = null; } }
  if (typeof getPendingNonce === 'function') { try { pending = Number(await getPendingNonce()); } catch { pending = null; } }
  const hasNonce = nonce !== null && nonce !== undefined && Number.isFinite(Number(nonce));
  if (hasNonce) {
    // nonce 是最权威的信号: latest 已推进 → 该 nonce 的交易已上链(回执可能被本节点隐藏)
    if (latest !== null && Number.isFinite(latest) && latest > Number(nonce)) {
      return { status: 'confirmed', receipt: null, detail: 'latest nonce 已推进(回执可能被该节点隐藏)' };
    }
    if (pending !== null && Number.isFinite(pending) && pending > Number(nonce)) {
      // 仍在 mempool: 若节点能查到该 tx 则确认在途; 查不到则是被该节点私吞(nonce 被占用但别的节点看不到)
      if (typeof getTransaction === 'function') {
        try { const t = await getTransaction(txHash); if (t) return { status: 'pending', detail: `pending nonce=${pending} > ${nonce}` }; } catch { /* ignore */ }
        return { status: 'pending', detail: `pending nonce=${pending} > ${nonce}(本节点查不到 tx, 可能在途或私有 mempool)` };
      }
      return { status: 'pending', detail: `pending nonce=${pending} > ${nonce}` };
    }
    if (pending !== null && latest !== null && pending <= Number(nonce) && latest <= Number(nonce)) {
      if (typeof getTransaction === 'function') {
        try { const t = await getTransaction(txHash); if (t) return { status: 'pending', detail: 'tx 在 mempool 中' }; } catch { /* ignore */ }
      }
      return { status: 'dropped', detail: `链上无回执且 nonce 未推进(latest=${latest}, pending=${pending})` };
    }
    return { status: 'unknown', latest, pending };
  }
  if (typeof getTransaction === 'function') {
    try { const t = await getTransaction(txHash); if (t) return { status: 'pending', detail: 'tx 在 mempool 中' }; } catch { /* ignore */ }
  }
  return { status: 'dropped', detail: '链上无回执且无 tx 记录(无 nonce 信息)' };
}

/** In-memory registry preventing duplicate broadcast of the same logical action while a tx hash is unresolved. */
export class PendingTxRegistry {
  constructor({ ttlMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = new Map();
  }
  prune() {
    const now = this.now();
    for (const [k, v] of this.map) if (now - v.at > this.ttlMs) this.map.delete(k);
  }
  has(key) { this.prune(); return this.map.has(String(key)); }
  get(key) { this.prune(); return this.map.get(String(key)) || null; }
  begin(key, { hash = null, nonce = null, kind = null } = {}) {
    const k = String(key);
    this.prune();
    if (this.map.has(k)) return { existed: true, entry: this.map.get(k) };
    const entry = { key: k, hash, nonce, kind, at: this.now() };
    this.map.set(k, entry);
    return { existed: false, entry };
  }
  resolve(key) { this.map.delete(String(key)); }
  size() { this.prune(); return this.map.size; }
}
