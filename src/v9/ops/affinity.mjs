/**
 * v1.12.0 钱包-代理-RPC 亲和性调度（纯逻辑，无网络 I/O）。
 *
 * 目标:
 *   - 同一钱包会话周期内尽量粘性绑定同一代理出口（sticky），只在代理被封/冷却/容量耗尽/显式排除时迁移；
 *   - 按每代理安全容量 C 调度钱包：只在还有时间窗容量的代理上发证，不在同一 IP 超额堆钱包；
 *   - 同代理使用的 RPC 节点按地域/延迟匹配：绝不把某地域的代理错配到明确属于其它地域的 RPC，
 *     也不为已封禁代理分配 RPC（避免 RPC 侧泄露真实出口或无关地域信息）。
 */

const lc = (s) => String(s || '').toLowerCase();

export function normalizeRpcNode(node, regionMap = {}) {
  if (!node) return null;
  if (typeof node === 'string') return { url: node, region: (regionMap[node] || null), latencyMs: Number.POSITIVE_INFINITY };
  const url = String(node.url || '');
  if (!url) return null;
  const region = node.region !== undefined && node.region !== null && node.region !== ''
    ? String(node.region).trim().toLowerCase()
    : (regionMap[url] ? String(regionMap[url]).trim().toLowerCase() : null);
  const lat = Number(node.latencyMs ?? node.latency);
  return { url, region, latencyMs: Number.isFinite(lat) && lat >= 0 ? lat : Number.POSITIVE_INFINITY };
}

export class AffinityScheduler {
  /**
   * @param {object} opts
   * @param {import('./proxy-pool.mjs').ProxyPool} opts.pool
   * @param {Array} [opts.rpcNodes]  [{url, region?, latencyMs?}] or url strings
   * @param {object} [opts.regionRpcMap]  url -> region
   * @param {Function} [opts.now]
   */
  constructor({ pool, rpcNodes = [], regionRpcMap = {}, now = () => Date.now(), speedFirst = true } = {}) {
    if (!pool) throw new Error('AffinityScheduler 需要 ProxyPool');
    this.pool = pool;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.regionRpcMap = regionRpcMap || {};
    this.nodes = rpcNodes.map((n) => normalizeRpcNode(n, this.regionRpcMap)).filter(Boolean);
    this.speedFirst = speedFirst !== false; // v1.14.0: 同等容量下优先低延迟代理（速度最快）
    this.bindings = new Map(); // wallet(lower) -> { proxyId, boundAt, boundCount }
    this.stats = { binds: 0, rebinds: 0, releases: 0, rpcAssignments: 0, rpcUnmatched: 0 };
  }

  setRpcNodes(nodes) {
    this.nodes = (nodes || []).map((n) => normalizeRpcNode(n, this.regionRpcMap)).filter(Boolean);
    return this;
  }

  /** Update latency measurements for a node (e.g. from node pool probes). */
  updateNodeLatency(url, latencyMs) {
    const n = this.nodes.find((x) => x.url === url);
    if (n && Number.isFinite(Number(latencyMs))) n.latencyMs = Number(latencyMs);
  }

  proxyOf(wallet) {
    const b = this.bindings.get(lc(wallet));
    return b ? b.proxyId : null;
  }

  binding(wallet) {
    return this.bindings.get(lc(wallet)) || null;
  }

  _effectiveLatency(p) {
    const lat = Number(p && p.latencyMs);
    if (Number.isFinite(lat) && lat > 0) return lat;
    // 尚未体检的代理给一个较大的默认值，体检成功后按真实延迟参与排序
    return 60000;
  }

