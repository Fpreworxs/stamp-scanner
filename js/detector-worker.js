// Web Worker: OpenCV.js stamp-candidate detector.
// Pipeline: gray → blur → Canny → morphological close (merges perforations / thin gaps)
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

function detect(buf, w, h, P) {
  const trash = [];
  const T = (m) => (trash.push(m), m);
  try {
    const src = T(new cv.Mat(h, w, cv.CV_8UC4)); src.data.set(new Uint8ClampedArray(buf));
    const gray = T(new cv.Mat()); cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const blur = T(new cv.Mat()); cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    const edges = T(new cv.Mat()); cv.Canny(blur, edges, P.cannyLo, P.cannyHi);
    const k = T(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(P.closeK, P.closeK)));
    const closed = T(new cv.Mat()); cv.morphologyEx(edges, closed, cv.MORPH_CLOSE, k, new cv.Point(-1, -1), 2);
    const contours = T(new cv.MatVector()), hier = T(new cv.Mat());
    cv.findContours(closed, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

    const frameArea = w * h, cands = [];
    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      try {
        const area = cv.contourArea(cnt);
        if (area < P.minArea * frameArea * 0.5) continue;
        const rect = cv.minAreaRect(cnt);
        const rw = rect.size.width, rh = rect.size.height, rectArea = rw * rh;
        if (rectArea < P.minArea * frameArea || rectArea > P.maxArea * frameArea) continue;
        if (Math.min(rw, rh) / Math.max(rw, rh) < P.minAspect) continue;
        const fill = area / rectArea;
        if (fill < P.minFill) continue;
        const hull = new cv.Mat(); cv.convexHull(cnt, hull, false, true);
        const hullArea = cv.contourArea(hull);
        const approx = new cv.Mat(); cv.approxPolyDP(hull, approx, 0.04 * cv.arcLength(hull, true), true);
        const verts = approx.rows; hull.delete(); approx.delete();
        if (area / hullArea < P.minConvex || verts > 8) continue; // blobby / concave shapes are not stamps
        const pts = cv.RotatedRect.points(rect).map((p) => [p.x, p.y]);
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        const bb = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
        cands.push({ quad: pts, bb, area: rectArea, score: fill });
      } finally { cnt.delete(); }
    }
    // non-max suppression: drop boxes mostly contained in / overlapping a better one
    cands.sort((a, b) => b.score * Math.sqrt(b.area) - a.score * Math.sqrt(a.area));
    const keep = [];
    for (const c of cands) {
      const dup = keep.some((k) => { const i = interArea(k.bb, c.bb); return i / Math.min(k.bb.w * k.bb.h, c.bb.w * c.bb.h) > 0.6; });
      if (!dup) keep.push(c);
    }
    return keep.map(({ quad, score }) => ({ quad, score }));
  } finally { trash.forEach((m) => m.delete && m.delete()); }
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') { await initCv(); self.postMessage({ type: 'ready' }); }
    else if (m.type === 'detect') {
      if (!ready) throw new Error('OpenCV not ready');
      self.postMessage({ type: 'result', id: m.id, dets: detect(m.buf, m.w, m.h, m.params) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
  }
};
