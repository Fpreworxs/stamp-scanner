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

/* ---- batching: chunking, 429 backoff, individual retry, stability ---- */
{
  const { chunk, withBackoff, identifyEntries, StabilityMonitor, BATCH_MAX, BACKOFF_MS } = await import('../js/batch.js');
  assert.equal(BATCH_MAX, 12); assert.deepEqual(BACKOFF_MS, [5000, 10000, 20000]);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 12), []);
  assert.deepEqual(chunk(Array.from({ length: 17 }, (_, i) => i)).map((c) => c.length), [12, 5]);
  assert.deepEqual(chunk(Array.from({ length: 12 }, (_, i) => i)).map((c) => c.length), [12]);

  const e429 = () => Object.assign(new Error('HTTP 429'), { status: 429 });
  // backoff: fake clock records the waits; succeeds on the 3rd call
  {
    const waits = [], notes = []; let calls = 0;
    const r = await withBackoff(async () => { if (++calls < 3) throw e429(); return 'ok'; }, { sleep: async (ms) => waits.push(ms), onRateLimit: (i) => notes.push(i.attempt) });
    assert.equal(r, 'ok'); assert.deepEqual(waits, [5000, 10000]); assert.deepEqual(notes, [1, 2]);
  }
  // backoff is bounded: 1 call + 3 retries, then the 429 is rethrown (no endless loop)
  {
    const waits = []; let calls = 0;
    await assert.rejects(withBackoff(async () => { calls++; throw e429(); }, { sleep: async (ms) => waits.push(ms) }), (e) => e.status === 429);
    assert.equal(calls, 4); assert.deepEqual(waits, [5000, 10000, 20000]);
  }
  // other errors are not retried
  { let calls = 0; await assert.rejects(withBackoff(async () => { calls++; throw new Error('boom'); }, { sleep: async () => {} })); assert.equal(calls, 1); }

  const mk = (n) => Array.from({ length: n }, (_, i) => ({ batchUrl: `b${i}`, singleUrl: () => `s${i}` }));
  const R = (u) => ({ is_stamp: true, tag: u });
  // 17 entries -> 2 batch calls (12 + 5), results in order
  {
    const calls = [];
    const outs = await identifyEntries(mk(17), { settings: {}, sleep: async () => {}, identify: async () => { throw new Error('unexpected single'); },
      identifyBatch: async (_, urls) => { calls.push(urls.length); return urls.map(R); } });
    assert.deepEqual(calls, [12, 5]); assert.equal(outs.length, 17);
    assert.ok(outs.every((o, i) => o.result.tag === `b${i}` && !o.error && !o.individual));
  }
  // missing item -> exactly one individual retry (with the 1600 px url); a failing individual retry is an error for that item only
  {
    const singles = [];
    const outs = await identifyEntries(mk(4), { settings: {}, sleep: async () => {},
      identifyBatch: async (_, urls) => urls.map((u, i) => (i === 1 || i === 3 ? null : R(u))),
      identify: async (_, u) => { singles.push(u); if (u === 's3') throw new Error('bad'); return R(u); } });
    assert.deepEqual(singles, ['s1', 's3']);
    assert.equal(outs[1].result.tag, 's1'); assert.ok(outs[1].individual);
    assert.equal(outs[3].result, null); assert.equal(outs[3].error.message, 'bad');
  }
  // batch 429 -> waits then succeeds; progress callback fires per chunk
  {
    const waits = [], chunks = []; let calls = 0;
    await identifyEntries(mk(13), { settings: {}, sleep: async (ms) => waits.push(ms), identify: async () => null,
      identifyBatch: async (_, urls) => { if (++calls === 1) throw e429(); return urls.map(R); },
      onChunk: async (start, outs) => chunks.push([start, outs.length]) });
    assert.deepEqual(waits, [5000]); assert.deepEqual(chunks, [[0, 12], [12, 1]]);
  }
  // persistent 429: bounded retries, first chunk fails, the remaining chunk is failed without any request, no individual retries
  {
    const waits = []; let batchCalls = 0, singles = 0;
    const outs = await identifyEntries(mk(14), { settings: {}, sleep: async (ms) => waits.push(ms), identify: async () => { singles++; return R('x'); },
      identifyBatch: async () => { batchCalls++; throw e429(); } });
    assert.equal(batchCalls, 4); assert.equal(singles, 0); assert.deepEqual(waits, [5000, 10000, 20000]);
    assert.ok(outs.length === 14 && outs.every((o) => !o.result && o.error?.status === 429));
  }
  // non-429 batch failure: all of that chunk fail, no individual storm, next chunk still tried
  {
    let batchCalls = 0, singles = 0;
    const outs = await identifyEntries(mk(13), { settings: {}, sleep: async () => {}, identify: async () => { singles++; return R('x'); },
      identifyBatch: async (_, urls) => { if (++batchCalls === 1) throw new Error('HTTP 500'); return urls.map(R); } });
    assert.equal(singles, 0); assert.equal(batchCalls, 2);
    assert.ok(outs.slice(0, 12).every((o) => o.error?.message === 'HTTP 500') && outs[12].result);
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
