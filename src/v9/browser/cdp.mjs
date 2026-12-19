import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import { FatrisError } from '../errors.mjs';

export class CDPConnection extends EventEmitter {
  constructor(wsUrl, { connectTimeoutMs = 15000 } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.terminate(); } catch { /* ignore */ }
        reject(new FatrisError('CDP_CONNECT_TIMEOUT', `CDP 连接超时（${this.connectTimeoutMs}ms）`));
      }, this.connectTimeoutMs);
      ws.once('open', () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); });
      ws.once('error', (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(new FatrisError('CDP_CONNECT_FAILED', `CDP 连接失败：${err.message}`, { cause: err })); });
      ws.on('message', (data) => this._onMessage(data));
      ws.on('close', () => this._onClose());
      ws.on('error', () => { /* close handler settles pending */ });
    });
    return this;
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch { return; }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, timer, method } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) {
        const err = new FatrisError('CDP_ERROR', `${method}: ${msg.error.message || 'CDP error'}`, { details: { cdpCode: msg.error.code, cdpData: msg.error.data } });
        reject(err);
      } else resolve(msg.result || {});
      return;
    }
    if (msg.method) {
      const key = `${msg.sessionId || 'browser'}:${msg.method}`;
      this.emit(key, msg.params || {});
      this.emit('event', { method: msg.method, params: msg.params || {}, sessionId: msg.sessionId || null });
    }
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer, method } of this.pending.values()) {
      clearTimeout(timer);
      reject(new FatrisError('CDP_CLOSED', `CDP 连接关闭，未完成：${method}`));
    }
    this.pending.clear();
    this.emit('disconnected');
  }

  send(method, params = {}, sessionId = undefined, { timeoutMs = 15000 } = {}) {
    if (!this.ws || this.closed) return Promise.reject(new FatrisError('CDP_CLOSED', 'CDP 连接已关闭'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new FatrisError('CDP_TIMEOUT', `CDP 方法超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try { this.ws.send(JSON.stringify(payload)); } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new FatrisError('CDP_SEND_FAILED', `CDP 发送失败：${err.message}`, { cause: err }));
      }
    });
  }

  onSession(sessionId, method, handler) {
    const key = `${sessionId}:${method}`;
    this.on(key, handler);
    return () => this.off(key, handler);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new FatrisError('CDP_CLOSED', 'CDP 连接关闭'));
    }
    this.pending.clear();
  }
}

