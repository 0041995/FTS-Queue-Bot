import { Wallet, verifyMessage } from 'ethers';
import { FatrisError, normalizeWalletError } from '../errors.mjs';

export class LocalWalletAdapter {
  constructor({ privateKey, wallet = null }) {
    this.kind = 'local';
    this._wallet = wallet || new Wallet(privateKey);
    this.address = this._wallet.address;
    this.metrics = { signatures: 0, totalSignMs: 0 };
  }

  async signMessage(message) {
    const started = Date.now();
    const signature = await this._wallet.signMessage(String(message));
    this.metrics.signatures++;
    this.metrics.totalSignMs += Date.now() - started;
    return signature;
  }

  getSigner() {
    return this._wallet;
  }
}

const TP_DETECT_SCRIPT = `(() => {
  const eth = window.ethereum;
  if (!eth) return { available: false };
  const providers = Array.isArray(eth.providers) ? eth.providers : [];
  const tp = providers.find(p => p && p.isTokenPocket) || (eth.isTokenPocket ? eth : null);
  const flags = {};
  for (const key of ['isTokenPocket','isMetaMask','isTrust','isTrustWallet','isBitKeep','isOKExWallet','isRabby','isCoinbaseWallet']) {
    if (eth[key] !== undefined) flags[key] = Boolean(eth[key]);
  }
  return {
    available: true,
    isTokenPocket: Boolean(tp),
    selectedFlag: tp ? 'isTokenPocket' : null,
    providerCount: providers.length,
    providerFlags: providers.map(p => Object.keys(p || {}).filter(k => /^is[A-Z]/.test(k) && p[k])),
    flags,
    chainId: typeof eth.chainId === 'string' ? eth.chainId : null,
    hasRequest: typeof eth.request === 'function',
    hasPersonalSignFlag: typeof eth.isTokenPocket === 'boolean' || providers.some(p => p && p.isTokenPocket),
  };
})()`;

/**
 * TokenPocket injected-provider adapter. It never holds a private key.
 * The baseline we can verify from the live bundle: the dapp selects `window.ethereum.isTokenPocket`
 * (or `window.ethereum.providers[].isTokenPocket`), then signs the challenge message through its
 * connected wallet. Native TP timing, wording and every EIP-1193 quirk are listed as unverified in
 * docs/TOKENPOCKET-BASELINE.md; we only rely on standard EIP-1193 request/response shapes here.
 */
export class TokenPocketWalletAdapter {
  constructor({ pageAdapter, expectedAddress = null, chainId = 56, logger = null, requestTimeoutMs = 60000 } = {}) {
    if (!pageAdapter || typeof pageAdapter.evaluate !== 'function') throw new FatrisError('PAGE_ADAPTER_REQUIRED', 'TokenPocket 适配器需要 PageAdapter');
    this.kind = 'tokenpocket';
    this.pageAdapter = pageAdapter;
    this.expectedAddress = expectedAddress;
    this.address = expectedAddress;
    this.chainId = chainId;
    this.logger = logger;
    this.requestTimeoutMs = requestTimeoutMs;
    this.metrics = { connectMs: null, signCalls: 0, totalSignMs: 0, chainSwitches: 0, lastErrorCode: null };
  }

  async _run(script) {
    return this.pageAdapter.evaluate(script, { awaitPromise: true, returnByValue: true, timeoutMs: this.requestTimeoutMs + 5000 });
  }

  _raise(result) {
    const err = result?.error;
    if (!err) return;
    this.metrics.lastErrorCode = err.code || 'TP_ERROR';
    if (err.code && typeof err.code === 'number') {
      const normalized = normalizeWalletError({ code: err.code, message: err.message });
      this.logger?.warn?.('wallet_provider_error', 'TokenPocket 返回错误', { errorCode: normalized.code, rawCode: err.code });
      throw normalized;
    }
    this.logger?.warn?.('wallet_provider_error', 'TokenPocket 适配器错误', { errorCode: err.code || 'TP_ERROR' });
    throw new FatrisError(err.code || 'TP_ERROR', err.message || 'TokenPocket 返回错误');
  }

  /** Read-only provider baseline (does not request accounts or sign). */
  async probe() {
    const res = await this._run(TP_DETECT_SCRIPT);
    return { ...res, capturedAt: new Date().toISOString(), runtimeVerified: false };
  }

