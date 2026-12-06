// Stamp Scanner — app wiring: camera/still source → worker detection → tracker → overlay,
// recognition memory (perceptual hashes), identification queue, UI.
import { $, sleep, toast, valueFor } from './util.js';
import { View, MAX_DIGITAL_ZOOM } from './view.js';
import { CameraControl, RESOLUTIONS } from './camera.js';
import { captureSharpCrop } from './capture.js';
import { Detector, DETECT_WIDTH } from './detector.js';
import { Tracker } from './tracker.js';
import { drawOverlay, styleFor } from './overlay.js';
import { cropQuad, canvasToJpegDataUrl, thumbnail } from './crop.js';
import { computeHashes } from './phash.js';
import { identify } from './llm.js';
import { memory } from './memory.js';
import { dbPut } from './db.js';
import { settings, saveSettings, initSettingsUI } from './settings.js';
import { initInventoryUI, renderInventory, openSheet, makeRecord } from './inventory.js';

const video = $('#video'), still = $('#still'), overlay = $('#overlay');
const view = new View(overlay);
const tracker = new Tracker();
let detector = null;
let src = null;              // { kind:'camera'|'still', el, w, h }
let stream = null;
let cam = null;              // CameraControl for the live track (null for stills)
let fps = 0, lastFpsT = 0;
let pumping = false, stillRuns = 0;
const STILL_PASSES = 15; // detection passes on a still image before idling
let tracks = [];             // visible tracks (source px coordinates)

// Test / debug hook (see tests/playwright)
const debug = (window.__stampDebug = { detections: [], fps: 0, ready: false, rawCount: 0, frames: 0, lastCrop: null,
  setZoom: (z, ax, ay) => setZoom(z, ax, ay), getZoom: () => ({ zoom: getZoom(), mode: cam?.zoomCaps ? 'optical' : 'digital', label: $('#zoomLabel').textContent }) });

/* ---------------- source handling ---------------- */
function setLoading(text) { $('#loading').hidden = !text; if (text) $('#loadingText').textContent = text; }

async function ensureDetector() {
  if (detector) return detector.ready;
  setLoading('Loading OpenCV (first start may take a few seconds)…');
  detector = new Detector();
  try { await detector.ready; } catch (e) { detector = null; throw e; } finally { setLoading(null); }
}

function setSource(s) {
  src = s; tracker.reset(); tracks = []; stillRuns = 0;
  view.setSource(s.w, s.h, s.kind === 'camera' ? 'cover' : 'contain');
  view.resetZoom(); // digital zoom never survives a new source / stream restart
  setupZoomUI();
  $('#intro').hidden = true; $('#hud').hidden = false;
  video.hidden = s.kind !== 'camera'; still.hidden = s.kind !== 'still';
  updateCameraButton();
  pump();
}

async function startCamera() {
  try {
    await ensureDetector();
    stopCamera();
    // Live view at 1080p/30 by default (4K is a setting); full-resolution stills come from ImageCapture.
    const [rw, rh] = RESOLUTIONS[settings.videoRes] || RESOLUTIONS['1080p'];
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: rw }, height: { ideal: rh }, frameRate: { ideal: 30 } },
    });
    cam = new CameraControl(stream.getVideoTracks()[0]);
    cam.startContinuousFocus(); // best effort: continuous autofocus for close-up macro work
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));
    setSource({ kind: 'camera', el: video, w: video.videoWidth, h: video.videoHeight });
  } catch (e) {
    toast('Camera error: ' + (e.message || e.name), 6000);
    console.error(e);
  }
}
function stopCamera() { cam?.stop(); cam = null; stream?.getTracks().forEach((t) => t.stop()); stream = null; video.srcObject = null; if (src?.kind === 'camera') src = null; }
function updateCameraButton() {
  const live = src?.kind === 'camera';
  $('#btnCamera').classList.toggle('live', live);
  $('#btnCamera span').textContent = live ? 'Stop' : 'Start';
}

async function loadStill(url) {
  try {
    await ensureDetector();
    stopCamera();
    await new Promise((resolve, reject) => { still.onload = resolve; still.onerror = () => reject(new Error('Image failed to load')); still.src = url; });
    setSource({ kind: 'still', el: still, w: still.naturalWidth, h: still.naturalHeight });
  } catch (e) { toast('Photo error: ' + e.message, 5000); console.error(e); }
}

