import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { FatrisError } from '../errors.mjs';
import { ensureDir } from '../util.mjs';
import { extensionForMime } from './parse.mjs';
import { createAutoStrategy } from './auto-solver.mjs';

export function writeCaptchaTemp(challenge, tmpDir, prefix = 'captcha') {
  ensureDir(tmpDir);
  const file = path.join(tmpDir, `${prefix}-${crypto.randomBytes(8).toString('hex')}.${extensionForMime(challenge.mimeType)}`);
  fs.writeFileSync(file, challenge.imageBytes, { mode: 0o600 });
  return file;
}

export function removeCaptchaTemp(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
}

export class ManualInputBroker {
  constructor({ nowFn = Date.now } = {}) {
    this.nowFn = nowFn;
    this.pending = new Map();
    this.waiters = new Map();
    this.listeners = new Set();
  }

  onPending(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _notify() {
    const list = this.getAllPending();
    for (const fn of this.listeners) {
      try { fn(list); } catch { /* ignore */ }
    }
  }

  getPending() {
    const first = this.pending.values().next().value;
    return first ? { ...first } : null;
  }

  getAllPending() {
    return [...this.pending.values()].map((p) => ({ ...p }));
  }

  request({ captchaId, prompt, imageDataUrl, timeoutMs = 180000 }) {
    if (this.pending.has(captchaId)) return Promise.reject(new FatrisError('CAPTCHA_ALREADY_PENDING', '该验证码已在等待输入'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(captchaId)) return;
        this.pending.delete(captchaId);
        this.waiters.delete(captchaId);
        this._notify();
        reject(new FatrisError('MANUAL_TIMEOUT', '等待人工验证码输入超时'));
      }, timeoutMs);
      this.pending.set(captchaId, {
        captchaId,
        prompt,
        imageDataUrl,
        receivedAt: new Date(this.nowFn()).toISOString(),
      });
      this.waiters.set(captchaId, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, timer });
      this._notify();
    });
  }

  submit({ captchaId, answer, action }) {
    if (!this.pending.has(captchaId)) throw new FatrisError('CAPTCHA_NOT_PENDING', '当前没有匹配的待处理验证码');
    const waiter = this.waiters.get(captchaId);
    if (!waiter) throw new FatrisError('CAPTCHA_NOT_PENDING', '等待者不存在');
    const act = action || 'answer';
    if (act === 'answer') {
      const text = String(answer ?? '').trim();
      if (!text) {
        // Keep the pending request alive for an empty form submission.
        throw new FatrisError('CAPTCHA_ANSWER_INVALID', '请输入验证码');
      }
      this.pending.delete(captchaId);
      this.waiters.delete(captchaId);
      waiter.resolve({ captchaId, captchaAnswer: text });
    } else if (act === 'refresh' || act === 'cancel') {
      this.pending.delete(captchaId);
      this.waiters.delete(captchaId);
      waiter.resolve({ action: act });
    } else {
      throw new FatrisError('CAPTCHA_ACTION_INVALID', '未知的验证码操作');
    }
    this._notify();
    return { ok: true };
  }

  cancelAll(reason = 'UI 服务关闭') {
    for (const w of this.waiters.values()) w.reject(new FatrisError('MANUAL_UNAVAILABLE', reason));
    this.waiters.clear();
    this.pending.clear();
    this._notify();
  }
}

export function createManualStrategy({ broker = null, tty = Boolean(process.stdin.isTTY && process.stdout.isTTY), tmpDir, promptImpl = null, write = (s) => process.stdout.write(s), timeoutMs = 180000 } = {}) {
  return {
    name: 'manual',
    async solve({ challenge }) {
      if (broker) {
        const res = await broker.request({
          captchaId: challenge.captchaId,
          prompt: challenge.prompt,
          imageDataUrl: challenge.imageDataUrl,
          timeoutMs,
        });
        return res;
      }
      if (!tty) throw new FatrisError('MANUAL_UNAVAILABLE', '验证码需要人工输入，但当前不是交互终端；请使用本地管理面板或配置其他兜底策略');
      const file = writeCaptchaTemp(challenge, tmpDir, 'manual');
      try {
        write(`\n[验证码] ${challenge.prompt}\n[验证码] 图片已保存到：${file}\n[验证码] 不会记录你的输入；输入 r 换图，q 取消。\n`);
        const ask = promptImpl || defaultPrompt;
        const raw = (await ask('验证码答案: ')).trim();
        if (raw.toLowerCase() === 'r' || raw.toLowerCase() === 'refresh') return { action: 'refresh' };
        if (raw.toLowerCase() === 'q' || raw.toLowerCase() === 'cancel' || raw === '') return { action: 'cancel' };
        return { captchaId: challenge.captchaId, captchaAnswer: raw };
      } finally {
        removeCaptchaTemp(file);
      }
    },
  };
}

