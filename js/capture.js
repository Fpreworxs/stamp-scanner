// Sharp capture for identification: best of a short burst of video frames, optionally replaced by the
// crop from a full-resolution ImageCapture still when that is at least as sharp.
import { cropQuad } from './crop.js';
import { rgbaToGray, laplacianVariance, mapQuadToPhoto } from './sharp.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Focus measure of a canvas, evaluated on a fixed small size so crops of different resolution compare fairly. */
export function sharpness(canvas, edge = 160) {
  const k = edge / Math.max(canvas.width, canvas.height);
  const w = Math.max(3, Math.round(canvas.width * k)), h = Math.max(3, Math.round(canvas.height * k));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, w, h);
  return laplacianVariance(rgbaToGray(ctx.getImageData(0, 0, w, h).data), w, h);
}

const PHOTO_BIAS = 0.9; // the still has more pixels: keep it unless it is clearly blurrier than the video crop

/**
 * @param video   the live <video>
 * @param getQuad () => current quad of the stamp in video pixels (called once per burst frame)
 * @param cam     CameraControl or null
 * @returns {{canvas, source:'video'|'photo', scores:object}}
 */
export async function captureSharpCrop({ video, getQuad, cam, cropOpts, frames = 3, spanMs = 300 }) {
  const shots = [];
  for (let i = 0; i < frames; i++) {
    if (i) await sleep(spanMs / (frames - 1));
    const quad = getQuad();
    const canvas = cropQuad(video, quad, cropOpts);
    shots.push({ quad, canvas, score: sharpness(canvas) });
  }
  const best = shots.reduce((a, b) => (b.score > a.score ? b : a));
  const scores = { video: shots.map((s) => Math.round(s.score)), photo: null };
  let result = { canvas: best.canvas, source: 'video', scores };
  if (cam?.canTakePhoto) {
    try {
      const frameZoom = cam.currentZoom();
      const blob = await Promise.race([cam.takePhoto(), sleep(5000).then(() => { throw new Error('takePhoto timeout'); })]);
      const bmp = await createImageBitmap(blob);
      try {
        const m = mapQuadToPhoto(best.quad, { w: video.videoWidth, h: video.videoHeight }, { w: bmp.width, h: bmp.height },
          { zoomRatio: cam.currentZoom() / frameZoom });
        if (m) {
          const canvas = cropQuad(bmp, m.quad, cropOpts), s = sharpness(canvas);
          scores.photo = Math.round(s);
          if (s >= best.score * PHOTO_BIAS) result = { canvas, source: 'photo', scores };
        }
      } finally { bmp.close?.(); }
    } catch (e) { console.warn('takePhoto path failed, using video frame:', e.message || e); }
  }
  return result;
}
