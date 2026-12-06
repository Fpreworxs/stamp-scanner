// Stamp Scanner — app wiring: camera/still source → worker detection → tracker → overlay,
// recognition memory (perceptual hashes), identification queue, UI.
import { $, sleep, toast, valueFor } from './util.js';
import { View } from './view.js';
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
let fps = 0, lastFpsT = 0;
let pumping = false, stillRuns = 0;
const STILL_PASSES = 15; // detection passes on a still image before idling
let tracks = [];             // visible tracks (source px coordinates)

// Test / debug hook (see tests/playwright)
const debug = (window.__stampDebug = { detections: [], fps: 0, ready: false, rawCount: 0, frames: 0 });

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
  $('#intro').hidden = true; $('#hud').hidden = false;
  video.hidden = s.kind !== 'camera'; still.hidden = s.kind !== 'still';
  updateCameraButton();
  pump();
}

async function startCamera() {
  try {
    await ensureDetector();
    stopCamera();
    // Ask for the highest quality the device offers (4K ideal, falls back automatically).
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 30 } },
    });
    // Best effort: continuous autofocus for close-up macro work
    try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch { /* unsupported */ }
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));
    setSource({ kind: 'camera', el: video, w: video.videoWidth, h: video.videoHeight });
  } catch (e) {
    toast('Camera error: ' + (e.message || e.name), 6000);
    console.error(e);
  }
}
function stopCamera() { stream?.getTracks().forEach((t) => t.stop()); stream = null; video.srcObject = null; if (src?.kind === 'camera') src = null; }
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
      debug.rawCount = dets.length; debug.frames++; debug.ready = true;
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
    const crop = cropQuad(src.el, t.quad, { pad: 0.04, maxEdge: 1600 }); // full-resolution crop with small padding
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
setInterval(() => { if (src) $('#hud').textContent = `${fps.toFixed(0)} fps · ${tracks.length} box${tracks.length === 1 ? '' : 'es'}${src.kind === 'still' ? ' · photo' : ''}`; }, 250);

/* ---------------- interaction ---------------- */
overlay.addEventListener('click', (e) => {
  if (!src) return;
  const r = overlay.getBoundingClientRect();
  const [x, y] = view.toSource(e.clientX - r.left, e.clientY - r.top);
  // smallest box containing the tap, with a little slack for fingers
  const slack = 12 / view.scale;
  const hit = tracks.filter((t) => x >= t.bbox.x - slack && x <= t.bbox.x + t.bbox.w + slack && y >= t.bbox.y - slack && y <= t.bbox.y + t.bbox.h + slack)
    .sort((a, b) => a.bbox.w * a.bbox.h - b.bbox.w * b.bbox.h)[0];
  if (!hit) return;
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
$('#btnAuto').addEventListener('click', () => { setAuto(!settings.autoId); toast(`Auto-identify ${settings.autoId ? 'ON — new stable stamps are identified once' : 'off'}`); });
function setSourceNone() { src = null; tracks = []; video.hidden = true; $('#intro').hidden = false; $('#hud').hidden = true; updateCameraButton(); }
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
