// Pure-function tests (no browser): node tests/unit.test.mjs
import assert from 'node:assert';
import { View } from '../js/view.js';
import { candidateSizes, pickLargestAtFps, autoSelect } from '../js/resolution.js';
import { laplacianVariance, rgbaToGray, mapQuadToPhoto } from '../js/sharp.js';

const near = (a, b, eps = 1e-6, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} !~ ${b}`);
const mkView = (w, h, sw, sh, fit) => { const v = new View({ getContext: () => null }); v.w = w; v.h = h; v.setSource(sw, sh, fit); return v; };

/* ---- View: mapping, digital zoom ---- */
{
  const v = mkView(360, 740, 1920, 1080, 'cover');
  near(v.scale, 740 / 1080); // cover: height fits
  const [sx, sy] = v.toScreen(960, 540); near(sx, 180); near(sy, 370);
  // round trip
  const [x, y] = v.toSource(...v.toScreen(123, 456)); near(x, 123); near(y, 456);
  // zoom about an arbitrary screen point keeps the source point under it fixed
  const p = [100, 600], src = v.toSource(...p);
  v.zoomAt(3, ...p);
  near(v.zoom, 3);
  const back = v.toScreen(...src); near(back[0], p[0], 1e-6, 'anchor x'); near(back[1], p[1], 1e-6, 'anchor y');
  // the visible region never leaves the source
  const [x0, y0] = v.toSource(0, 0), [x1, y1] = v.toSource(v.w, v.h);
  assert.ok(x0 >= -1e-6 && y0 >= -1e-6 && x1 <= 1920 + 1e-6 && y1 <= 1080 + 1e-6, 'region inside source');
  // css transform maps the base (z=1) screen position onto the zoomed one
  const { z, tx, ty } = v.cssTransform(), base = mkView(360, 740, 1920, 1080, 'cover');
  for (const [px, py] of [[0, 0], [500, 300], [1920, 1080]]) {
    const [bx, by] = base.toScreen(px, py), [zx, zy] = v.toScreen(px, py);
    near(bx * z + tx, zx, 1e-6, 'css x'); near(by * z + ty, zy, 1e-6, 'css y');
  }
  // panning is clamped; zoom back to 1 restores identity
  v.panBy(-1e6, -1e6); { const [a, b] = v.toSource(v.w, v.h); near(a, 1920, 1e-6); near(b, 1080, 1e-6); }
  v.resetZoom(); near(v.zoom, 1); const [cx] = v.toScreen(960, 540); near(cx, 180);
  // zoom about the screen centre scales distances from the centre exactly
  const s0 = v.toScreen(1000, 500); v.zoomAt(2); const s2 = v.toScreen(1000, 500);
  near(s2[0] - 180, 2 * (s0[0] - 180)); near(s2[1] - 370, 2 * (s0[1] - 370));
  // contain mode (stills) + max clamp
  const c = mkView(360, 740, 1000, 500, 'contain'); near(c.scale, 0.36); c.zoomAt(100); near(c.zoom, 8);
}

/* ---- Laplacian variance ---- */
{
  const W = 64, H = 64, sharp = new Uint8ClampedArray(W * H), blur = new Uint8ClampedArray(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) sharp[y * W + x] = ((x >> 2) + (y >> 2)) % 2 ? 230 : 20; // checkerboard
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { // box blur 5x5 of the same pattern
    let s = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H) { s += sharp[yy * W + xx]; n++; } }
    blur[y * W + x] = s / n;
  }
  const flat = new Uint8ClampedArray(W * H).fill(128);
  const vs = laplacianVariance(sharp, W, H), vb = laplacianVariance(blur, W, H), vf = laplacianVariance(flat, W, H);
  assert.equal(vf, 0); assert.ok(vs > 5 * vb && vb > 0, `sharp ${vs} should dominate blur ${vb}`);
  assert.equal(laplacianVariance(new Uint8ClampedArray(4), 2, 2), 0);
  assert.deepEqual([...rgbaToGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]))], [255, 0]);
}

/* ---- video → photo mapping ---- */
{
  const quad = [[960, 540], [1000, 540], [1000, 600], [960, 600]];
  // same aspect, 2x resolution
  let m = mapQuadToPhoto(quad, { w: 1920, h: 1080 }, { w: 3840, h: 2160 });
  assert.deepEqual(m.quad[0], [1920, 1080]); near(m.scale, 2);
  // 16:9 video inside a 4:3 photo (same width): vertical centred offset
  m = mapQuadToPhoto([[0, 0], [1920, 1080]], { w: 1920, h: 1080 }, { w: 4032, h: 3024 });
  near(m.scale, 2.1); near(m.quad[0][0], 0); near(m.quad[0][1], (3024 - 1080 * 2.1) / 2); near(m.quad[1][1], 3024 - (3024 - 1080 * 2.1) / 2);
  // photo taken at 2x the zoom of the frame: points move away from the centre by 2
  m = mapQuadToPhoto(quad, { w: 1920, h: 1080 }, { w: 1920, h: 1080 }, { zoomRatio: 2 });
  near(m.quad[0][0], 960); near(m.quad[1][0], 960 + 80);
  // implausible: orientation flip, wild aspect, corner pushed outside the photo, bad sizes
  assert.equal(mapQuadToPhoto(quad, { w: 1920, h: 1080 }, { w: 3024, h: 4032 }), null);
  assert.equal(mapQuadToPhoto(quad, { w: 1920, h: 1080 }, { w: 4000, h: 1000 }), null);
  assert.equal(mapQuadToPhoto([[0, 0], [1920, 1080]], { w: 1920, h: 1080 }, { w: 1920, h: 1080 }, { zoomRatio: 2 }), null);
  assert.equal(mapQuadToPhoto(quad, { w: 0, h: 1080 }, { w: 10, h: 10 }), null);
}

/* ---- resolution selection (pure) ---- */
{
  const c = candidateSizes(4032, 3024, 16 / 9);
  assert.deepEqual(c.map((x) => `${x.w}x${x.h}`), ['1920x1080', '2560x1440', '3840x2160', '4032x3024']);
  assert.deepEqual(candidateSizes(1920, 1080, 16 / 9).map((x) => `${x.w}x${x.h}`), ['1920x1080']);
  assert.deepEqual(candidateSizes(0, 0), []);
  // largest >= 15 fps wins, regardless of order
  const r = [{ w: 1920, h: 1080, fps: 30 }, { w: 3840, h: 2160, fps: 15 }, { w: 4032, h: 3024, fps: 9 }, { w: 2560, h: 1440, fps: 24 }];
  assert.equal(pickLargestAtFps(r).w, 3840);
  assert.equal(pickLargestAtFps(r, 20).w, 2560);
  assert.equal(pickLargestAtFps([{ w: 1, h: 1, fps: 10 }]), null);

  // simulated device: fps per size; autoSelect steps up, stops at the first slow size and steps back to the best good one
  const run = async (fpsBySize, failAt) => {
    const applied = []; let cur = null;
    const out = await autoSelect(c, {
      apply: async (s) => { if (`${s.w}` === failAt) throw new Error('OverconstrainedError'); applied.push(`${s.w}`); cur = s; return true; },
      measure: async () => fpsBySize[cur.w],
    });
    return { out, applied };
  };
  let o = await run({ 1920: 30, 2560: 28, 3840: 14, 4032: 5 });
  assert.equal(o.out.chosen.w, 2560, 'steps back from 3840 (14 fps) to 2560');
  assert.deepEqual(o.applied, ['1920', '2560', '3840', '2560'], 'stopped after the first slow step, then re-applied the best');
  o = await run({ 1920: 30, 2560: 30, 3840: 30, 4032: 16 });
  assert.equal(o.out.chosen.w, 4032); assert.equal(o.applied.length, 4, 'no step-back when the max is fast enough');
  o = await run({ 1920: 8 });
  assert.equal(o.out.chosen, null, 'even the first step is too slow → null (caller falls back to 720p)');
  o = await run({ 1920: 30, 2560: 30, 3840: 30, 4032: 30 }, '2560');
  assert.equal(o.out.chosen.w, 1920, 'a rejected constraint ends the climb silently');
}
console.log('unit tests passed');

/* ---- batching: balanced chunking, grouped retry, stability ---- */
{
  const { chunk, balancedChunks, batchEdgeFor, identifyEntries, StabilityMonitor, BATCH_MAX } = await import('../js/batch.js');
  assert.equal(BATCH_MAX, 20);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 12), []);
  const idx = (n) => Array.from({ length: n }, (_, i) => i);
  const sizes = (n) => balancedChunks(idx(n)).map((c) => c.length);
  assert.deepEqual(sizes(25), [13, 12]); assert.deepEqual(sizes(28), [14, 14]); assert.deepEqual(sizes(29), [15, 14]); assert.deepEqual(sizes(40), [20, 20]); assert.deepEqual(sizes(12), [12]);
  assert.deepEqual(sizes(20), [20]); assert.deepEqual(sizes(21), [11, 10]); assert.deepEqual(sizes(41), [14, 14, 13]); assert.deepEqual(sizes(1), [1]); assert.deepEqual(sizes(0), []);
  assert.deepEqual(balancedChunks(idx(25)).flat(), idx(25), 'order preserved');
  assert.deepEqual([12, 13, 20, 24, 25].map((n) => batchEdgeFor(n)), [768, 704, 704, 768, 704]);

  const mk = (n) => Array.from({ length: n }, (_, i) => ({ batchUrl: `b${i}`, singleUrl: () => `s${i}` }));
  const R = (u) => ({ is_stamp: true, tag: u });
  // 25 entries -> 2 batch calls (13 + 12), results in order, no singles
  {
    const calls = [];
    const outs = await identifyEntries(mk(25), { settings: {}, identify: async () => { throw new Error('unexpected single'); },
      identifyBatch: async (_, urls) => { calls.push(urls.length); return urls.map(R); } });
    assert.deepEqual(calls, [13, 12]); assert.equal(outs.length, 25);
    assert.ok(outs.every((o, i) => o.result.tag === `b${i}` && !o.error && !o.individual));
  }
  // 3 missing -> exactly ONE grouped retry with those 3 crops, not 3 singles
  {
    const calls = [];
    const outs = await identifyEntries(mk(10), { settings: {}, identify: async () => { throw new Error('unexpected single'); },
      identifyBatch: async (_, urls) => { calls.push(urls.slice()); return urls.map((u, i) => (calls.length === 1 && [2, 5, 7].includes(i) ? null : R(u))); } });
    assert.equal(calls.length, 2); assert.deepEqual(calls[1], ['b2', 'b5', 'b7']);
    assert.ok(outs.every((o, i) => o.result.tag === `b${i}` && !o.individual));
  }
  // still missing after the grouped retry (<= 3) -> one single each at 1600 px; a failing single only fails that item
  {
    const singles = [], calls = [];
    const outs = await identifyEntries(mk(4), { settings: {},
      identifyBatch: async (_, urls) => { calls.push(urls.length); return urls.map((u) => (u === 'b1' || u === 'b3' ? null : R(u))); },
      identify: async (_, u) => { singles.push(u); if (u === 's3') throw new Error('bad'); return R(u); } });
    assert.deepEqual(calls, [4, 2]); assert.deepEqual(singles, ['s1', 's3']);
    assert.equal(outs[1].result.tag, 's1'); assert.ok(outs[1].individual);
    assert.equal(outs[3].result, null); assert.equal(outs[3].error.message, 'bad');
  }
  // > 3 still missing after the grouped retry -> no single spam, items flagged skipped
  {
    let singles = 0, calls = 0;
    const outs = await identifyEntries(mk(8), { settings: {}, identify: async () => { singles++; return R('x'); },
      identifyBatch: async (_, urls) => { calls++; return urls.map((u, i) => (i < 4 ? null : calls === 1 ? R(u) : null)); } });
    assert.equal(singles, 0); assert.equal(calls, 2);
    assert.ok(outs.slice(0, 4).every((o) => !o.result && o.error.skipped) && outs.slice(4).every((o) => o.result));
  }
  // grouped retry that throws -> falls through to singles (<= 3)
  {
    const singles = []; let calls = 0;
    const outs = await identifyEntries(mk(3), { settings: {}, identify: async (_, u) => { singles.push(u); return R(u); },
      identifyBatch: async (_, urls) => { if (++calls === 2) throw new Error('HTTP 500'); return urls.map((u, i) => (i === 0 ? null : R(u))); } });
    assert.deepEqual(singles, ['s0']); assert.ok(outs[0].individual && outs[0].result);
  }
  // progress callback fires per chunk
  {
    const chunks = [];
    await identifyEntries(mk(25), { settings: {}, identify: async () => null, identifyBatch: async (_, urls) => urls.map(R), onChunk: async (start, outs) => chunks.push([start, outs.length]) });
    assert.deepEqual(chunks, [[0, 13], [13, 12]]);
  }
  // fatal (exhausted 429 / daily): remaining chunks fail without any request, no singles, no grouped retry
  for (const err of [Object.assign(new Error('HTTP 429'), { status: 429 }), Object.assign(new Error('daily'), { status: 429, dailyQuota: true })]) {
    let batchCalls = 0, singles = 0;
    const outs = await identifyEntries(mk(40), { settings: {}, identify: async () => { singles++; return R('x'); }, identifyBatch: async () => { batchCalls++; throw err; } });
    assert.equal(batchCalls, 1); assert.equal(singles, 0);
    assert.ok(outs.length === 40 && outs.every((o) => !o.result && o.error === err));
  }
  // non-429 batch failure: all of that chunk fail, no individual storm, next chunk still tried
  {
    let batchCalls = 0, singles = 0;
    const outs = await identifyEntries(mk(25), { settings: {}, identify: async () => { singles++; return R('x'); },
      identifyBatch: async (_, urls) => { if (++batchCalls === 1) throw new Error('HTTP 500'); return urls.map(R); } });
    assert.equal(singles, 0); assert.equal(batchCalls, 2);
    assert.ok(outs.slice(0, 13).every((o) => o.error?.message === 'HTTP 500') && outs[13].result);
  }
  // stability monitor: steady >= holdMs, resets on movement or on a new/lost track
  {
    const box = (id, x) => ({ id, bbox: { x, y: 0, w: 100, h: 100 } });
    const m = new StabilityMonitor({ holdMs: 1000 });
    assert.equal(m.update([], 0), false);
    assert.equal(m.update([box(1, 0), box(2, 200)], 0), false);
    assert.equal(m.update([box(1, 2), box(2, 201)], 600), false);
    assert.equal(m.update([box(1, 1), box(2, 200)], 1000), true);
    assert.equal(m.update([box(1, 1), box(2, 200), box(3, 400)], 1100), false); // new track
    assert.equal(m.update([box(1, 1), box(2, 200), box(3, 400)], 2000), false);
    assert.equal(m.update([box(1, 1), box(2, 200), box(3, 400)], 2100), true);
    assert.equal(m.update([box(1, 1), box(2, 90), box(3, 400)], 2200), false); // moved (IoU < 0.8)
    assert.equal(m.update([box(1, 1), box(2, 90), box(3, 400)], 3200), true);
    // slow drift is measured against the reference, not the previous frame
    const d = new StabilityMonitor({ holdMs: 1000 }); d.update([box(1, 0)], 0);
    for (let i = 1; i <= 10; i++) d.update([box(1, i * 5)], i * 200);
    assert.equal(d.update([box(1, 55)], 2200), false);
  }
}

/* ---- limiter: sliding window, FIFO, settings, countdown, 429 parsing / auto-resume ---- */
{
  const { RateLimiter, effectiveMax, parseDuration, parseRetryText, parseRetryAfterHeader, quotaError, DEFAULT_MAX, PAID_MAX, DAILY_MSG } = await import('../js/limiter.js');
  const flush = () => new Promise((r) => setImmediate(r));
  class Clock { // fake clock + timers
    constructor() { this.t = 1_000_000; this.timers = []; this.id = 0; }
    now = () => this.t;
    setTimer = (fn, ms) => { const id = ++this.id; this.timers.push({ id, at: this.t + ms, fn }); return id; };
    clearTimer = (id) => { this.timers = this.timers.filter((x) => x.id !== id); };
    async advance(ms) {
      const end = this.t + ms;
      for (;;) {
        await flush();
        const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        this.timers = this.timers.filter((x) => x !== next); this.t = Math.max(this.t, next.at); next.fn();
      }
      this.t = end; await flush();
    }
  }
  const mkLim = (o = {}) => { const c = new Clock(); return { c, l: new RateLimiter({ now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...o }) }; };

  assert.equal(DEFAULT_MAX, 12); assert.equal(PAID_MAX, 300);
  assert.equal(effectiveMax({}), 12); assert.equal(effectiveMax({ maxRpm: 5 }), 5); assert.equal(effectiveMax({ maxRpm: 0 }), 12);
  assert.equal(effectiveMax({ maxRpm: 9999 }), 300); assert.equal(effectiveMax({ maxRpm: 5, paidTier: true }), 300); assert.equal(effectiveMax({ maxRpm: 'x' }), 12);

  // sliding window + FIFO: max 3/min, 5 requests -> 3 immediately, #4 when #1 leaves the window, #5 when #2 does
  {
    const { c, l } = mkLim({ max: 3 }); const log = [];
    for (let i = 1; i <= 5; i++) l.schedule(() => { log.push([i, c.t - 1_000_000]); return i; });
    await flush();
    assert.deepEqual(log, [[1, 0], [2, 0], [3, 0]]); assert.equal(l.pending, 2);
    await c.advance(59_999); assert.equal(log.length, 3);
    await c.advance(1); assert.deepEqual(log.slice(3), [[4, 60_000], [5, 60_000]]); // the first three left the window together; FIFO order kept
  }
  // (cleaner) sliding window with staggered sends
  {
    const { c, l } = mkLim({ max: 2 }); const times = [];
    const send = () => l.schedule(() => times.push(c.t - 1_000_000));
    send(); await c.advance(10_000); send(); send(); send(); await flush();
    assert.deepEqual(times, [0, 10_000]); // 3rd and 4th wait
    await c.advance(50_000); assert.deepEqual(times, [0, 10_000, 60_000]);
    await c.advance(10_000); assert.deepEqual(times, [0, 10_000, 60_000, 70_000]);
  }
  // max can be changed on the fly (paid tier) -> queue drains at once
  {
    const { c, l } = mkLim({ max: 1 }); let n = 0;
    for (let i = 0; i < 5; i++) l.schedule(() => n++);
    await flush(); assert.equal(n, 1);
    l.setMax(300); await flush(); assert.equal(n, 5);
    l.setMax(0); assert.equal(l.max, 12);
  }
  // countdown callbacks: every second while waiting, null when nothing waits any more
  {
    const calls = []; const { c, l } = mkLim({ max: 1, onWait: (ms) => calls.push(ms === null ? null : Math.ceil(ms / 1000)) });
    l.schedule(() => 1); l.schedule(() => 2); await flush();
    assert.deepEqual(calls, [60]);
    await c.advance(3000); assert.deepEqual(calls.slice(0, 4), [60, 59, 58, 57]);
    await c.advance(57_000); assert.equal(calls.at(-1), null); assert.equal(l.pending, 0);
    const n = calls.length; await c.advance(5000); assert.equal(calls.length, n, 'no callbacks once nothing waits');
  }
  // errors / results of scheduled jobs propagate
  {
    const { l } = mkLim();
    assert.equal(await l.schedule(async () => 'x'), 'x');
    await assert.rejects(l.schedule(() => { throw new Error('boom'); }), /boom/);
  }

  // 429 parsing
  const MSG = 'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit. \n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, model: gemini-3.5-flash-lite\nPlease retry in 57.42s.';
  assert.equal(parseRetryText(MSG), 57.42); assert.equal(parseRetryText('nothing'), null);
  assert.equal(parseDuration('57s'), 57); assert.equal(parseDuration('57.42s'), 57.42); assert.equal(parseDuration('abc'), null);
  assert.equal(parseDuration({ seconds: 3, nanos: 5e8 }), 3.5);
  assert.equal(parseRetryAfterHeader('30'), 30);
  assert.equal(parseRetryAfterHeader('Wed, 21 Oct 2015 07:28:30 GMT', Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')), 30);
  assert.equal(parseRetryAfterHeader('Wed, 21 Oct 2015 07:28:30 GMT', Date.parse('Thu, 22 Oct 2015 07:28:00 GMT')), 0);
  assert.equal(parseRetryAfterHeader('garbage'), null);
  { // exact message text only (no details) -> 57.42 s rounded up + 1 s margin
    const e = quotaError(429, JSON.stringify({ error: { code: 429, message: MSG, status: 'RESOURCE_EXHAUSTED' } }), null);
    assert.equal(e.status, 429); assert.equal(e.retryAfterMs, 59_000); assert.equal(e.dailyQuota, false);
    assert.ok(e.message.startsWith('HTTP 429: You exceeded your current quota'));
  }
  { // RetryInfo '57s' wins over text; QuotaFailure id kept
    const body = { error: { code: 429, message: 'quota', details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '57s' }] } };
    const e = quotaError(429, JSON.stringify(body), null);
    assert.equal(e.retryAfterMs, 58_000); assert.equal(e.quotaId, 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'); assert.equal(e.dailyQuota, false);
    assert.equal(quotaError(429, JSON.stringify({ error: { message: 'x', details: [{ '@type': 'x.RetryInfo', retryDelay: '57.42s' }] } }), null).retryAfterMs, 59_000);
  }
  { // Retry-After header: seconds and HTTP date
    const h = (v) => ({ get: (k) => (k === 'retry-after' ? v : null) });
    assert.equal(quotaError(429, '{"error":{"message":"slow down"}}', h('10')).retryAfterMs, 11_000);
    const date = new Date(Date.now() + 20_000).toUTCString();
    const ms = quotaError(429, 'plain text body', h(date), Date.now()).retryAfterMs;
    assert.ok(ms >= 20_000 && ms <= 22_000, `date header -> ${ms}`);
  }
  { // no delay anywhere -> null (limiter falls back to exponential backoff); non-429 carries no quota fields
    assert.equal(quotaError(429, '{"error":{"message":"slow down"}}', null).retryAfterMs, null);
    const e = quotaError(500, '{"error":{"message":"oops"}}', null); assert.equal(e.status, 500); assert.equal(e.retryAfterMs, undefined);
  }
  { // daily detection: quotaId PerDay, or text
    const d1 = quotaError(429, JSON.stringify({ error: { message: 'x', details: [{ '@type': 'a.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }), null);
    assert.equal(d1.dailyQuota, true); assert.equal(d1.quotaId, 'GenerateRequestsPerDayPerProjectPerModel-FreeTier');
    assert.equal(quotaError(429, '{"error":{"message":"Exceeded the daily limit"}}', null).dailyQuota, true);
    assert.equal(quotaError(429, '{"error":{"message":"limit of 20 requests per day"}}', null).dailyQuota, true);
  }

  // auto-resume: 429 once with a delay -> queue paused (countdown), then the SAME request is re-sent and delivered
  {
    const waits = []; const { c, l } = mkLim({ max: 12, onWait: (ms) => waits.push(ms) });
    let calls = 0; const sentAt = [];
    const fn = async () => { sentAt.push(c.t - 1_000_000); if (++calls === 1) throw quotaError(429, JSON.stringify({ error: { message: 'Please retry in 57.42s.' } }), null, c.t); return 'ok'; };
    let done = null, failed = null;
    const p1 = l.run(fn).then((r) => (done = r), (e) => (failed = e));
    const p2 = l.run(async () => 'other'); let p2done = false; p2.then(() => (p2done = true));
    await c.advance(1); // 1st request fails with 429 -> paused
    assert.equal(calls, 1); assert.equal(done, null); assert.equal(failed, null);
    assert.ok(l.waitMs() > 55_000 && l.waitMs() <= 60_000, `paused for ${l.waitMs()}`);
    assert.ok(waits.length && waits.at(-1) > 55_000, 'countdown started');
    await c.advance(30_000); assert.equal(calls, 1); assert.equal(done, null);
    await c.advance(30_000); await c.advance(2_000); // pause (59 s) + window refill (60 s) elapsed
    await p1; assert.equal(done, 'ok'); assert.equal(failed, null); assert.equal(calls, 2);
    assert.ok(sentAt[1] >= 59_000, `re-sent at ${sentAt[1]}`);
    await p2; assert.ok(p2done, 'queued request delivered afterwards (FIFO, re-send goes first)');
    assert.equal(l.waitMs(), 0); assert.equal(waits.at(-1), null, 'countdown hidden at the end');
  }
  // the window is filled on 429: no burst right after the pause
  {
    const { c, l } = mkLim({ max: 3 });
    l.pause(10_000); const times = []; for (let i = 0; i < 4; i++) l.schedule(() => times.push(c.t - 1_000_000));
    await c.advance(10_000); assert.deepEqual(times, [], 'window still full after the pause (filled with `max` entries)');
    await c.advance(50_000); assert.equal(times.length, 3); assert.equal(l.pending, 1);
  }
  // no delay parsed -> exponential fallback 5 s, 10 s ...; capped at 6 retries, then the 429 is rethrown
  {
    const { c, l } = mkLim({ max: 100, windowMs: 1000 }); let calls = 0;
    const p = l.run(async () => { calls++; throw quotaError(429, '{"error":{"message":"slow"}}', null); }); p.catch(() => {});
    await c.advance(1); assert.equal(calls, 1); assert.ok(Math.abs(l.waitMs() - 5000) < 5);
    await c.advance(5000); assert.equal(calls, 2); assert.ok(Math.abs(l.waitMs() - 10_000) < 5);
    await c.advance(500_000);
    await assert.rejects(p, (e) => e.status === 429); assert.equal(calls, 7, '1 call + 6 retries');
  }
  // daily quota: not retried, clear message, further requests for that key fail fast without being sent
  {
    const { c, l } = mkLim(); let calls = 0;
    const err = () => quotaError(429, JSON.stringify({ error: { message: 'x', details: [{ '@type': 'a.QuotaFailure', violations: [{ quotaId: 'RequestsPerDay-FreeTier' }] }] } }), null);
    await assert.rejects(l.run(async () => { calls++; throw err(); }, { key: 'm' }), (e) => e.message === DAILY_MSG && e.dailyQuota);
    assert.equal(calls, 1); assert.equal(l.waitMs(), 0, 'not paused');
    await assert.rejects(l.run(async () => { calls++; return 'x'; }, { key: 'm' }), (e) => e.message === DAILY_MSG);
    assert.equal(calls, 1, 'fast-fail, nothing sent');
    assert.equal(await l.run(async () => 'other model', { key: 'm2' }), 'other model');
    await c.advance(11 * 60_000); assert.equal(await l.run(async () => 'later', { key: 'm' }), 'later');
  }
  // non-429 errors are not retried
  { const { l } = mkLim(); let calls = 0; await assert.rejects(l.run(async () => { calls++; throw Object.assign(new Error('HTTP 500'), { status: 500 }); })); assert.equal(calls, 1); }
}

/* ---- llm.js: every provider HTTP call goes through the limiter (fake fetch + fake clock) ---- */
{
  const { limiter } = await import('../js/limiter.js');
  const { identifyBatch, identify, testConnection } = await import('../js/llm.js');
  const flush = () => new Promise((r) => setImmediate(r));
  let t = 5_000_000; const timers = [];
  Object.assign(limiter, { now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {} });
  limiter.sent = []; limiter.pausedUntil = 0;
  const advance = async (ms) => { const end = t + ms; for (;;) { await flush(); const i = timers.findIndex((x) => x.at <= end); if (i < 0) break; const [x] = timers.splice(i, 1); t = Math.max(t, x.at); x.fn(); } t = end; await flush(); };
  const ok = (text) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) });
  const settings = { provider: 'gemini', gemini: { key: 'test-key-not-real', model: 'm' }, maxRpm: 2 };
  const item = (i) => ({ index: i, is_stamp: true, country: 'X', confidence: 0.5, reasoning: 'r' });
  const sends = []; let mode = 'ok';
  globalThis.fetch = async (url, init) => {
    sends.push(t);
    if (mode === '429-once') { mode = 'ok'; return { ok: false, status: 429, headers: { get: () => null }, text: async () => JSON.stringify({ error: { code: 429, message: 'Please retry in 57.42s.' } }) }; }
    return ok(JSON.stringify([item(1)]));
  };
  // Max requests per minute = 2: the 3rd request waits for the window
  const done = []; for (let i = 0; i < 3; i++) identifyBatch(settings, ['data:image/jpeg;base64,AAAA']).then(() => done.push(i));
  await flush(); await flush(); assert.equal(sends.length, 2); assert.equal(limiter.pending, 1);
  await advance(60_000); assert.equal(sends.length, 3); assert.deepEqual(done.sort(), [0, 1, 2]);
  // 429 with a delay: paused, auto re-sent, result delivered, no error
  sends.length = 0; mode = '429-once'; limiter.setMax(300);
  let res = null, err = null; identifyBatch({ ...settings, paidTier: true }, ['data:image/jpeg;base64,AAAA']).then((r) => (res = r), (e) => (err = e));
  await advance(1); assert.equal(sends.length, 1); assert.equal(res, null); assert.ok(limiter.waitMs() > 55_000);
  await advance(60_000); assert.equal(sends.length, 2); assert.equal(err, null); assert.ok(res && res[0].is_stamp);
  // paid tier lifts the cap
  sends.length = 0; const s2 = { ...settings, paidTier: true };
  for (let i = 0; i < 20; i++) identify(s2, 'data:image/jpeg;base64,AAAA').catch(() => {});
  await flush(); await flush(); assert.equal(sends.length, 20);
  // testConnection is excluded from the budget
  limiter.setMax(1); limiter.sent = [t, t]; sends.length = 0;
  const tc = testConnection({ ...settings, maxRpm: 1 }).catch(() => 'fail'); await flush(); await flush();
  assert.equal(sends.length, 1, 'testConnection sent immediately despite a full window');
  // payload: 20 crops of ~120 KB base64 stay far below Gemini's 20 MB inline limit (real-crop sizes are asserted in the browser tests)
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(120_000); let body = '';
  globalThis.fetch = async (u, init) => { body = init.body; return ok('[]'); };
  limiter.setMax(300); limiter.sent = [];
  await identifyBatch({ ...settings, paidTier: true }, Array.from({ length: 20 }, () => big));
  console.log(`      20 x 120 KB crops -> request body ${(body.length / 1e6).toFixed(2)} MB (limit 20 MB)`);
  assert.ok(body.length < 4_000_000);
  void tc;
}
console.log('limiter / llm tests passed');
