// Maps between source pixels (video / still image) and screen CSS pixels,
// honouring CSS object-fit (cover for the live video, contain for stills).
export class View {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.fit = 'cover';
    this.srcW = 1; this.srcH = 1;
    this.w = 1; this.h = 1; this.dpr = 1;
  }
  setSource(w, h, fit) { this.srcW = w; this.srcH = h; this.fit = fit; this.recompute(); }
  /** Call on window resize: sizes the canvas backing store for the device pixel ratio. */
  resize() {
    this.dpr = window.devicePixelRatio || 1;
    this.w = this.canvas.clientWidth; this.h = this.canvas.clientHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.recompute();
  }
  recompute() {
    const sx = this.w / this.srcW, sy = this.h / this.srcH;
    this.scale = this.fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
    this.offX = (this.w - this.srcW * this.scale) / 2;
    this.offY = (this.h - this.srcH * this.scale) / 2;
  }
  toScreen(x, y) { return [x * this.scale + this.offX, y * this.scale + this.offY]; }
  toSource(x, y) { return [(x - this.offX) / this.scale, (y - this.offY) / this.scale]; }
}
