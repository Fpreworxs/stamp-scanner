// Cropping of (possibly rotated) stamp quads out of the video / image at full resolution.
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Crop an upright rectangle of the stamp quad [[x,y]*4 as tl,tr,br,bl] from `source`
 * (video / img / canvas), de-rotating it. `pad` is a fraction of each side added around.
 * The longest output edge is capped at `maxEdge` px.
 */
export function cropQuad(source, quad, { pad = 0.04, maxEdge = 1600 } = {}) {
  const [tl, tr, , bl] = quad;
  const w = dist(tl, tr), h = dist(tl, bl);
  const cx = quad.reduce((s, p) => s + p[0], 0) / 4, cy = quad.reduce((s, p) => s + p[1], 0) / 4;
  const angle = Math.atan2(tr[1] - tl[1], tr[0] - tl[0]);
  const ow = w * (1 + 2 * pad), oh = h * (1 + 2 * pad);
  const k = Math.min(1, maxEdge / Math.max(ow, oh));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(ow * k)); cv.height = Math.max(1, Math.round(oh * k));
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(k, k);
  ctx.translate(ow / 2, oh / 2);
  ctx.rotate(-angle);
  ctx.translate(-cx, -cy);
  ctx.drawImage(source, 0, 0);
  return cv;
}

export const canvasToJpegDataUrl = (cv, q = 0.9) => cv.toDataURL('image/jpeg', q);

/** Downscale a canvas so its longest edge is <= maxEdge and return a JPEG data URL (inventory thumbnail). */
export function thumbnail(cv, maxEdge = 256, q = 0.8) {
  const k = Math.min(1, maxEdge / Math.max(cv.width, cv.height));
  const t = document.createElement('canvas');
  t.width = Math.round(cv.width * k); t.height = Math.round(cv.height * k);
  const c = t.getContext('2d'); c.imageSmoothingQuality = 'high';
  c.drawImage(cv, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', q);
}
