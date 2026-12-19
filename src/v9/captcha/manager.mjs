import { FatrisError, CaptchaPausedError } from '../errors.mjs';
import { sleep, nowIso } from '../util.mjs';
import { parseCaptchaDetails, sanitizeCaptchaForState } from './parse.mjs';

export class CaptchaManager {
  constructor({ config, logger = null, sleepFn = sleep, nowFn = Date.now, onState = null, strategy = null } = {}) {
    this.config = config;
    this.captcha = config.captcha;
    this.logger = logger;
    this.sleepFn = sleepFn;
    this.nowFn = nowFn;
    this.onState = onState;
    this.strategy = strategy;
    this.state = {
      attempts: 0,
      lastStatus: 'idle',
      pausedUntil: null,
      pauseReason: null,
      lastAttemptAt: null,
      lastChallenge: null,
    };
  }

  snapshot() {
    return { ...this.state, lastChallenge: this.state.lastChallenge ? { ...this.state.lastChallenge } : null };
  }

  _publish(patch) {
    this.state = { ...this.state, ...patch };
    try { this.onState?.(this.snapshot()); } catch { /* state persistence must not break captcha flow */ }
    return this.snapshot();
  }

  _emit(level, event, message, fields = {}) {
    this.logger?.[level]?.(event, message, fields);
  }