  _candidates(exclude = []) {
    const ex = new Set((exclude || []).map(String));
    const boundCount = new Map();
    for (const b of this.bindings.values()) boundCount.set(b.proxyId, (boundCount.get(b.proxyId) || 0) + 1);
    return this.pool.list()
      .filter((p) => this.pool.isUsable(p.id) && !ex.has(p.id))
      .sort((a, b) => {
        // v1.14.0 速度优先：有剩余容量的前提下，低延迟代理优先；
        // 同一延迟档位再按已绑定钱包数均衡（避免一个出口堆太多钱包），最后按容量余量。
        if (this.speedFirst) {
          const la = this._effectiveLatency(a), lb = this._effectiveLatency(b);
          if (lb !== la) return la - lb;
          const ba = boundCount.get(a.id) || 0, bb = boundCount.get(b.id) || 0;
          if (ba !== bb) return ba - bb;
          const ra = this.pool.remaining(a.id), rb = this.pool.remaining(b.id);
          if (rb !== ra) return rb - ra;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        }
        const ra = this.pool.remaining(a.id), rb = this.pool.remaining(b.id);
        if (rb !== ra) return rb - ra;                                  // most remaining capacity first
        const ba = boundCount.get(a.id) || 0, bb = boundCount.get(b.id) || 0;
        if (ba !== bb) return ba - bb;                                  // spread wallets across equally capable proxies
        if ((a.latencyMs || 0) !== (b.latencyMs || 0)) return (a.latencyMs || 0) - (b.latencyMs || 0);
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  /**
   * Bind (or return the sticky binding of) a wallet to a usable proxy.
   * Returns proxyId or null when no usable proxy has capacity (caller must queue).
   */
  bindWallet(wallet, { exclude = [] } = {}) {
    const w = lc(wallet);
    const cur = this.bindings.get(w);
    if (cur && this.pool.isUsable(cur.proxyId) && !(exclude || []).map(String).includes(cur.proxyId)) {
      return cur.proxyId;
    }
    if (cur) this.bindings.delete(w); // stale binding (banned/cooldown/full/excluded)
    const cands = this._candidates(exclude);
    if (!cands.length) return null;
    const chosen = cands[0];
    this.bindings.set(w, { proxyId: chosen.id, boundAt: this.now(), boundCount: 1 });
    this.stats.binds++;
    return chosen.id;
  }

  /** Drop the current binding and pick a new proxy (excluding the given ones). */
  rebindWallet(wallet, { exclude = [] } = {}) {
    const w = lc(wallet);
    const prev = this.bindings.get(w);
    this.bindings.delete(w);
    const next = this.bindWallet(w, { exclude });
    if (next) this.stats.rebinds++;
    return next;
  }

  releaseWallet(wallet) {
    if (this.bindings.delete(lc(wallet))) this.stats.releases++;
  }

  /** v1.13.0: restore persisted wallet→proxy bindings (restart 后保持同一钱包同一出口，不重新洗牌). */
  restoreBindings(map) {
    let n = 0;
    for (const [w, pid] of Object.entries(map || {})) {
      if (w && pid && this.pool.has(pid)) { this.bindings.set(lc(w), { proxyId: String(pid), boundAt: this.now(), boundCount: 1, restored: true }); n++; }
    }
    return n;
  }

  /** v1.13.0: explicit bind (provisioning / migration). Returns true when the proxy exists. */
  forceBind(wallet, proxyId) {
    if (!wallet || !proxyId || !this.pool.has(proxyId)) return false;
    const prev = this.bindings.get(lc(wallet));
    this.bindings.set(lc(wallet), { proxyId, boundAt: this.now(), boundCount: prev && prev.proxyId === proxyId ? (prev.boundCount || 1) : 1 });
    if (prev && prev.proxyId !== proxyId) this.stats.rebinds++;
    return true;
  }

  /** Serializable wallet→proxy map for persistence (no credentials). */
  exportBindings() {
    const out = {};
    for (const [w, b] of this.bindings) out[w] = b.proxyId;
    return out;
  }

  walletsOnProxy(proxyId) {
    const out = [];
    for (const [w, b] of this.bindings) if (b.proxyId === proxyId) out.push(w);
    return out;
  }

  /**
   * Pick the RPC node for a proxy: same-region first (lowest latency), region-neutral nodes allowed,
   * nodes explicitly labelled with a DIFFERENT region are never used. Banned proxies get no RPC.
   */
  rpcFor(proxyId) {
    const proxy = this.pool.get(proxyId);
    if (!proxy || proxy.banned) return null;
    let cands = this.nodes.filter((n) => n.region === null || proxy.region === null || n.region === proxy.region);
    if (proxy.rpcNodes && proxy.rpcNodes.length) {
      cands = cands.filter((n) => proxy.rpcNodes.includes(n.url));
    }
    if (!cands.length) { this.stats.rpcUnmatched++; return null; }
    if (proxy.region) {
      const sameRegion = cands.filter((n) => n.region === proxy.region);
      if (sameRegion.length) cands = sameRegion;
    }
    let best = null;
    for (const n of cands) {
      if (!best || n.latencyMs < best.latencyMs || (n.latencyMs === best.latencyMs && n.url < best.url)) best = n;
    }
    this.stats.rpcAssignments++;
    return best;
  }

  /** Complete context for a wallet: proxy egress + matched RPC node (null when not configured). */
  walletContext(wallet, opts = {}) {
    const proxyId = this.bindWallet(wallet, opts);
    if (!proxyId) return { wallet: lc(wallet), proxyId: null, proxyLabel: null, proxyType: null, proxyRegion: null, rpc: null };
    const p = this.pool.get(proxyId);
    return {
      wallet: lc(wallet), proxyId,
      proxyLabel: p.label, proxyType: p.type, proxyRegion: p.region,
      rpc: this.rpcFor(proxyId),
    };
  }

  snapshot() {
    return {
      bindings: [...this.bindings.entries()].map(([wallet, b]) => ({ wallet, proxyId: b.proxyId, boundAt: b.boundAt })),
      stats: { ...this.stats },
      nodes: this.nodes.map((n) => ({ url: n.url, region: n.region, latencyMs: Number.isFinite(n.latencyMs) ? n.latencyMs : null })),
    };
  }
}
