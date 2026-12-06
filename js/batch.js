// Batched identification: chunking, 429 backoff, individual retry of missing items, and the scene-stability detector used by live Auto-ID.
// Pure logic (no DOM, injectable provider functions / clock) so it is unit-testable in Node.
// Why batches: one request with up to 12 labelled crops costs ~13.6k prompt tokens in a single call (vs 12 calls that each pay the
// instruction text and count against the per-minute request quota); see the design note in llm.js.
import { iou } from './tracker.js';

export const BATCH_MAX = 12;                 // stamps per request
export const BATCH_EDGE = 768;               // long edge (px) of crops sent in a batch
export const SINGLE_EDGE = 1600;             // long edge (px) of single-stamp crops (tap / individual retry)
export const BACKOFF_MS = [5000, 10000, 20000]; // waits before retry 1, 2, 3 after an HTTP 429
export const STABLE_MS = 1000;               // live Auto-ID: boxes must stay put this long before a batch fires
export const COOLDOWN_MS = 5000;             // live Auto-ID: minimum pause between two batches
export const RATE_LIMIT_MSG = 'Rate limit reached (free Gemini tier allows only a few requests per minute) - waiting before retrying';

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Split into consecutive chunks of at most `size`. */
export function chunk(arr, size = BATCH_MAX) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Run `fn`; on HTTP 429 (err.status === 429) wait delays[0], delays[1], ... and try again. At most delays.length retries, so it
 * always terminates; the last 429 is rethrown. Other errors propagate immediately.
 */
export async function withBackoff(fn, { delays = BACKOFF_MS, sleep = realSleep, onRateLimit = () => {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (e?.status !== 429 || attempt >= delays.length) throw e;
      onRateLimit({ attempt: attempt + 1, delayMs: delays[attempt], error: e });
      await sleep(delays[attempt]);
    }
  }
}

/**
 * Identify entries in chunks of `size`, one request per chunk, strictly sequential.
 * entry = { batchUrl: string (768 px JPEG), singleUrl: () => string (1600 px JPEG, only built if needed) }.
 * Items the batch answer lacks (null) are retried ONCE each via `identify`. A whole-chunk failure marks that chunk failed (no
 * retry storm); after an exhausted 429 backoff the remaining chunks are failed without sending anything.
 * `onChunk(startIndex, outcomes)` is awaited after every chunk so callers can apply results progressively.
 * @returns {Promise<{result: object|null, error: Error|null, individual: boolean}[]>} aligned with `entries`
 */
export async function identifyEntries(entries, { settings, identifyBatch, identify, sleep = realSleep, onRateLimit, onChunk, size = BATCH_MAX, delays = BACKOFF_MS }) {
  const all = [];
  let fatal = null; // exhausted rate limit: do not keep hammering the API
  for (const part of chunk(entries, size)) {
    const start = all.length;
    let outs;
    if (fatal) outs = part.map(() => ({ result: null, error: fatal, individual: false }));
    else {
      try {
        const res = await withBackoff(() => identifyBatch(settings, part.map((e) => e.batchUrl)), { delays, sleep, onRateLimit });
        outs = part.map((_, i) => ({ result: (Array.isArray(res) && res[i]) || null, error: null, individual: false }));
      } catch (e) {
        if (e?.status === 429) fatal = e;
        outs = part.map(() => ({ result: null, error: e, individual: false }));
      }
      if (!outs[0]?.error) {
        for (let i = 0; i < outs.length; i++) {
          if (outs[i].result) continue;
          if (fatal) { outs[i].error = fatal; continue; }
          outs[i].individual = true;
          try { outs[i].result = await withBackoff(() => identify(settings, part[i].singleUrl()), { delays, sleep, onRateLimit }); }
          catch (e) { if (e?.status === 429) fatal = e; outs[i].error = e; }
        }
      }
    }
    all.push(...outs);
    if (onChunk) await onChunk(start, outs);
  }
  return all;
}

/**
 * Detects a steady scene: the same set of track ids whose boxes stay within `iouMin` of the reference boxes for `holdMs`.
 * Call update(tracks, nowMs) on every tracking frame; it returns true once the scene has been steady long enough.
 */
export class StabilityMonitor {
  constructor({ holdMs = STABLE_MS, iouMin = 0.8 } = {}) { Object.assign(this, { holdMs, iouMin }); this.reset(); }
  reset() { this.ref = null; this.since = 0; }
  update(tracks, now) {
    if (!tracks.length) { this.reset(); return false; }
    const same = this.ref && this.ref.size === tracks.length && tracks.every((t) => this.ref.has(t.id) && iou(this.ref.get(t.id), t.bbox) >= this.iouMin);
    if (!same) { this.ref = new Map(tracks.map((t) => [t.id, { ...t.bbox }])); this.since = now; }
    return now - this.since >= this.holdMs;
  }
}