  async _checkChainAndAccounts({ requestAccounts = false, switchChain = true } = {}) {
    const expectedHex = `0x${this.chainId.toString(16)}`;
    const addr = this.expectedAddress ? String(this.expectedAddress) : '';
    const script = `(async () => {
      const eth = window.ethereum;
      if (!eth) return { ok: false, error: { code: 'TP_NOT_FOUND', message: '未检测到 window.ethereum' } };
      const providers = Array.isArray(eth.providers) ? eth.providers : [];
      const tp = providers.find(p => p && p.isTokenPocket) || (eth.isTokenPocket ? eth : null);
      if (!tp) return { ok: false, error: { code: 'TP_NOT_FOUND', message: '当前 provider 未声明 isTokenPocket' } };
      const provider = tp;
      let chainId;
      try { chainId = await provider.request({ method: 'eth_chainId' }); }
      catch (e) { return { ok: false, error: { code: e.code || 'TP_CHAIN_READ_FAILED', message: String(e.message || e) } }; }
      if (String(chainId).toLowerCase() !== ${JSON.stringify(expectedHex)}) {
        if (${switchChain ? 'true' : 'false'}) {
          try {
            await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: ${JSON.stringify(expectedHex)} }] });
            chainId = await provider.request({ method: 'eth_chainId' });
          } catch (e) {
            return { ok: false, error: { code: e.code || 'TP_CHAIN_SWITCH_FAILED', message: String(e.message || e), switched: true } };
          }
        }
        if (String(chainId).toLowerCase() !== ${JSON.stringify(expectedHex)}) {
          return { ok: false, error: { code: 'CHAIN_MISMATCH', message: 'TokenPocket 当前网络不是 BSC 56', chainId: String(chainId) } };
        }
      }
      let accounts;
      try {
        accounts = await provider.request({ method: ${requestAccounts ? "'eth_requestAccounts'" : "'eth_accounts'"} });
        if (${requestAccounts ? 'true' : 'false'} && (!accounts || accounts.length === 0)) accounts = await provider.request({ method: 'eth_requestAccounts' });
      } catch (e) {
        return { ok: false, error: { code: e.code || 'TP_ACCOUNTS_FAILED', message: String(e.message || e) } };
      }
      if (!Array.isArray(accounts) || accounts.length === 0) return { ok: false, error: { code: 'NO_ACCOUNT', message: 'TokenPocket 未返回已连接账户' } };
      const expected = ${JSON.stringify(addr)}.toLowerCase();
      const picked = expected ? accounts.find(a => String(a).toLowerCase() === expected) : accounts[0];
      if (!picked) return { ok: false, error: { code: 'ACCOUNT_MISMATCH', message: 'TokenPocket 当前账户与实例配置不一致', accounts: accounts.map(a => String(a).slice(0, 6) + '…' + String(a).slice(-4)) } };
      return { ok: true, address: picked, chainId: String(chainId) };
    })()`;
    const res = await this._run(script);
    if (!res?.ok) this._raise(res);
    return res;
  }

  /** EIP-1193 eth_requestAccounts, with chain check/switch first. */
  async connect() {
    const started = Date.now();
    try {
      const res = await this._checkChainAndAccounts({ requestAccounts: true, switchChain: true });
      if (!this.expectedAddress) this.address = res.address;
      else if (String(res.address).toLowerCase() !== String(this.expectedAddress).toLowerCase()) {
        throw new FatrisError('ACCOUNT_MISMATCH', 'TokenPocket 当前账户与实例配置不一致');
      }
      this.metrics.connectMs = Date.now() - started;
      this.metrics.chainSwitches++;
      this.logger?.info?.('tp_connected', 'TokenPocket provider 已连接', { chainId: res.chainId, connectMs: this.metrics.connectMs });
      return { address: res.address, chainId: Number(res.chainId) };
    } catch (err) {
      if (err?.code === 4902) throw normalizeWalletError({ code: 4902, message: err.message });
      throw err;
    }
  }

  async signMessage(message) {
    const started = Date.now();
    this.metrics.signCalls++;
    const check = await this._checkChainAndAccounts({ requestAccounts: true, switchChain: true });
    const account = check.address;
    const messageHex = '0x' + Buffer.from(String(message), 'utf8').toString('hex');
    // EIP-1193 personal_sign conventional parameter order: [hexMessage, address].
    const script = `(async () => {
      const eth = window.ethereum;
      const providers = Array.isArray(eth.providers) ? eth.providers : [];
      const tp = providers.find(p => p && p.isTokenPocket) || (eth.isTokenPocket ? eth : null);
      if (!tp) return { ok: false, error: { code: 'TP_NOT_FOUND', message: 'TokenPocket provider 丢失' } };
      try {
        const sig = await tp.request({ method: 'personal_sign', params: [${JSON.stringify(messageHex)}, ${JSON.stringify(account)}] });
        if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]+$/.test(sig)) return { ok: false, error: { code: 'TP_SIGNATURE_INVALID', message: 'TokenPocket 返回的签名格式无效' } };
        return { ok: true, signature: sig };
      } catch (e) {
        return { ok: false, error: { code: e.code || 'TP_SIGN_FAILED', message: String(e.message || e) } };
      }
    })()`;
    const res = await this._run(script);
    if (!res?.ok) this._raise(res);
    // Signature equivalence is a hard requirement: the same challenge signed by TP or local key
    // must recover to the same wallet address. If not, fail instead of sending a bad permit flow.
    let recovered;
    try { recovered = verifyMessage(String(message), res.signature); } catch { recovered = null; }
    if (!recovered || recovered.toLowerCase() !== String(account).toLowerCase()) {
      this.metrics.lastErrorCode = 'TP_SIGNATURE_MISMATCH';
      throw new FatrisError('TP_SIGNATURE_MISMATCH', 'TokenPocket 返回的签名无法恢复为当前账户');
    }
    this.metrics.totalSignMs += Date.now() - started;
    this.logger?.info?.('tp_signed', 'TokenPocket personal_sign 完成', { account: account.slice(0, 6) + '…' + account.slice(-4), elapsedMs: Date.now() - started });
    return res.signature;
  }
}

export function createLocalWalletAdapterFromSigner(signer) {
  return new LocalWalletAdapter({ wallet: signer });
}

export async function collectTokenPocketBaseline(pageAdapter) {
  const adapter = new TokenPocketWalletAdapter({ pageAdapter, chainId: 56 });
  const probe = await adapter.probe();
  return {
    capturedAt: probe.capturedAt,
    runtimeVerified: false,
    environment: 'injected-provider probe through local browser page; not the native TokenPocket app',
    probe,
  };
}