async function defaultPrompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export function createLocalCommandStrategy({ command, args = [], timeoutMs = 45000, tmpDir, logger = null }) {
  return {
    name: 'local-command',
    async solve({ challenge }) {
      if (!command) throw new FatrisError('CAPTCHA_STRATEGY_DISABLED', '未配置本地识别命令');
      const file = writeCaptchaTemp(challenge, tmpDir, 'ocr');
      try {
        const finalArgs = args.length ? args.map((a) => String(a).replaceAll('{image}', file)) : [file];
        if (args.length && !args.some((a) => String(a).includes('{image}'))) finalArgs.push(file);
        const output = await runCommand(command, finalArgs, timeoutMs);
        const answer = output.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).at(-1) || '';
        if (!answer) throw new FatrisError('CAPTCHA_SOLVER_EMPTY', '本地识别命令没有输出答案');
        if (answer.length > 200) throw new FatrisError('CAPTCHA_ANSWER_INVALID', '本地识别输出过长');
        logger?.info?.('captcha_local_command', '本地识别命令完成', { exitOk: true, answerLength: answer.length });
        return { captchaId: challenge.captchaId, captchaAnswer: answer };
      } finally {
        removeCaptchaTemp(file);
      }
    },
  };
}

function runCommand(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new FatrisError('CAPTCHA_SOLVER_FAILED', `无法启动本地识别命令：${err.message}`, { cause: err }));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(reject, new FatrisError('CAPTCHA_SOLVER_TIMEOUT', `本地识别命令超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); if (stdout.length > 8192) stdout = stdout.slice(0, 8192); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); if (stderr.length > 2048) stderr = stderr.slice(0, 2048); });
    child.on('error', (err) => finish(reject, new FatrisError('CAPTCHA_SOLVER_FAILED', `本地识别命令失败：${err.message}`, { cause: err })));
    child.on('close', (code) => {
      if (code === 0) finish(resolve, stdout);
      else finish(reject, new FatrisError('CAPTCHA_SOLVER_FAILED', `本地识别命令退出码 ${code}`, { details: { exitCode: code } }));
    });
  });
}

export function createExternalStrategy({ endpoint, apiKeyEnv, allowExternalSolving = false, timeoutMs = 30000, fetchImpl = fetch, env = process.env }) {
  return {
    name: 'external',
    async solve({ challenge }) {
      if (!allowExternalSolving) throw new FatrisError('CAPTCHA_STRATEGY_DISABLED', '外部验证码求解未显式启用');
      if (!endpoint) throw new FatrisError('CAPTCHA_STRATEGY_DISABLED', '未配置外部验证码求解地址');
      const apiKey = apiKeyEnv ? env[apiKeyEnv] : '';
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ imageDataUrl: challenge.imageDataUrl, captchaId: challenge.captchaId, prompt: challenge.prompt }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new FatrisError('CAPTCHA_EXTERNAL_FAILED', `外部求解请求失败：${err.message}`, { cause: err });
      }
      let body;
      try { body = await res.json(); } catch { throw new FatrisError('CAPTCHA_EXTERNAL_FAILED', '外部求解返回不是 JSON'); }
      if (!res.ok) throw new FatrisError('CAPTCHA_EXTERNAL_FAILED', `外部求解返回 HTTP ${res.status}`);
      const answer = body?.answer ?? body?.captchaAnswer;
      if (typeof answer !== 'string' || !answer.trim()) throw new FatrisError('CAPTCHA_EXTERNAL_FAILED', '外部求解没有返回 answer');
      return { captchaId: challenge.captchaId, captchaAnswer: answer.trim() };
    },
  };
}

export function createDisabledStrategy() {
  return { name: 'disabled', async solve() { throw new FatrisError('CAPTCHA_STRATEGY_DISABLED', '验证码兜底已禁用'); } };
}

export function buildCaptchaStrategy({ config, broker = null, tty, tmpDir, logger, fetchImpl, env, solverDir = null }) {
  const cap = config.captcha;
  // v1.11.0: 自动识别(默认/唯一用户开关 autoSolve)；关闭则立即暂停(有界)
  if (cap.autoSolve === true || cap.mode === 'auto' || (cap.mode === undefined && cap.autoSolve !== false)) {
    const dir = solverDir || cap.solverDir || (tmpDir ? path.join(tmpDir, '..', '..', 'captcha-solver') : process.cwd());
    return createAutoStrategy({ solverDir: dir, logger });
  }
  if (cap.autoSolve === false || cap.mode === 'disabled') return createDisabledStrategy();
  if (cap.mode === 'local-command') return createLocalCommandStrategy({ command: cap.localCommand, args: cap.localArgs || [], timeoutMs: cap.localTimeoutMs, tmpDir, logger });
  if (cap.mode === 'external') return createExternalStrategy({ endpoint: cap.externalEndpoint, apiKeyEnv: cap.externalApiKeyEnv, allowExternalSolving: cap.allowExternalSolving, timeoutMs: cap.externalTimeoutMs, fetchImpl, env });
  return createManualStrategy({ broker, tty, tmpDir, promptImpl: null, write: (s) => process.stdout.write(s), timeoutMs: config.captcha.manualTimeoutMs });
}