/* ---------------- detection loop ---------------- */
const grab = document.createElement('canvas');
const grabCtx = grab.getContext('2d', { willReadFrequently: true });
let stillFrame = null;

function grabFrame() {
  const { el, w, h, kind } = src;
  if (kind === 'camera' && (video.readyState < 2 || !video.videoWidth)) return null;
  if (kind === 'camera' && (video.videoWidth !== w || video.videoHeight !== h)) { src.w = video.videoWidth; src.h = video.videoHeight; view.setSource(src.w, src.h, 'cover'); }
  const dw = DETECT_WIDTH, dh = Math.round((DETECT_WIDTH * src.h) / src.w);
  if (kind === 'still' && stillFrame && stillFrame.src === el.src) return new ImageData(new Uint8ClampedArray(stillFrame.data), dw, dh);
  grab.width = dw; grab.height = dh;
  grabCtx.drawImage(el, 0, 0, dw, dh);
  const img = grabCtx.getImageData(0, 0, dw, dh);
  if (kind === 'still') stillFrame = { src: el.src, data: new Uint8ClampedArray(img.data) };
  return img;
}

async function pump() {
  if (pumping) return; pumping = true;
  try {
    while (src) {
      const t0 = performance.now(), cur = src;
      // a still image needs only a few passes for the tracker to settle; then idle until something changes
      if (cur.kind === 'still' && stillRuns >= STILL_PASSES) { await sleep(300); continue; }
      const frame = grabFrame();
      if (!frame) { await sleep(30); continue; }
      const k = cur.w / frame.width;
      let dets;
      try { dets = await detector.detect(frame); } catch (e) { console.error(e); toast('Detection error: ' + e.message); await sleep(500); continue; }
      if (src !== cur) continue; // source changed meanwhile
      const scaled = dets.map((d) => ({ quad: d.quad.map((p) => [p[0] * k, p[1] * k]) }));
      tracks = tracker.update(scaled);
      debug.rawCount = dets.length; debug.rawDets = dets; debug.frames++; debug.ready = true;
      if (cur.kind === 'still') stillRuns++;
      afterTracking();
      const now = performance.now(), inst = 1000 / (now - lastFpsT || 1000); lastFpsT = now;
      fps = fps ? fps * 0.85 + inst * 0.15 : inst; debug.fps = fps;
      const spare = 50 - (performance.now() - t0); // cap at ~20 detections/s to save battery
      if (spare > 0) await sleep(spare);
    }
  } finally { pumping = false; }
}

/* ---------------- recognition memory + identification ---------------- */
const recordOf = (t) => (t.recordId ? memory.byId(t.recordId) : null);

/** Hash the current appearance of a track. Returns {canvasHashes}. */
function hashTrack(t) {
  const c = cropQuad(src.el, t.quad, { pad: 0, maxEdge: 128 });
  return computeHashes(c);
}

/** Per-frame housekeeping: instant labelling from memory, queue auto-identification. */
function afterTracking() {
  for (const t of tracks) {
    if (t.recordId && !memory.byId(t.recordId)) { t.recordId = null; t.idState = 'none'; } // deleted from inventory
    if (t.recordId || t.hits < t.lookupAt || t.idState === 'running') continue;
    t.lookupAt = t.hits + 20; // retry lookups every ~20 detections
    const hashes = hashTrack(t);
    const m = memory.match(hashes, settings.hashDist);
    if (m) { t.recordId = m.record.id; t.idState = 'done'; t.fromMemory = true; continue; }
    if (settings.autoId && t.idState === 'none') enqueue(t, false);
  }
}

// Identification queue: max 1 concurrent request; auto jobs are rate-limited, manual taps jump the queue.
const queue = []; let busy = false, lastStart = 0;
const AUTO_GAP_MS = 2500;
function enqueue(t, manual) {
  if (t.idState === 'queued' || t.idState === 'running') return;
  t.idState = 'queued'; t.manual = manual;
  manual ? queue.unshift(t) : queue.push(t);
  runQueue();
}
async function runQueue() {
  if (busy) return; busy = true;
  try {
    while (queue.length) {
      const t = queue.shift();
      if (!tracker.tracks.includes(t)) { t.idState = 'none'; continue; } // track vanished while queued
      if (!t.manual) { const wait = AUTO_GAP_MS - (performance.now() - lastStart); if (wait > 0) await sleep(wait); }
      lastStart = performance.now();
      await identifyTrack(t);
    }
  } finally { busy = false; }
}

