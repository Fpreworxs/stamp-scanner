// Shared client-side request budget for ALL provider calls (single tap, batches, grouped retries, individual fallback, live Auto-ID).
// One sliding 60 s window, FIFO queue, automatic pause + re-send on HTTP 429 (parsing the server's retry delay).
// Pure logic: clock and timers are injectable (see RateLimiter fields now / setTimer / clearTimer) so it is unit-testable in Node.

export const WINDOW_MS = 60000;
export const DEFAULT_MAX = 12;       // Gemini free tier allows 15 requests/min; stay below it
export const PAID_MAX = 300;
export const MAX_429_RETRIES = 6;    // per request, then the 429 is rethrown (no endless loops)
export const DAILY_MSG = 'Daily free quota used up for this model - try again tomorrow, switch model, or enable a paid tier';
const DAILY_BLOCK_MS = 10 * 60000;

export const effectiveMax = (s) => (s?.paidTier ? PAID_MAX : Math.min(PAID_MAX, Math.max(1, Math.floor(Number(s?.maxRpm)) || DEFAULT_MAX)));

/* ---------- 429 parsing ---------- */

/** '57s' / '57.42s' / '0.5s' / {seconds, nanos} -> seconds (or null). */
export function parseDuration(v) {
  if (v && typeof v === 'object') { const s = Number(v.seconds || 0) + Number(v.nanos || 0) / 1e9; return Number.isFinite(s) ? s : null; }
  const m = /^\s*(\d+(?:\.\d+)?)\s*s\s*$/i.exec(String(v ?? ''));
  return m ? parseFloat(m[1]) : null;
}
/** "Please retry in 57.42s." -> 57.42 */
export function parseRetryText(text) {
  const m = /retry in\s+(\d+(?:\.\d+)?)\s*s/i.exec(String(text ?? ''));
  return m ? parseFloat(m[1]) : null;
}
/** Retry-After header: delta-seconds or HTTP date -> seconds (or null). */
export function parseRetryAfterHeader(v, now = Date.now()) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, (t - now) / 1000) : null;
}
const typeOf = (d) => String(d?.['@type'] ?? '');

/**
 * Build the Error for a failed HTTP response. For 429 it carries: retryAfterMs (ceil(seconds) + 1 s margin, or null when the server
 * gave no delay), quotaId, dailyQuota. Delay sources in order: RetryInfo.retryDelay, "Please retry in Ns" text, Retry-After header.
 */
export function quotaError(status, bodyText, headers = null, now = Date.now()) {
  let msg = String(bodyText ?? '').slice(0, 300), j = null;
  try { j = JSON.parse(bodyText); msg = j.error?.message || j.message || msg; } catch { /* keep raw */ }
  const err = new Error(`HTTP ${status}: ${msg}`); err.status = status;
  if (status !== 429) return err;
  const details = Array.isArray(j?.error?.details) ? j.error.details : [];
  const info = details.find((d) => /RetryInfo$/.test(typeOf(d)));
  const failure = details.find((d) => /QuotaFailure$/.test(typeOf(d)));
  const ids = (failure?.violations || []).map((v) => v?.quotaId).filter(Boolean);
  const hdr = headers?.get ? headers.get('retry-after') : headers?.['retry-after'];
  const sec = parseDuration(info?.retryDelay) ?? parseRetryText(msg) ?? parseRetryAfterHeader(hdr, now);
  err.retryAfterMs = sec === null ? null : (Math.ceil(sec) + 1) * 1000;
  err.quotaId = ids[0] || null;
  err.dailyQuota = ids.some((q) => /PerDay/i.test(q)) || /per ?day|daily/i.test(msg);
  return err;
}

/* ---------- limiter ---------- */

export class RateLimiter {
  constructor({ max = DEFAULT_MAX, windowMs = WINDOW_MS, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (h) => clearTimeout(h), tickMs = 1000, onWait = null } = {}) {
    Object.assign(this, { max, windowMs, now, setTimer, clearTimer, tickMs, onWait });
    this.sent = [];        // send timestamps inside the window
    this.queue = [];       // FIFO of { fn, resolve, reject }
    this.pausedUntil = 0;
    this.timer = null;
    this.waiting = false;
    this.daily = new Map(); // key -> { until, err }
  }
  setMax(n) { const m = Math.max(1, Math.floor(Number(n)) || DEFAULT_MAX); if (m !== this.max) { this.max = m; this.pump(); } }
  get pending() { return this.queue.length; }
  /** ms until the next request may be sent (0 = now). */
  waitMs() {
    const t = this.now();
    this.sent = this.sent.filter((s) => s > t - this.windowMs);
    const win = this.sent.length >= this.max ? this.sent[this.sent.length - this.max] + this.windowMs - t : 0;
    return Math.max(0, this.pausedUntil - t, win);
  }
  /** Queue fn; it runs (and counts against the budget) when a slot is free. */
  schedule(fn, { front = false } = {}) {
    return new Promise((resolve, reject) => { const job = { fn, resolve, reject }; if (front) this.queue.unshift(job); else this.queue.push(job); this.pump(); });
  }
  /** Stop sending for ms and fill the window, so that nothing bursts right after the pause. */
  pause(ms) {
    const t = this.now();
    this.pausedUntil = Math.max(this.pausedUntil, t + ms);
    this.sent = this.sent.filter((s) => s > t - this.windowMs);
    while (this.sent.length < this.max) this.sent.push(t);
    this.pump();
  }
  pump() {
    if (this.timer !== null) { this.clearTimer(this.timer); this.timer = null; }
    while (this.queue.length) {
      const wait = this.waitMs();
      if (wait > 0) {
        this.waiting = true; this.onWait?.(wait);
        this.timer = this.setTimer(() => { this.timer = null; this.pump(); }, Math.min(wait, this.tickMs));
        return;
      }
      this.sent.push(this.now());
      const job = this.queue.shift();
      try { job.resolve(job.fn()); } catch (e) { job.reject(e); }
    }
    if (this.waiting) { this.waiting = false; this.onWait?.(null); }
  }
  /**
   * schedule(fn) + 429 handling: on HTTP 429 pause for the server's delay (exponential fallback 5/10/20/40/60 s), then re-send the same
   * request at the head of the queue; at most `maxRetries` times. A DAILY quota error is not retried (and further requests for the
   * same `key` fail fast for 10 minutes without being sent).
   */
  async run(fn, { key = '', maxRetries = MAX_429_RETRIES } = {}) {
    for (let attempt = 0; ; attempt++) {
      const d = this.daily.get(key);
      if (d && d.until > this.now()) throw d.err;
      try { return await this.schedule(fn, { front: attempt > 0 }); }
      catch (e) {
        if (e?.status !== 429) throw e;
        if (e.dailyQuota) { e.rawMessage = e.message; e.message = DAILY_MSG; this.daily.set(key, { until: this.now() + DAILY_BLOCK_MS, err: e }); throw e; }
        if (attempt >= maxRetries) throw e;
        this.pause(e.retryAfterMs ?? Math.min(60000, 5000 * 2 ** attempt));
      }
    }
  }
}

export const limiter = new RateLimiter();
