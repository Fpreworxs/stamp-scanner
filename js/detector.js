// Main-thread client for the OpenCV detection worker.
export const DETECT_WIDTH = 560;     // frames are downscaled to this width before detection
export const DETECT_PARAMS = {
  minArea: 0.003, maxArea: 0.90,     // fraction of the frame
  extraBelow: 3,                     // run the costlier extra passes only if the cheap ones found fewer boxes
  minAspect: 0.4,                    // short/long side of the min-area rect (0.4 .. 1 ⇒ ratio 0.4 .. 2.5)
  cannyLo: 12, cannyHi: 36, closeK: 5, // edge thresholds, perforation-merging kernel (px at detection scale)
  minFill: 0.72, minConvex: 0.85,    // blob area / rect area, blob area / hull area
};

// Tuning aid: ?dp=cannyLo:20,cannyHi:60 overrides parameters without editing code.
for (const kv of (new URLSearchParams(location.search).get('dp') || '').split(',')) {
  const [k, v] = kv.split(':'); if (k in DETECT_PARAMS && Number.isFinite(+v)) DETECT_PARAMS[k] = +v;
}

export class Detector {
  constructor() {
    this.worker = new Worker(new URL('./detector-worker.js', import.meta.url));
    this.pending = new Map(); this.seq = 0;
    this.worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') this._ready?.resolve();
      else if (m.type === 'error' && !m.id) this._ready?.reject(new Error(m.message));
      else if (m.type === 'result' || m.type === 'error') {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (p) (m.type === 'error' ? p.reject(new Error(m.message)) : p.resolve(m.dets));
      }
    };
    this.worker.onerror = (e) => this._ready?.reject(new Error(e.message || 'Worker failed to load'));
    this.ready = new Promise((resolve, reject) => { this._ready = { resolve, reject }; });
    this.worker.postMessage({ type: 'init' });
  }
  /** Manual fallback: dominant blob around (x, y) in img pixels → {quad, score} or null. */
  region(img, x, y, params = DETECT_PARAMS) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'region', id, w: img.width, h: img.height, x, y, buf: img.data.buffer, params }, [img.data.buffer]);
    });
  }
  /** @param {ImageData} img @returns {Promise<{quad:number[][],score:number}[]>} quads in img pixel coordinates */
  detect(img, params = DETECT_PARAMS) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'detect', id, w: img.width, h: img.height, buf: img.data.buffer, params }, [img.data.buffer]);
    });
  }
}
