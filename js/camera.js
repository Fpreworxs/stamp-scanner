// Thin wrapper over a camera MediaStreamTrack: zoom, focus, torch, still capture.
// All applyConstraints calls are serialised; zoom is throttled. Every feature degrades to a no-op.
export const RESOLUTIONS = { '720p': [1280, 720], '1080p': [1920, 1080] }; // 'auto' / 'max' are resolved from the track capabilities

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
  async takePhoto(photoSettings) { return photoSettings ? this.imageCapture.takePhoto(photoSettings) : this.imageCapture.takePhoto(); }

  /** Largest stream size the track reports (null if unknown). */
  maxSize() { const w = this.caps.width?.max, h = this.caps.height?.max; return w > 0 && h > 0 ? { w, h } : null; }
  /** Switch the live stream to ~w×h (ideal constraints). Resolves true if the track accepted it. */
  async applySize({ w, h }) {
    try {
      await this.track.applyConstraints({ width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } });
      return true;
    } catch (e) { console.warn('applySize', w, h, e.message || e); return false; }
  }

  /**
   * Full-resolution still via ImageCapture.takePhoto (max imageWidth/Height; flash only if the torch is on).
   * Returns a Blob, or throws so the caller can fall back to a video frame.
   */
  async takeStill() {
    if (!this.canTakePhoto) throw new Error('ImageCapture unavailable');
    const s = { redEyeReduction: false };
    try {
      const pc = await this.imageCapture.getPhotoCapabilities?.();
      if (pc?.imageWidth?.max) s.imageWidth = pc.imageWidth.max;
      if (pc?.imageHeight?.max) s.imageHeight = pc.imageHeight.max;
      const modes = pc?.fillLightMode || [];
      if (this.torchOn && (!modes.length || modes.includes('flash'))) s.fillLightMode = 'flash';
      else if (modes.includes('off')) s.fillLightMode = 'off';
      if (pc?.redEyeReduction === 'never') delete s.redEyeReduction;
    } catch (e) { console.warn('getPhotoCapabilities failed', e.message || e); }
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('takePhoto timeout')), 8000));
    try { return await Promise.race([this.takePhoto(s), timeout]); }
    catch (e) { // some drivers reject unusual settings: retry with defaults
      console.warn('takePhoto with settings failed, retrying plain:', e.message || e);
      return await Promise.race([this.takePhoto(), timeout]);
    }
  }
  stop() { clearTimeout(this.zoomTimer); clearTimeout(this.refocusTimer); }
}

/** Frames per second actually delivered by a <video> over `ms` (requestVideoFrameCallback, else playback-quality counters). */
export function measureVideoFps(video, ms = 1500) {
  return new Promise((resolve) => {
    let n = 0, t0 = 0, done = false;
    const finish = (fps) => { if (!done) { done = true; resolve(fps); } };
    if (video.requestVideoFrameCallback) {
      const tick = (now) => {
        if (!t0) t0 = now; else n++;
        if (now - t0 >= ms) return finish((n * 1000) / (now - t0));
        video.requestVideoFrameCallback(tick);
      };
      video.requestVideoFrameCallback(tick);
      setTimeout(() => finish(n && t0 ? (n * 1000) / ms : 0), ms + 1500); // starved stream
    } else if (video.getVideoPlaybackQuality) {
      const a = video.getVideoPlaybackQuality().totalVideoFrames, t = performance.now();
      setTimeout(() => finish(((video.getVideoPlaybackQuality().totalVideoFrames - a) * 1000) / (performance.now() - t)), ms);
    } else finish(30); // cannot measure: assume fine
  });
}
