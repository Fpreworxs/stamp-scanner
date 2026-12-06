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

/** Downscale a canvas so its longest edge is <= maxEdge and return a JPEG data URL (inventory thumbnail: 800 px detail view, ~160 px list view). */
export function thumbnail(cv, maxEdge = 800, q = 0.85) {
  const k = Math.min(1, maxEdge / Math.max(cv.width, cv.height));
  const t = document.createElement('canvas');
  t.width = Math.round(cv.width * k); t.height = Math.round(cv.height * k);
  const c = t.getContext('2d'); c.imageSmoothingQuality = 'high';
  c.drawImage(cv, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', q);
}

/**
 * Crop used for recognition-memory hashing. Reduced in two steps (≤512 px, then ≤128 px) so a crop taken from a
 * 12 MP still and one from a 1080p video frame are normalised the same way (the hash itself samples 32×32).
 */
export function hashCrop(source, quad) {
  const c = cropQuad(source, quad, { pad: 0, maxEdge: 512 });
  const k = 128 / Math.max(c.width, c.height);
  if (k >= 1) return c;
  const t = document.createElement('canvas');
  t.width = Math.max(1, Math.round(c.width * k)); t.height = Math.max(1, Math.round(c.height * k));
  const x = t.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(c, 0, 0, t.width, t.height);
  return t;
}

/** Decode an image Blob/File with EXIF orientation applied. Returns { source: ImageBitmap|HTMLImageElement, w, h, bitmap }. */
export async function decodeImage(blob) {
  try {
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    return { source: bmp, bitmap: bmp, w: bmp.width, h: bmp.height };
  } catch (e) {
    console.warn('createImageBitmap failed, using <img> decoding:', e.message || e);
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('Image failed to load')); img.src = url; });
      return { source: img, bitmap: null, w: img.naturalWidth, h: img.naturalHeight }; // <img> honours EXIF orientation by default
    } finally { setTimeout(() => URL.revokeObjectURL(url), 10000); }
  }
}
