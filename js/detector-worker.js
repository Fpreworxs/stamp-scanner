// Web Worker: OpenCV.js stamp-candidate detector.
// Pipeline: several candidate passes (edges+close, brightness segmentation with erosion, extras for close-ups)
//           → external contours → shape filters (min-area rect, fill, convexity, aspect, vertex count)
//           → non-max suppression → quads.
/* global cv */
importScripts('../vendor/opencv.js');

let ready = false;

async function initCv() {
  let c = self.cv;
  if (c && typeof c.then === 'function') { // opencv.js 4.x may expose a thenable factory result
    // NB: never resolve a promise *with* the module (it is itself thenable → infinite loop)
    await new Promise((res) => c.then((m) => { self.cv = m; res(); }));
  } else if (!c.Mat) {
    await new Promise((res) => { c.onRuntimeInitialized = res; });
  }
  ready = true;
}

/** Intersection area of two axis-aligned boxes. */
const interArea = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/**
 * Shape-filter every contour of `mask`; returns candidate quads in pixel coordinates of that mask × `scale`.
 * `grow` re-inflates rects of eroded masks (px). Contours touching the image border are partial stamps:
 * they are kept (with a score penalty and a stricter fill) unless they touch >= 3 sides (page / background blob).
 */
function contourCands(mask, P, scale, grow, pass) {
  const w = mask.cols, h = mask.rows, frameArea = w * h, out = [];
  const contours = new cv.MatVector(), hier = new cv.Mat();
  cv.findContours(mask, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
  for (let i = 0; i < contours.size(); i++) {
    const cnt = contours.get(i);
    try {
      const area = cv.contourArea(cnt);
      if (area < P.minArea * frameArea * 0.5) continue;
      const br = cv.boundingRect(cnt), m = 2;
      const sides = (br.x <= m) + (br.y <= m) + (br.x + br.width >= w - m) + (br.y + br.height >= h - m);
      if (sides >= 3) continue;
      const rect = cv.minAreaRect(cnt);
      const rw = rect.size.width + 2 * grow, rh = rect.size.height + 2 * grow, rectArea = rw * rh;
      if (rectArea < P.minArea * frameArea || rectArea > P.maxArea * frameArea) continue;
      if (Math.min(rw, rh) / Math.max(rw, rh) < P.minAspect) continue;
      const fill = area / (rect.size.width * rect.size.height);
      if (fill < P.minFill || (sides && fill < P.minFill + 0.08)) continue;
      const hull = new cv.Mat(); cv.convexHull(cnt, hull, false, true);
      const hullArea = cv.contourArea(hull);
      const approx = new cv.Mat(); cv.approxPolyDP(hull, approx, 0.04 * cv.arcLength(hull, true), true);
      const verts = approx.rows; hull.delete(); approx.delete();
      if (area / hullArea < P.minConvex || verts > 8) continue; // blobby / concave shapes are not stamps
      rect.size.width = rw; rect.size.height = rh;
      const pts = cv.RotatedRect.points(rect).map((p) => [p.x * scale, p.y * scale]);
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const bb = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
      out.push({ quad: pts, bb, area: rectArea * scale * scale, fill, border: sides > 0, pass });
    } finally { cnt.delete(); }
  }
  contours.delete(); hier.delete();
  return out;
}

/** Pass A: Canny edges + close (merges perforations). Cheap main pass. */
function edgePass(gray, P, T, scale, pass) {
  const blur = T(new cv.Mat()); cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  const edges = T(new cv.Mat()); cv.Canny(blur, edges, P.cannyLo, P.cannyHi);
  const k = T(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(P.closeK, P.closeK)));
  const closed = T(new cv.Mat()); cv.morphologyEx(edges, closed, cv.MORPH_CLOSE, k, new cv.Point(-1, -1), 2);
  return contourCands(closed, P, scale, 0, pass);
}

/**
 * Pass B: brightness segmentation against the page. Otsu split; the class that dominates the image border is the
 * page. Stamps = the other class. Perforation teeth are removed by a small open; touching stamps are split by
 * eroding the mask (rects are re-inflated by the erosion radius). Doesn't depend on edge strength or closing,
 * so it keeps near-touching stamps apart where pass A's close merges them.
 */
function segMask(gray, T) {
  const blur = T(new cv.Mat()); cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  const bin = T(new cv.Mat()); cv.threshold(blur, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  // border majority → polarity
  const w = bin.cols, h = bin.rows, d = bin.data; let on = 0, tot = 0;
  for (let x = 0; x < w; x += 2) { on += (d[x] > 0) + (d[(h - 1) * w + x] > 0); tot += 2; }
  for (let y = 0; y < h; y += 2) { on += (d[y * w] > 0) + (d[y * w + w - 1] > 0); tot += 2; }
  if (on > tot / 2) cv.bitwise_not(bin, bin);
  const k3 = T(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3)));
  const opened = T(new cv.Mat()); cv.morphologyEx(bin, opened, cv.MORPH_OPEN, k3);
  return opened;
}
const erodeBy = (m, r, T) => {
  if (!r) return m;
  const k = T(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)));
  const o = T(new cv.Mat()); cv.erode(m, o, k); return o;
};

