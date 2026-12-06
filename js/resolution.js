// Pure helpers (no DOM) for choosing the live-view resolution: the largest one that still keeps >= MIN_FPS.
export const MIN_FPS = 15;
const LADDER_LONG_EDGES = [1920, 2560, 3840]; // 1080p → 1440p → 2160p, then the sensor/track maximum

/** Ascending candidate sizes {w,h} (landscape) from 1080p up to the track maximum, same aspect as the current stream. */
export function candidateSizes(maxW, maxH, aspect = 16 / 9) {
  if (!(maxW > 0 && maxH > 0)) return [];
  const long = Math.max(maxW, maxH), shortMax = Math.min(maxW, maxH);
  const out = [];
  const push = (w, h) => { w = Math.round(w); h = Math.round(h); if (w > 0 && h > 0 && !out.some((c) => c.w === w && c.h === h)) out.push({ w, h }); };
  for (const edge of LADDER_LONG_EDGES) {
    if (edge >= long) break;
    const h = edge / aspect;
    if (h <= shortMax) push(edge, h);
  }
  push(long, shortMax); // the maximum itself (sensor aspect)
  return out.filter((c, i) => i === 0 || c.w * c.h > out[i - 1].w * out[i - 1].h).sort((a, b) => a.w * a.h - b.w * b.h);
}

/** results: [{w,h,fps}] → the largest (by pixel count) entry with fps >= minFps, or null. */
export function pickLargestAtFps(results, minFps = MIN_FPS) {
  const ok = results.filter((r) => r.fps >= minFps);
  return ok.length ? ok.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a)) : null;
}

/**
 * Step up through `candidates` (ascending). `apply({w,h})` → Promise<boolean> switches the stream,
 * `measure()` → Promise<fps>. Stops at the first size that fails or drops below minFps and steps back to the best
 * good one (re-applying it). Returns { chosen:{w,h,fps}|null, results }.
 */
export async function autoSelect(candidates, { apply, measure, minFps = MIN_FPS }) {
  const results = [];
  let current = null;
  for (const c of candidates) {
    let ok = false;
    try { ok = await apply(c); } catch { ok = false; }
    if (!ok) break;
    current = c;
    const fps = await measure();
    results.push({ ...c, fps });
    if (!(fps >= minFps)) break;
  }
  const chosen = pickLargestAtFps(results, minFps);
  if (chosen && current && (chosen.w !== current.w || chosen.h !== current.h)) { try { await apply(chosen); } catch { /* keep going */ } }
  return { chosen, results };
}
