// Maps between source pixels (video / still image) and screen CSS pixels,
// honouring CSS object-fit (cover for the live video, contain for stills) plus an optional
// digital zoom (a pan-able crop of the source). The <video>/<img> element is given the matching
// CSS transform (see cssTransform) so what is drawn and what is mapped always agree.
export const MAX_DIGITAL_ZOOM = 8;   // live video
export const MAX_STILL_ZOOM = 16;    // captured / loaded stills (review mode)

export class View {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.fit = 'cover';
    this.srcW = 1; this.srcH = 1;
    this.w = 1; this.h = 1; this.dpr = 1;
    this.maxZoom = MAX_DIGITAL_ZOOM;
    this.zoom = 1; this.nx = 0.5; this.ny = 0.5; // digital zoom; centre of the visible region (normalised source coords)
    this.onChange = null;
    this.recompute();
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
    this.baseScale = this.fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
    this.baseOffX = (this.w - this.srcW * this.baseScale) / 2;
    this.baseOffY = (this.h - this.srcH * this.baseScale) / 2;
    this.zoom = Math.min(this.maxZoom, Math.max(1, this.zoom));
    this.scale = this.baseScale * this.zoom;
    const axis = (view, src, n) => { // offset keeping the visible region inside the source (centred if it all fits)
      const content = src * this.scale;
      const off = content <= view ? (view - content) / 2 : Math.min(0, Math.max(view - content, view / 2 - n * src * this.scale));
      return off;
    };
    this.offX = axis(this.w, this.srcW, this.nx);
    this.offY = axis(this.h, this.srcH, this.ny);
    this.nx = (this.w / 2 - this.offX) / this.scale / this.srcW;
    this.ny = (this.h / 2 - this.offY) / this.scale / this.srcH;
    this.onChange?.();
  }
  toScreen(x, y) { return [x * this.scale + this.offX, y * this.scale + this.offY]; }
  toSource(x, y) { return [(x - this.offX) / this.scale, (y - this.offY) / this.scale]; }

  /** Set digital zoom to `z`, keeping the source point currently under screen point (ax, ay) fixed there. */
  zoomAt(z, ax = this.w / 2, ay = this.h / 2) {
    const [sx, sy] = this.toSource(ax, ay);
    this.zoom = Math.min(this.maxZoom, Math.max(1, z));
    if (this.zoom <= 1.0001) { this.zoom = 1; this.nx = 0.5; this.ny = 0.5; return this.recompute(); }
    const scale = this.baseScale * this.zoom;
    this.nx = (this.w / 2 - (ax - sx * scale)) / scale / this.srcW;
    this.ny = (this.h / 2 - (ay - sy * scale)) / scale / this.srcH;
    this.recompute();
  }
  /** Drag the content by (dx, dy) screen pixels. */
  panBy(dx, dy) {
    this.nx -= dx / this.scale / this.srcW; this.ny -= dy / this.scale / this.srcH;
    this.recompute();
  }
  resetZoom() { this.zoomAt(1); }
  /** CSS transform (origin 0 0) for the full-stage <video>/<img> element so it matches this view. */
  cssTransform() {
    const z = this.zoom;
    return { z, tx: this.offX - z * this.baseOffX, ty: this.offY - z * this.baseOffY };
  }
}