  _backoffMs(attempt) {
    return Math.min(this.captcha.maxBackoffMs, this.captcha.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
  }

  _pause(reason, message) {
    const pausedUntil = this.nowFn() + this.captcha.pauseMs;
    this._publish({ lastStatus: 'paused', pausedUntil, pauseReason: reason, lastAttemptAt: nowIso(this.nowFn()) });
    this._emit('warn', 'captcha_paused', message, { reason, attempts: this.state.attempts, pausedUntil });
    const err = new CaptchaPausedError(message, { attempts: this.state.attempts, pausedUntil, reason });
    throw err;
  }

  /**
   * Run bounded captcha handling. `refresh()` returns fresh parsed challenge data.
   * `submit({captchaId,captchaAnswer})` must return the permit or throw CAPTCHA_REQUIRED.
   * Answers stay in this call stack and are never logged, published, or persisted.
   */
  async solve(details, { strategy = this.strategy, refresh, submit } = {}) {
    if (!strategy || typeof strategy.solve !== 'function') throw new FatrisError('CAPTCHA_STRATEGY_INVALID', '验证码策略无效');
    if (typeof refresh !== 'function' || typeof submit !== 'function') throw new FatrisError('CAPTCHA_FLOW_INVALID', '验证码流程缺少 refresh/submit');
    let challenge = parseCaptchaDetails(details);
    const startedAt = this.nowFn();
    if (this.state.pausedUntil && Number(this.state.pausedUntil) > startedAt) {
      throw new CaptchaPausedError('实例仍在验证码暂停窗口内', { attempts: this.state.attempts, pausedUntil: Number(this.state.pausedUntil), reason: this.state.pauseReason || 'paused' });
    }
    this._publish({ pausedUntil: null, pauseReason: null, lastStatus: 'active', lastChallenge: sanitizeCaptchaForState(challenge) });
    this._emit('info', 'captcha_presented', '收到官方验证码挑战，进入有界兜底流程', { attempt: 1, maxAttempts: this.captcha.maxAttempts, prompt: challenge.prompt, imageBytes: challenge.byteLength });

    for (let attempt = 1; attempt <= this.captcha.maxAttempts; attempt++) {
      this._publish({ attempts: attempt, lastStatus: 'waiting', lastAttemptAt: nowIso(this.nowFn()), lastChallenge: sanitizeCaptchaForState(challenge) });
      let answer = null;
      try {
        const decision = await strategy.solve({ challenge, attempt, maxAttempts: this.captcha.maxAttempts, refresh });
        if (decision && typeof decision === 'object' && decision.action === 'refresh') {
          try {
            challenge = await refresh();
            this._publish({ lastStatus: 'refreshed', lastChallenge: sanitizeCaptchaForState(challenge) });
            this._emit('info', 'captcha_refreshed', '验证码已换图', { attempt, imageBytes: challenge.byteLength });
          } catch (err) {
            this._emit('warn', 'captcha_refresh_failed', '验证码换图失败', { attempt, error: err.code || err.message });
            this._publish({ lastStatus: 'refresh_failed' });
          }
          if (attempt < this.captcha.maxAttempts) await this._waitBackoff(attempt);
          continue;
        }
        if (decision && typeof decision === 'object' && decision.action === 'cancel') {
          this._pause('user_cancelled', '用户取消了验证码输入，实例已暂停');
        }
        answer = typeof decision === 'string' ? { captchaAnswer: decision } : decision;
        if (!answer || typeof answer.captchaAnswer !== 'string' || answer.captchaAnswer.trim() === '') {
          throw new FatrisError('CAPTCHA_ANSWER_INVALID', '验证码答案为空白');
        }
        if (answer.captchaId != null && String(answer.captchaId) !== challenge.captchaId) {
          throw new FatrisError('CAPTCHA_ID_MISMATCH', '验证码 captchaId 不匹配，拒绝提交');
        }
        const captchaAnswer = answer.captchaAnswer.trim();
        if (captchaAnswer.length > 200) throw new FatrisError('CAPTCHA_ANSWER_INVALID', '验证码答案过长');
        // Security: deliberately never log `captchaAnswer`.
        const result = await submit({ captchaId: challenge.captchaId, captchaAnswer });
        this._publish({ lastStatus: 'accepted', pausedUntil: null, pauseReason: null });
        this._emit('info', 'captcha_accepted', '验证码校验通过，许可已签发', { attempt });
        return result;
      } catch (err) {
        if (err?.code === 'SESSION_EXPIRED' || err?.code === 'CHALLENGE_EXPIRED') throw err;
        if (err?.code === 'CAPTCHA_REQUIRED') {
          this._publish({ lastStatus: 'rejected' });
          this._emit('warn', 'captcha_rejected', '验证码未通过，准备有界重试', { attempt, maxAttempts: this.captcha.maxAttempts });
          if (attempt >= this.captcha.maxAttempts) break;
          let nextChallenge = null;
          try {
            if (err.details) nextChallenge = parseCaptchaDetails(err.details);
          } catch { /* malformed replacement details -> refresh below */ }
          if (this.captcha.refreshBeforeRetry || !nextChallenge) {
            try {
              nextChallenge = await refresh();
              this._emit('info', 'captcha_refreshed', '重试前已换图', { attempt: attempt + 1 });
            } catch (refreshErr) {
              this._emit('warn', 'captcha_refresh_failed', '重试前换图失败', { attempt: attempt + 1, error: refreshErr.code || refreshErr.message });
            }
          }
          if (nextChallenge) challenge = nextChallenge;
          this._publish({ lastChallenge: sanitizeCaptchaForState(challenge) });
          await this._waitBackoff(attempt);
          continue;
        }
        if (err?.code === 'MANUAL_UNAVAILABLE') {
          this._pause('manual_unavailable', '当前无人工输入通道，实例已暂停而非卡死');
        }
        if (err?.code === 'CAPTCHA_STRATEGY_DISABLED') {
          this._pause('disabled', '验证码兜底已禁用，实例已暂停而非无限重试');
        }
        if (err?.code === 'USER_REJECTED' || err?.code === 'USER_CANCELLED') {
          this._pause('user_cancelled', '用户取消，实例已暂停');
        }
        // Transient solver/transport failure: count as a failed attempt and keep going only up to maxAttempts.
        this._publish({ lastStatus: 'attempt_failed' });
        this._emit('warn', 'captcha_attempt_failed', '验证码处理尝试失败', { attempt, maxAttempts: this.captcha.maxAttempts, errorCode: err?.code || 'ERROR', error: String(err?.message || '').slice(0, 180) });
        if (attempt >= this.captcha.maxAttempts) break;
        try {
          challenge = await refresh();
          this._publish({ lastChallenge: sanitizeCaptchaForState(challenge) });
        } catch (refreshErr) {
          this._emit('warn', 'captcha_refresh_failed', '失败后换图未成功', { attempt: attempt + 1, error: refreshErr.code || refreshErr.message });
        }
        await this._waitBackoff(attempt);
      }
    }
    this._pause('max_attempts', `验证码在 ${this.captcha.maxAttempts} 次尝试后仍未通过，实例已暂停`);
  }

  async _waitBackoff(attempt) {
    const ms = this._backoffMs(attempt);
    this._emit('info', 'captcha_backoff', '验证码重试退避', { attempt, backoffMs: ms });
    await this.sleepFn(ms);
  }
}