function segPass(gray, P, T, erodeRs) {
  const opened = segMask(gray, T), out = [];
  for (const r of erodeRs) out.push(...contourCands(erodeBy(opened, r, T), P, 1, r, 'seg' + r));
  return out;
}

/** Combine candidates from all passes: drop unions of several good smaller boxes, then best-first NMS. */
function select(cands) {
  const quality = (c) => Math.pow(c.fill, 3) * Math.sqrt(c.area) * (c.border ? 0.7 : 1);
  const live = cands.filter((c) => {
    const kids = [];
    for (const s of cands) {
      if (s === c || s.area > 0.75 * c.area || s.fill < 0.8) continue;
      if (interArea(s.bb, c.bb) / (s.bb.w * s.bb.h) < 0.85) continue;
      if (kids.every((k) => interArea(k.bb, s.bb) / Math.min(k.bb.w * k.bb.h, s.bb.w * s.bb.h) < 0.3)) kids.push(s);
    }
    return !(kids.length >= 2 && kids.reduce((a, k) => a + k.area, 0) > 0.5 * c.area);
  });
  live.sort((a, b) => quality(b) - quality(a));
  const keep = [];
  for (const c of live) {
    const dup = keep.some((k) => interArea(k.bb, c.bb) / Math.min(k.bb.w * k.bb.h, c.bb.w * c.bb.h) > 0.6);
    if (!dup) keep.push(c);
  }
  return keep;
}

/**
 * Cost control: pass A (edges) + pass B (segmentation, r=0 and r=2 erosion) run on every frame.
 * The expensive extras (stronger erosion, half-resolution edge pass, second Canny threshold) only run when the cheap
 * passes found fewer than P.extraBelow boxes, i.e. the scene is probably a close-up that needs more effort.
 */
function detect(buf, w, h, P) {
  const trash = [];
  const T = (m) => (trash.push(m), m);
  try {
    const src = T(new cv.Mat(h, w, cv.CV_8UC4)); src.data.set(new Uint8ClampedArray(buf));
    const gray = T(new cv.Mat()); cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    let cands = [...edgePass(gray, P, T, 1, 'edge'), ...segPass(gray, P, T, [0, 2])];
    let keep = select(cands);
    if (keep.length < P.extraBelow) {
      const small = T(new cv.Mat()); cv.resize(gray, small, new cv.Size(Math.round(w / 2), Math.round(h / 2)), 0, 0, cv.INTER_AREA);
      cands = cands.concat(
        segPass(gray, P, T, [4, 7]),
        edgePass(small, { ...P, minArea: P.minArea, closeK: 3 }, T, 2, 'edge-half'));
      keep = select(cands);
    }
    return keep.map(({ quad, fill, pass }) => ({ quad, score: fill, pass }));
  } finally { trash.forEach((m) => m.delete && m.delete()); }
}

/**
 * Manual "dominant rectangle near tap": all passes (extras included) with looser shape limits; of the candidates
 * containing (x, y) the best-scoring one wins. null if nothing plausible surrounds the point.
 */
function regionAt(buf, w, h, x, y, P) {
  const trash = [];
  const T = (m) => (trash.push(m), m);
  try {
    const L = { ...P, minFill: 0.6, minConvex: 0.75, minArea: 0.01 };
    const src = T(new cv.Mat(h, w, cv.CV_8UC4)); src.data.set(new Uint8ClampedArray(buf));
    const gray = T(new cv.Mat()); cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const small = T(new cv.Mat()); cv.resize(gray, small, new cv.Size(Math.round(w / 2), Math.round(h / 2)), 0, 0, cv.INTER_AREA);
    const cands = [...edgePass(gray, L, T, 1, 'edge'), ...segPass(gray, L, T, [0, 2, 4, 7]), ...edgePass(small, { ...L, closeK: 3 }, T, 2, 'edge-half')];
    const inside = select(cands).filter((c) => x >= c.bb.x && x <= c.bb.x + c.bb.w && y >= c.bb.y && y <= c.bb.y + c.bb.h);
    return inside.length ? { quad: inside[0].quad, score: inside[0].fill } : null;
  } finally { trash.forEach((m) => m.delete && m.delete()); }
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') { await initCv(); self.postMessage({ type: 'ready' }); }
    else if (m.type === 'region') {
      if (!ready) throw new Error('OpenCV not ready');
      self.postMessage({ type: 'result', id: m.id, dets: regionAt(m.buf, m.w, m.h, m.x, m.y, m.params) });
    } else if (m.type === 'detect') {
      if (!ready) throw new Error('OpenCV not ready');
      self.postMessage({ type: 'result', id: m.id, dets: detect(m.buf, m.w, m.h, m.params) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
  }
};
