// Pure helpers (no DOM): sharpness scoring and video → still-photo coordinate mapping.

/** RGBA bytes → luma (Uint8ClampedArray of w*h). */
export function rgbaToGray(rgba) {
  const n = rgba.length >> 2, g = new Uint8ClampedArray(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return g;
}

/** Variance of the 4-neighbour Laplacian over the interior — higher = sharper (focus measure). */
export function laplacianVariance(gray, w, h) {
  if (w < 3 || h < 3) return 0;
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      const l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      sum += l; sum2 += l * l; n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

/**
 * Map a quad from video-frame pixels to full-resolution photo pixels.
 * Assumes the video field of view is the largest centred rectangle of the video's aspect inside the
 * photo (typical: 16:9 video is a crop of a 4:3 sensor with the same width). `zoomRatio` is
 * photoZoom / frameZoom (stills reflect the zoom active at capture time; > 1 ⇒ photo is more zoomed in),
 * applied about the frame centre.
 * Returns { quad, scale } or null if the mapping looks implausible (caller falls back to the video frame).
 */
export function mapQuadToPhoto(quad, video, photo, { zoomRatio = 1 } = {}) {
  const { w: vw, h: vh } = video, { w: pw, h: ph } = photo;
  if (!(vw > 0 && vh > 0 && pw > 0 && ph > 0) || !(zoomRatio > 0)) return null;
  if ((vw >= vh) !== (pw >= ph)) return null;                 // orientation differs: don't guess
  const ar = (vw / vh) / (pw / ph);
  if (ar < 0.5 || ar > 2) return null;                         // wildly different framing
  const scale = Math.min(pw / vw, ph / vh) * zoomRatio;
  if (scale < 0.25 || scale > 16) return null;
  const out = quad.map(([x, y]) => [pw / 2 + (x - vw / 2) * scale, ph / 2 + (y - vh / 2) * scale]);
  const tx = pw * 0.02, ty = ph * 0.02;
  if (out.some(([x, y]) => !(x >= -tx && x <= pw + tx && y >= -ty && y <= ph + ty))) return null; // outside the photo
  return { quad: out, scale };
}