async function identifyTrack(t) {
  const manual = t.manual;
  try {
    // re-check memory first: a duplicate of this stamp may have been identified while we were queued
    const hashes = hashTrack(t);
    const m = memory.match(hashes, settings.hashDist);
    if (m) { t.recordId = m.record.id; t.idState = 'done'; t.fromMemory = true; if (manual) openSheet(m.record.id); return; }
    t.idState = 'running';
    const cropOpts = { pad: 0.04, maxEdge: 1600 }; // full-resolution crop with small padding
    let crop = null;
    if (settings.sharpCapture && src.kind === 'camera') {
      try { crop = (await captureSharpCrop({ video, getQuad: () => t.quad, cam, cropOpts })).canvas; }
      catch (e) { console.warn('sharp capture failed, using current frame:', e.message || e); }
    }
    crop ||= cropQuad(src.el, t.quad, cropOpts);
    debug.lastCrop = { w: crop.width, h: crop.height, url: crop.toDataURL('image/jpeg', 0.7) };
    const res = await identify(settings, canvasToJpegDataUrl(crop, 0.9));
    if (!res.is_stamp) { t.idState = 'error'; t.notStamp = true; if (manual) toast('Not recognised as a stamp'); return; }
    const rec = makeRecord(res, thumbnail(crop), hashes[0], { provider: settings.provider, model: settings.provider === 'gemini' ? settings.gemini.model : settings.openai.model });
    await dbPut(rec); memory.set(rec);
    t.recordId = rec.id; t.idState = 'done';
    if (manual) openSheet(rec.id);
  } catch (e) {
    t.idState = 'error';
    toast('Identification failed: ' + e.message, 6000);
    console.error(e);
  }
}

/* ---------------- rendering ---------------- */
function render() {
  drawOverlay(view, tracks, settings, recordOf);
  // debug / HUD
  debug.detections = tracks.map((t) => {
    const pts = t.quad.map((p) => view.toScreen(p[0], p[1]));
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const rec = recordOf(t);
    return { id: t.id, bbox: t.bbox, hits: t.hits, state: styleFor(t, rec, settings).kind, idState: t.idState, fromMemory: !!t.fromMemory,
      screen: { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) } };
  });
  requestAnimationFrame(render);
}
setInterval(() => { if (src) $('#hud').textContent = `${fps.toFixed(0)} fps · ${tracks.length} box${tracks.length === 1 ? '' : 'es'} · ${src.w}×${src.h}${src.kind === 'still' ? ' photo' : ''} · ${zoomLabel()}`; }, 250);

/* ---------------- interaction ---------------- */
/* ---------------- zoom (optical via the track, else digital) ---------------- */
const getZoom = () => (cam?.zoomCaps ? cam.currentZoom() : view.zoom);
const zoomRange = () => cam?.zoomCaps || { min: 1, max: MAX_DIGITAL_ZOOM, step: 0.1 };
const zoomLabel = () => `${getZoom().toFixed(1)}x${cam?.zoomCaps ? '' : ' digital'}`;
function setZoom(z, ax, ay) {
  if (!src) return;
  const r = zoomRange(); z = Math.min(r.max, Math.max(r.min, z));
  if (cam?.zoomCaps) cam.setZoom(z); else view.zoomAt(z, ax, ay);
  updateZoomUI(z);
}
function updateZoomUI(z = getZoom()) {
  $('#zoomLabel').textContent = zoomLabel().replace(/^[\d.]+/, z.toFixed(1));
  $('#zoomSlider').value = z;
}
function setupZoomUI() {
  const r = zoomRange(), sl = $('#zoomSlider');
  sl.min = r.min; sl.max = r.max; sl.step = Math.max(r.step || 0.1, 0.01);
  $('#zoomBar').hidden = false;
  $('#btnTorch').hidden = !cam?.hasTorch; $('#btnTorch').setAttribute('aria-pressed', 'false');
  updateZoomUI();
}
view.onChange = () => {
  const { z, tx, ty } = view.cssTransform(), tf = z === 1 ? '' : `translate(${tx}px, ${ty}px) scale(${z})`;
  video.style.transform = still.style.transform = tf;
};
$('#zoom1').addEventListener('click', () => setZoom(zoomRange().min <= 1 ? 1 : zoomRange().min));
$('#zoom2').addEventListener('click', () => setZoom(2));
$('#zoomMax').addEventListener('click', () => setZoom(zoomRange().max));
$('#zoomSlider').addEventListener('input', (e) => setZoom(parseFloat(e.target.value)));
$('#btnTorch').addEventListener('click', async () => {
  if (!cam?.hasTorch) return;
  const on = !cam.torchOn;
  try { await cam.setTorch(on); $('#btnTorch').setAttribute('aria-pressed', on); } catch (e) { toast('Torch error: ' + e.message); }
});

