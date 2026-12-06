// Batched identification: balanced chunking, grouped retry of missing items, and the scene-stability detector used by live Auto-ID.
// Pure logic (no DOM, injectable provider functions) so it is unit-testable in Node. Rate limiting and HTTP 429 handling live in
// limiter.js (every provider call is wrapped there), so nothing in here sleeps or counts requests.
// Why batches: one request with up to 20 labelled crops costs ~1.1k prompt tokens per image in a single call (vs 20 calls that each
// pay the instruction text and count against the per-minute request quota); see the design note in llm.js.
import { iou } from './tracker.js';

export const BATCH_MAX = 20;                 // max stamps per request
export const EDGE_SMALL = 768, EDGE_LARGE = 704; // crop long edge (px): 768 up to 12 stamps per request, 704 above
export const CHUNK_TARGET = 14;             // when a job needs several requests, each carries about this many stamps
export const SINGLE_EDGE = 1600;             // long edge (px) of single-stamp crops (tap / individual fallback)
export const SINGLES_MAX = 3;                // after a grouped retry at most this many singles are sent, else leave them unidentified
export const STABLE_MS = 1000;               // live Auto-ID: boxes must stay put this long before a batch fires
export const COOLDOWN_MS = 5000;             // live Auto-ID: minimum pause between two batches

/** Split into consecutive chunks of at most `size`. */
export function chunk(arr, size = BATCH_MAX) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
/** Number of requests for `len` stamps: one request up to BATCH_MAX; beyond that balanced chunks of about CHUNK_TARGET (25 -> 2, 40 -> 3). */
const chunkCount = (len, max = BATCH_MAX) => (len <= max ? 1 : Math.ceil(len / Math.min(max, CHUNK_TARGET)));
/** Balanced chunks: sizes differ by at most one, larger ones first (25 -> 13+12, 40 -> 14+13+13, 12 -> 12, 20 -> 20). Never above `max`. */
export function balancedChunks(arr, max = BATCH_MAX) {
  if (!arr.length) return [];
  const n = chunkCount(arr.length, max), base = Math.floor(arr.length / n), extra = arr.length % n, out = [];
  let at = 0;
  for (let i = 0; i < n; i++) { const len = base + (i < extra ? 1 : 0); out.push(arr.slice(at, at + len)); at += len; }
  return out;
}
/** Crop long edge for a job of `count` stamps (largest balanced chunk > 12 -> 704 px, else 768 px). */
export const batchEdgeFor = (count, max = BATCH_MAX) => (Math.ceil(count / chunkCount(count, max)) > 12 ? EDGE_LARGE : EDGE_SMALL);

/** Errors after which further requests are pointless: daily quota, or per-minute 429 retries exhausted. */
const isFatal = (e) => e?.status === 429 || e?.dailyQuota;

/**
 * Identify entries in balanced chunks of <= `size`, one request per chunk, strictly sequential (the limiter paces them).
 * entry = { batchUrl: string (704/768 px JPEG), singleUrl: () => string (1600 px JPEG, only built if needed) }.
 * Items a chunk answer lacks (null) are retried TOGETHER as one smaller batch (same crops); only items that still fail after that are
 * sent as single requests - and only if there are <= SINGLES_MAX of them, otherwise they stay unidentified (error.skipped = true).
 * A whole-chunk failure marks that chunk failed (no retry storm); after a fatal error (daily quota / exhausted 429 retries) the
 * remaining chunks are failed without sending anything. `onChunk(startIndex, outcomes)` is awaited after every chunk.
 * @returns {Promise<{result: object|null, error: Error|null, individual: boolean}[]>} aligned with `entries`
 */
export async function identifyEntries(entries, { settings, identifyBatch, identify, onChunk, size = BATCH_MAX }) {
  const all = [];
  let fatal = null;
  for (const part of balancedChunks(entries, size)) {
    const start = all.length;
    let outs;
    if (fatal) outs = part.map(() => ({ result: null, error: fatal, individual: false }));
    else {
      try {
        const res = await identifyBatch(settings, part.map((e) => e.batchUrl));
        outs = part.map((_, i) => ({ result: (Array.isArray(res) && res[i]) || null, error: null, individual: false }));
      } catch (e) {
        if (isFatal(e)) fatal = e;
        outs = part.map(() => ({ result: null, error: e, individual: false }));
      }
      const missing = outs.map((o, i) => (o.result || o.error ? -1 : i)).filter((i) => i >= 0);
      if (missing.length) {
        try { // grouped retry: ONE request with only the missing crops
          const res = await identifyBatch(settings, missing.map((i) => part[i].batchUrl));
          missing.forEach((i, k) => { if (Array.isArray(res) && res[k]) outs[i].result = res[k]; });
        } catch (e) { if (isFatal(e)) fatal = e; }
        const still = missing.filter((i) => !outs[i].result);
        if (fatal) still.forEach((i) => { outs[i].error = fatal; });
        else if (still.length > SINGLES_MAX) still.forEach((i) => { outs[i].error = Object.assign(new Error('not identified'), { skipped: true }); });
        else {
          for (const i of still) {
            if (fatal) { outs[i].error = fatal; continue; }
            outs[i].individual = true;
            try { outs[i].result = await identify(settings, part[i].singleUrl()); }
            catch (e) { if (isFatal(e)) fatal = e; outs[i].error = e; }
            if (!outs[i].result && !outs[i].error) outs[i].error = new Error('no answer');
          }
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
