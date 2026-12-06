// Simple IoU tracker: persistent IDs, EMA smoothing of quad corners, short-term persistence over missed frames.
const orderQuad = (q) => {
  // canonical order tl, tr, br, bl (works for rotations < 45°)
  const pts = q.map((_, i) => [q[i][0], q[i][1]]);
  const sum = (p) => p[0] + p[1], dif = (p) => p[0] - p[1];
  const tl = pts.reduce((a, b) => (sum(b) < sum(a) ? b : a)), br = pts.reduce((a, b) => (sum(b) > sum(a) ? b : a));
  const tr = pts.reduce((a, b) => (dif(b) > dif(a) ? b : a)), bl = pts.reduce((a, b) => (dif(b) < dif(a) ? b : a));
  return [tl, tr, br, bl];
};
const bboxOf = (q) => {
  const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
};
export function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

export class Tracker {
  /**
   * @param {object} o
   * @param {number} o.alpha EMA weight of the new measurement (0..1)
   * @param {number} o.maxMissed frames a track survives without a detection
   * @param {number} o.minHits detections before a track is shown
   * @param {number} o.iouMin minimum IoU for association
   */
  constructor({ alpha = 0.5, maxMissed = 6, minHits = 2, iouMin = 0.25 } = {}) {
    Object.assign(this, { alpha, maxMissed, minHits, iouMin });
    this.tracks = []; this.nextId = 1;
  }
  reset() { this.tracks = []; }
  /** User-selected box (no detection behind it): lives until the source changes; real detections may still refine it. */
  addManual(quad) {
    const q = orderQuad(quad);
    const t = { id: this.nextId++, quad: q, bbox: bboxOf(q), hits: 99, missed: 0, recordId: null, idState: 'none', lookupAt: 99, keep: true, manualBox: true };
    this.tracks.push(t); return t;
  }
  /** @param {{quad:number[][]}[]} dets detections in source pixel coordinates */
  update(dets) {
    const cands = dets.map((d) => { const quad = orderQuad(d.quad); return { quad, bbox: bboxOf(quad) }; });
    // greedy association by descending IoU
    const pairs = [];
    this.tracks.forEach((t, ti) => cands.forEach((c, ci) => { const v = iou(t.bbox, c.bbox); if (v >= this.iouMin) pairs.push([v, ti, ci]); }));
    pairs.sort((a, b) => b[0] - a[0]);
    const usedT = new Set(), usedC = new Set();
    for (const [, ti, ci] of pairs) {
      if (usedT.has(ti) || usedC.has(ci)) continue;
      usedT.add(ti); usedC.add(ci);
      const t = this.tracks[ti], c = cands[ci], a = this.alpha;
      t.quad = t.quad.map((p, i) => [p[0] + (c.quad[i][0] - p[0]) * a, p[1] + (c.quad[i][1] - p[1]) * a]);
      t.bbox = bboxOf(t.quad); t.hits++; t.missed = 0;
    }
    this.tracks.forEach((t, ti) => { if (!usedT.has(ti)) t.missed++; });
    cands.forEach((c, ci) => {
      if (usedC.has(ci)) return;
      this.tracks.push({ id: this.nextId++, quad: c.quad, bbox: c.bbox, hits: 1, missed: 0, recordId: null, idState: 'none', lookupAt: 5 });
    });
    this.tracks = this.tracks.filter((t) => t.keep || t.missed <= this.maxMissed);
    return this.visible();
  }
  /** Tracks confirmed by enough hits (hides one-frame noise). */
  visible() { return this.tracks.filter((t) => t.hits >= this.minHits); }
}