/* ---------------- pointer gestures: pinch = zoom, drag = pan (digital), tap = identify / focus ---------------- */
const ptrs = new Map(); // pointerId → {x, y} in canvas coordinates
let pinch = null, panFrom = null, gestured = false, pressTimer = 0;
const LONG_PRESS_MS = 500;
const cancelPress = () => { clearTimeout(pressTimer); pressTimer = 0; };
const rectXY = (e) => { const r = overlay.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
const pinchState = () => { const [a, b] = [...ptrs.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; };
overlay.addEventListener('pointerdown', (e) => {
  overlay.setPointerCapture?.(e.pointerId);
  ptrs.set(e.pointerId, rectXY(e));
  if (ptrs.size === 1) {
    gestured = false; panFrom = { ...rectXY(e), moved: false };
    const { x: sx, y: sy } = rectXY(e);
    cancelPress();
    pressTimer = setTimeout(() => { // long-press on an empty area → manual box fallback (any mode)
      pressTimer = 0;
      if (!src || ptrs.size !== 1 || gestured) return;
      const [x, y] = view.toSource(sx, sy);
      if (trackAt(x, y)) return;
      gestured = true; // swallow the click that follows the release
      showFocusRing(sx, sy);
      manualBoxAt(x, y);
    }, LONG_PRESS_MS);
  }
  if (ptrs.size === 2) { cancelPress(); gestured = true; panFrom = null; pinch = { ...pinchState(), z0: getZoom() }; }
});
overlay.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId)) return;
  const p = rectXY(e); ptrs.set(e.pointerId, p);
  if (pressTimer && panFrom && Math.hypot(p.x - panFrom.x, p.y - panFrom.y) > 8) cancelPress();
  if (ptrs.size === 2 && pinch) {
    const s = pinchState();
    if (!cam?.zoomCaps) { view.panBy(s.mx - pinch.mx, s.my - pinch.my); pinch.mx = s.mx; pinch.my = s.my; } // two-finger drag pans too
    setZoom(pinch.z0 * (s.d / pinch.d), s.mx, s.my);
  } else if (ptrs.size === 1 && panFrom && !cam?.zoomCaps && view.zoom > 1) {
    if (!panFrom.moved && Math.hypot(p.x - panFrom.x, p.y - panFrom.y) < 8) return; // still a tap
    panFrom.moved = gestured = true;
    view.panBy(p.x - panFrom.x, p.y - panFrom.y); panFrom.x = p.x; panFrom.y = p.y;
  }
});
const endPointer = (e) => {
  cancelPress();
  ptrs.delete(e.pointerId);
  if (ptrs.size < 2) pinch = null;
  if (ptrs.size === 1) panFrom = { ...[...ptrs.values()][0], moved: true }; // continue as a pan without jumping
};
overlay.addEventListener('pointerup', endPointer);
overlay.addEventListener('pointercancel', endPointer);

function showFocusRing(x, y) {
  const ring = $('#focusRing');
  ring.hidden = false; ring.style.left = x + 'px'; ring.style.top = y + 'px';
  ring.classList.remove('go'); void ring.offsetWidth; ring.classList.add('go');
}

/** Smallest box containing the source point, with a little slack for fingers. */
function trackAt(x, y) {
  const slack = 12 / view.scale;
  return tracks.filter((t) => x >= t.bbox.x - slack && x <= t.bbox.x + t.bbox.w + slack && y >= t.bbox.y - slack && y <= t.bbox.y + t.bbox.h + slack)
    .sort((a, b) => a.bbox.w * a.bbox.h - b.bbox.w * b.bbox.h)[0];
}

/**
 * Manual box fallback (nothing detected / long-press on empty area): the segmentation blob around the point, else a
 * centred ~70 % rectangle. The box is added as a persistent manual track and identification starts right away.
 */
