// Thin wrapper over a camera MediaStreamTrack: zoom, focus, torch, still capture.
// All applyConstraints calls are serialised; zoom is throttled. Every feature degrades to a no-op.
export const RESOLUTIONS = { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] };

export class CameraControl {
  constructor(track) {
    this.track = track;
    this.caps = track.getCapabilities?.() || {};
    this.imageCapture = typeof ImageCapture !== 'undefined' ? new ImageCapture(track) : null;
    this.q = Promise.resolve();
    this.zoom = track.getSettings?.().zoom || 1;
    this.torchOn = false;
    this.zoomTimer = null; this.lastZoomApply = 0;
  }
  get zoomCaps() { const z = this.caps.zoom; return z && z.max > z.min ? z : null; }
  get canFocusPoint() { return !!this.caps.focusMode?.includes('single-shot'); }
  get hasTorch() { return !!this.caps.torch; }
  get canTakePhoto() { return !!this.imageCapture?.takePhoto; }
  /** Zoom reported by the track (falls back to the last requested value). */
  currentZoom() { return this.track.getSettings?.().zoom || this.zoom; }

  _apply(advanced) {
    const run = () => this.track.applyConstraints({ advanced: [advanced] });
    this.q = this.q.then(run, run).catch((e) => console.warn('applyConstraints', advanced, e.message || e));
    return this.q;
  }
  startContinuousFocus() { return this.caps.focusMode?.includes('continuous') ? this._apply({ focusMode: 'continuous' }) : Promise.resolve(); }

  /** Throttled optical zoom (max ~12 constraint updates per second, last value always wins). */
  setZoom(z) {
    const c = this.zoomCaps; if (!c) return;
    this.zoom = Math.min(c.max, Math.max(c.min, z));
    if (this.zoomTimer) return;
    const wait = Math.max(0, 80 - (performance.now() - this.lastZoomApply));
    this.zoomTimer = setTimeout(() => {
      this.zoomTimer = null; this.lastZoomApply = performance.now();
      this._apply({ zoom: this.zoom });
    }, wait);
  }

  /** Single-shot focus at normalised (0..1) video-frame coordinates, then back to continuous. Returns false if unsupported. */
  async focusAt(nx, ny) {
    if (!this.canFocusPoint) return false;
    await this._apply({ focusMode: 'single-shot', pointsOfInterest: [{ x: nx, y: ny }] });
    clearTimeout(this.refocusTimer);
    this.refocusTimer = setTimeout(() => this.startContinuousFocus(), 1500);
    return true;
  }

  async setTorch(on) { this.torchOn = on; await this._apply({ torch: on }); }
  async takePhoto() { return this.imageCapture.takePhoto(); }
  stop() { clearTimeout(this.zoomTimer); clearTimeout(this.refocusTimer); }
}