let manualBusy = false;
async function manualBoxAt(x, y) {
  if (!src || manualBusy || !detector) return;
  manualBusy = true;
  const cur = src;
  try {
    let quad = null;
    const frame = grabFrame();
    if (frame) {
      const k = cur.w / frame.width;
      try { quad = (await detector.region(frame, x / k, y / k))?.quad?.map((p) => [p[0] * k, p[1] * k]); } catch (e) { console.warn('region search failed', e); }
    }
    if (src !== cur) return;
    if (!quad) { // centred ~70 % rect around the tap, kept inside the frame
      const bw = cur.w * 0.7, bh = cur.h * 0.7;
      const x0 = Math.min(cur.w - bw, Math.max(0, x - bw / 2)), y0 = Math.min(cur.h - bh, Math.max(0, y - bh / 2));
      quad = [[x0, y0], [x0 + bw, y0], [x0 + bw, y0 + bh], [x0, y0 + bh]];
    }
    toast('No stamp outline found - using selected area');
    const t = tracker.addManual(quad);
    tracks = tracker.visible();
    debug.manualBoxes = (debug.manualBoxes || 0) + 1;
    enqueue(t, true);
  } finally { manualBusy = false; }
}

overlay.addEventListener('click', (e) => {
  if (!src || gestured) return;
  const { x: sx, y: sy } = rectXY(e);
  const [x, y] = view.toSource(sx, sy);
  const hit = trackAt(x, y);
  if (!hit) { // empty area: focus there (ring is shown even where focusing is unsupported)
    showFocusRing(sx, sy);
    if (src.kind === 'camera') cam?.focusAt(Math.min(1, Math.max(0, x / src.w)), Math.min(1, Math.max(0, y / src.h)));
    else if (!tracks.length) manualBoxAt(x, y); // photo mode and nothing detected: use the selected area
    return;
  }
  const rec = recordOf(hit);
  if (rec) return openSheet(rec.id);
  if (hit.idState === 'running' || hit.idState === 'queued') return toast('Identification in progress…');
  hit.notStamp = false; enqueue(hit, true);
});

function showPanel(id) { $('#' + id).hidden = false; if (id === 'inventory') renderInventory(); }
document.querySelectorAll('.panel [data-close]').forEach((b) => b.addEventListener('click', () => (b.closest('.panel').hidden = true)));
$('#btnInv').addEventListener('click', () => showPanel('inventory'));
$('#btnSet').addEventListener('click', () => showPanel('settings'));
$('#btnCamera').addEventListener('click', () => (src?.kind === 'camera' ? (stopCamera(), setSourceNone()) : startCamera()));
$('#introStart').addEventListener('click', startCamera);
$('#btnPhoto').addEventListener('click', () => $('#photoInput').click());
$('#photoInput').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (f) loadStill(URL.createObjectURL(f)); e.target.value = '';
});
function setAuto(on) { settings.autoId = on; saveSettings(); $('#btnAuto').setAttribute('aria-pressed', on); }
$('#setVideoRes').addEventListener('change', () => { if (src?.kind === 'camera') startCamera(); });
$('#btnAuto').addEventListener('click', () => { setAuto(!settings.autoId); toast(`Auto-identify ${settings.autoId ? 'ON — new stable stamps are identified once' : 'off'}`); });
function setSourceNone() { src = null; tracks = []; video.hidden = true; $('#zoomBar').hidden = true; $('#intro').hidden = false; $('#hud').hidden = true; updateCameraButton(); }
window.addEventListener('resize', () => view.resize());
window.addEventListener('orientationchange', () => setTimeout(() => view.resize(), 200));
document.addEventListener('visibilitychange', () => { if (document.hidden && src?.kind === 'camera') { stopCamera(); setSourceNone(); } });

/* ---------------- boot ---------------- */
(async function boot() {
  view.resize();
  initSettingsUI(() => {});
  initInventoryUI({ onChange: () => {} });
  setAuto(settings.autoId);
  await memory.load();
  requestAnimationFrame(render);
  if ('serviceWorker' in navigator && !location.search.includes('nosw')) navigator.serviceWorker.register('./sw.js').catch(console.warn);
  const test = new URLSearchParams(location.search).get('test');
  if (test) loadStill(test); // relative to the page — used by automated tests
})();
