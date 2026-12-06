// Stamp Scanner — app wiring: camera/still source → worker detection → tracker → overlay,
// recognition memory (perceptual hashes), identification queue, UI.
import { $, sleep, toast, valueFor } from './util.js';
import { View, MAX_DIGITAL_ZOOM, MAX_STILL_ZOOM } from './view.js';
import { CameraControl, RESOLUTIONS, measureVideoFps } from './camera.js';
import { candidateSizes, autoSelect } from './resolution.js';
import { captureSharpCrop } from './capture.js';
import { mapQuadToPhoto } from './sharp.js';
import { Detector, DETECT_WIDTH } from './detector.js';
import { Tracker, iou } from './tracker.js';
import { drawOverlay, styleFor } from './overlay.js';
import { cropQuad, canvasToJpegDataUrl, thumbnail, hashCrop, decodeImage } from './crop.js';
import { computeHashes } from './phash.js';
import { identify, identifyBatch } from './llm.js';
import { batchEdgeFor, SINGLE_EDGE, COOLDOWN_MS, StabilityMonitor, identifyEntries } from './batch.js';
import { limiter } from './limiter.js';
import { memory } from './memory.js';
import { dbPut } from './db.js';
import { settings, saveSettings, initSettingsUI } from './settings.js';
import { initInventoryUI, renderInventory, openSheet, makeRecord } from './inventory.js';

const video = $('#video'), still = $('#still'), overlay = $('#overlay');
const view = new View(overlay);
const tracker = new Tracker();
let detector = null;
let src = null;              // { kind:'camera'|'still', el, w, h, full?, key? }  (full = full-resolution drawable of a still)
const pix = () => src.full || src.el; // pixel source for crops / hashes (full-res bitmap for stills)
let stream = null;
let cam = null;              // CameraControl for the live track (null for stills)
let fps = 0, lastFpsT = 0;
let pumping = false, stillRuns = 0;
const STILL_PASSES = 15; // detection passes on a still image before idling
let tracks = [];             // visible tracks (source px coordinates)

// Test / debug hook (see tests/playwright)
const debug = (window.__stampDebug = { detections: [], fps: 0, ready: false, rawCount: 0, frames: 0, lastCrop: null,
  setZoom: (z, ax, ay) => setZoom(z, ax, ay), getZoom: () => ({ zoom: getZoom(), mode: optical() ? 'optical' : 'digital', label: $('#zoomLabel').textContent }),
  setGap: (ms) => { AUTO_GAP_MS = ms; },
  setBatchTiming: ({ stableMs, cooldownMs }) => { if (stableMs != null) { stability.holdMs = stableMs; } if (cooldownMs != null) COOLDOWN = cooldownMs; },
  addManualBox: (quad) => { const t = tracker.addManual(quad); tracks = tracker.visible(); return t.id; }, attempted: () => [...attempted], source: () => (src ? { kind: src.kind, w: src.w, h: src.h } : null), enqueueAll: () => identifyAll(),
  setLimiter: ({ windowMs }) => { if (windowMs != null) limiter.windowMs = windowMs; }, limiterState: () => ({ pending: limiter.pending, waitMs: limiter.waitMs(), sent: limiter.sent.length }) });

/* ---------------- source handling ---------------- */
function setLoading(text) { $('#loading').hidden = !text; if (text) $('#loadingText').textContent = text; }

async function ensureDetector() {
  if (detector) return detector.ready;
  setLoading('Loading OpenCV (first start may take a few seconds)…');
  detector = new Detector();
  try { await detector.ready; } catch (e) { detector = null; throw e; } finally { setLoading(null); }
}

let prevLive = null;
function setSource(s) {
  src = s; tracker.reset(); tracks = []; stillRuns = 0; attempted.clear(); if (s.kind !== 'camera' || !prevLive || prevLive.w !== s.w || prevLive.h !== s.h) failedBoxes = []; // boxes that failed in a live batch stay excluded after a review round trip
  if (s.kind === 'camera') prevLive = { w: s.w, h: s.h };
  stability.reset();
  view.maxZoom = s.kind === 'still' ? MAX_STILL_ZOOM : MAX_DIGITAL_ZOOM;
  view.setSource(s.w, s.h, s.kind === 'camera' ? 'cover' : 'contain');
  view.resetZoom(); // digital zoom never survives a new source / stream restart
  setupZoomUI();
  $('#intro').hidden = true; $('#hud').hidden = false;
  video.hidden = s.kind !== 'camera'; still.hidden = s.kind !== 'still';
  updateChrome();
  updateCameraButton();
  pump();
}

const trackLive = () => stream?.getVideoTracks()[0]?.readyState === 'live';
function updateChrome() {
  $('#shutterWrap').hidden = src?.kind !== 'camera';
  $('#reviewBar').hidden = src?.kind !== 'still';
}

async function startCamera() {
  if (src?.kind === 'still' && trackLive()) return backToLive(); // stream kept alive during review: instant
  try {
    await ensureDetector();
    stopCamera(); releaseStill();
    // Start at 1080p/30 (or 720p); Auto / Max then raise it (see tuneResolution). Full-res stills come from ImageCapture.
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
    tuneResolution(stream, settings.videoRes).catch((e) => console.warn('resolution tuning failed:', e.message || e));
  } catch (e) {
    toast('Camera error: ' + (e.message || e.name), 6000);
    console.error(e);
  }
}

/**
 * Raise the live resolution after start-up: 'max' = track maximum; 'auto' = the largest step (1080p → 1440p → 2160p → max)
 * that still delivers >= 15 fps (measured ~1.5 s per step). Any failure silently keeps the current stream.
 */
async function tuneResolution(myStream, mode) {
  const c = cam;
  if (!c || (mode !== 'auto' && mode !== 'max')) return;
  const max = c.maxSize();
  if (!max || !video.videoWidth) return;
  const alive = () => stream === myStream && cam === c && src?.kind === 'camera';
  const settle = async () => { // let the new size reach the <video> and the first frames pass before measuring
    const w0 = video.videoWidth, h0 = video.videoHeight;
    await Promise.race([new Promise((r) => video.addEventListener('resize', r, { once: true })), sleep(800)]);
    if (video.videoWidth === w0 && video.videoHeight === h0) await sleep(100);
    await sleep(400);
  };
  const apply = async (size) => { if (!alive()) return false; const ok = await c.applySize(size); if (ok) await settle(); return ok && alive(); };
  let label = '';
  if (mode === 'max') {
    if (!(await apply(max))) return;
  } else {
    const cur = { w: video.videoWidth, h: video.videoHeight };
    const cands = candidateSizes(max.w, max.h, cur.w / cur.h).filter((x) => x.w * x.h >= cur.w * cur.h);
    if (!cands.length) return;
    const { chosen, results } = await autoSelect(cands, { apply, measure: () => (alive() ? measureVideoFps(video, 1500) : Promise.resolve(0)) });
    debug.resolutionSteps = results;
    if (!alive()) return;
    if (!chosen) { await c.applySize({ w: 1280, h: 720 }); await settle(); label = ' (1080p was below 15 fps)'; }
  }
  if (!alive()) return;
  if (video.videoWidth !== src.w || video.videoHeight !== src.h) { src.w = video.videoWidth; src.h = video.videoHeight; view.setSource(src.w, src.h, 'cover'); tracker.reset(); tracks = []; }
  toast(`Video ${video.videoWidth}×${video.videoHeight}${label}`);
}
function stopCamera() { cam?.stop(); cam = null; stream?.getTracks().forEach((t) => t.stop()); stream = null; video.srcObject = null; if (src?.kind === 'camera') src = null; }
const optical = () => src?.kind === 'camera' && !!cam?.zoomCaps;
function updateCameraButton() {
  const live = src?.kind === 'camera';
  $('#btnCamera').classList.toggle('live', live);
  $('#btnCamera span').textContent = live ? 'Stop' : 'Start';
}

/* ---------------- stills: captured (review mode), native camera, gallery, ?test= ---------------- */
let stillUrl = null, stillKey = 0;
function releaseStill() {
  if (src?.kind === 'still') { src = null; tracks = []; }
  if (stillUrl) { URL.revokeObjectURL(stillUrl); stillUrl = null; }
  if (stillBitmap) { stillBitmap.close?.(); stillBitmap = null; }
  stillFrame = null;
}
let stillBitmap = null;

/** Show a still (full-resolution `decoded` from decodeImage + the file `blob` for display) and run detection on it. */
async function showStill(blob, decoded, label = 'still') {
  try {
    await ensureDetector();
    decoded ||= await decodeImage(blob);
    const url = URL.createObjectURL(blob);
    await new Promise((resolve, reject) => { still.onload = resolve; still.onerror = () => reject(new Error('Image failed to load')); still.src = url; });
    if (src?.kind === 'still') releaseStill(); else { if (stillUrl) URL.revokeObjectURL(stillUrl); stillBitmap?.close?.(); stillBitmap = null; }
    stillUrl = url;
    let full = decoded.source, w = decoded.w, h = decoded.h;
    if (decoded.bitmap && (w !== still.naturalWidth || h !== still.naturalHeight)) { decoded.bitmap.close?.(); full = still; w = still.naturalWidth; h = still.naturalHeight; } // orientation handled differently: trust what is displayed
    else if (decoded.bitmap) stillBitmap = decoded.bitmap;
    if (!w || !h) throw new Error('Empty image');
    if (video.srcObject) video.pause(); // stream stays alive (instant "Back to live")
    setSource({ kind: 'still', el: still, full, w, h, key: ++stillKey, label });
    if (!history.state?.review) history.pushState({ review: 1 }, '');
  } catch (e) { toast('Photo error: ' + e.message, 5000); console.error(e); }
}
async function openFile(file) { if (file) showStill(file, null, 'photo'); }
const loadStill = async (url) => { const r = await fetch(url); if (!r.ok) return toast('Photo error: ' + r.status); return showStill(await r.blob(), null, 'photo'); }; // ?test=

/** Full-resolution still: ImageCapture.takePhoto (max size, flash if the torch is on); falls back to the current video frame. */
let capturing = false;
async function capture() {
  if (capturing || src?.kind !== 'camera') return;
  capturing = true; $('#shutter').classList.add('busy');
  try {
    let blob = null, decoded = null, how = 'photo';
    if (cam?.canTakePhoto) {
      try { blob = await cam.takeStill(); decoded = await decodeImage(blob); }
      catch (e) { console.warn('takePhoto failed, using video frame:', e.message || e); blob = decoded = null; }
    }
    if (!decoded) { // video frame at full stream resolution
      const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0);
      blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
      decoded = await decodeImage(blob); how = 'video frame';
      toast('Full-resolution capture unavailable - using video frame');
    }
    debug.lastCapture = { how, w: decoded.w, h: decoded.h };
    await showStill(blob, decoded, how);
  } catch (e) { toast('Capture failed: ' + (e.message || e), 5000); console.error(e); }
  finally { capturing = false; $('#shutter').classList.remove('busy'); }
}
function backToLive() {
  if (src?.kind !== 'still') return;
  if (trackLive()) {
    releaseStill();
    video.play().catch(() => {});
    setSource({ kind: 'camera', el: video, w: video.videoWidth, h: video.videoHeight });
  } else startCamera();
}
const leaveReview = () => (history.state?.review ? history.back() : backToLive());
const openNative = () => $('#nativeInput').click();

/* ---------------- detection loop ---------------- */
const grab = document.createElement('canvas');
const grabCtx = grab.getContext('2d', { willReadFrequently: true });
let stillFrame = null;

function grabFrame() {
  const { el, w, h, kind } = src;
  if (kind === 'camera' && (video.readyState < 2 || !video.videoWidth)) return null;
  if (kind === 'camera' && (video.videoWidth !== w || video.videoHeight !== h)) { src.w = video.videoWidth; src.h = video.videoHeight; view.setSource(src.w, src.h, 'cover'); tracker.reset(); tracks = []; }
  const dw = DETECT_WIDTH, dh = Math.round((DETECT_WIDTH * src.h) / src.w);
  if (kind === 'still' && stillFrame && stillFrame.key === src.key) return new ImageData(new Uint8ClampedArray(stillFrame.data), dw, dh);
  grab.width = dw; grab.height = dh;
  grabCtx.drawImage(pix(), 0, 0, dw, dh); // detection always runs on a downscaled frame
  const img = grabCtx.getImageData(0, 0, dw, dh);
  if (kind === 'still') stillFrame = { key: src.key, data: new Uint8ClampedArray(img.data) };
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
  return computeHashes(hashCrop(pix(), t.quad)); // same normalisation for live frames and full-res stills
}

/** Per-frame housekeeping: instant labelling from memory, then the Auto-ID batch scheduler. */
function afterTracking() {
  for (const t of tracks) {
    if (t.recordId && !memory.byId(t.recordId)) { t.recordId = null; t.idState = 'none'; } // deleted from inventory
    if (t.recordId || t.hits < t.lookupAt || t.idState === 'running') continue;
    t.lookupAt = t.hits + 20; // retry lookups every ~20 detections
    t.looked = true;          // memory has been consulted at least once: eligible for Auto-ID batches
    const m = memory.match(hashTrack(t), settings.hashDist);
    if (m) { t.recordId = m.record.id; t.idState = 'done'; t.fromMemory = true; }
  }
  autoBatchTick();
}

// Single-stamp identification queue (tap / long-press): max 1 concurrent single request; manual taps jump the queue.
// Batches (Auto-ID, Identify all) run on their own serial chain below, so at most one batch plus one single request are in flight.
const queue = []; let busy = false, lastStart = 0;
let AUTO_GAP_MS = 2500;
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
    if (!src) { t.idState = 'none'; return; }
    // re-check memory first: a duplicate of this stamp may have been identified while we were queued
    const hashes = hashTrack(t);
    const m = memory.match(hashes, settings.hashDist);
    if (m) { t.recordId = m.record.id; t.idState = 'done'; t.fromMemory = true; if (manual) openSheet(m.record.id); return; }
    t.idState = 'running';
    const cropOpts = { pad: 0.04, maxEdge: 1600 }; // LLM crop: long edge capped at 1600 px, taken from the full-res still when there is one
    let crop = null;
    if (settings.sharpCapture && src.kind === 'camera') {
      try { crop = (await captureSharpCrop({ video, getQuad: () => t.quad, cam, cropOpts })).canvas; }
      catch (e) { console.warn('sharp capture failed, using current frame:', e.message || e); }
    }
    crop ||= cropQuad(pix(), t.quad, cropOpts);
    debug.lastCrop = { w: crop.width, h: crop.height, from: src.kind, srcW: src.w, srcH: src.h, url: crop.toDataURL('image/jpeg', 0.7) };
    const res = await identify(settings, canvasToJpegDataUrl(crop, 0.9));
    if (!res.is_stamp) { t.idState = 'error'; t.notStamp = true; if (manual) toast('Not recognised as a stamp'); return; }
    const rec = makeRecord(res, thumbnail(crop, 800, 0.85), hashes[0], { thumbSm: thumbnail(crop, 160, 0.75), provider: settings.provider, model: settings.provider === 'gemini' ? settings.gemini.model : settings.openai.model });
    await dbPut(rec); memory.set(rec);
    t.recordId = rec.id; t.idState = 'done';
    if (manual) openSheet(rec.id);
  } catch (e) {
    t.idState = 'error';
    toast('Identification failed: ' + e.message, 6000);
    console.error(e);
  }
}

/* ---------------- batched identification (Auto-ID + "Identify all") ---------------- */
// Balanced chunks of <= 20 crops (704/768 px), strictly one batch in flight; missing items are retried together as one smaller batch,
// then (<= 3) individually at 1600 px. All requests are paced by the shared limiter; HTTP 429 pauses + resumes there (see limiter.js). Live Auto-ID waits for a steady scene, never refires for the same tracks and keeps a cooldown.
const isPending = (t) => t.idState === 'queued' || t.idState === 'running';
const stability = new StabilityMonitor();
const attempted = new Set();   // track ids already sent by Auto-ID (a failed track is only retried by a manual tap)
let failedBoxes = [];          // boxes of failed Auto-ID attempts (a re-created track on the same spot is not retried either), expire after 60 s
let COOLDOWN = COOLDOWN_MS, nextBatchAt = 0, autoBlockedUntil = 0, batchChain = Promise.resolve(), batchJobs = 0;
const plural = (n) => `${n} stamp${n === 1 ? '' : 's'}`;

function autoBatchTick() {
  const now = performance.now();
  if (!settings.autoId || src?.kind !== 'camera') { stability.reset(); return; } // never in review mode: 'Identify all' is the only path there
  if (!stability.update(tracks, now) || batchJobs || limiter.pending || now < nextBatchAt || now < autoBlockedUntil) return; // a queued / in-flight batch (or waiting request) blocks Auto-ID
  failedBoxes = failedBoxes.filter((f) => f.until > now);
  const cand = tracks.filter((t) => t.looked && !t.recordId && !isPending(t) && !attempted.has(t.id)
    && !failedBoxes.some((f) => iou(f.bbox, t.bbox) >= 0.6));
  if (!cand.length) return;
  cand.forEach((t) => attempted.add(t.id));
  identifyBatchTracks(cand);
}

/** Mark the tracks pending (dashed yellow) and run them as a batch job after any batch already in flight. */
function identifyBatchTracks(list) {
  list = list.filter((t) => tracker.tracks.includes(t) && !recordOf(t) && !isPending(t));
  if (!list.length) return Promise.resolve(0);
  const cur = src;
  for (const t of list) { t.idState = 'queued'; t.notStamp = false; t.manual = false; }
  toast(`Identifying ${plural(list.length)}…`, 0);
  batchJobs++; updateIdAllButton();
  const job = batchChain.then(() => runBatchJob(list, cur)).catch((e) => {
    console.error(e); list.forEach((t) => { if (isPending(t)) t.idState = 'error'; });
    toast('Identification failed: ' + (e.message || e), 6000);
  }).finally(() => { batchJobs--; nextBatchAt = performance.now() + COOLDOWN; updateIdAllButton(); });
  batchChain = job;
  return job;
}

/**
 * Crops for a batch. Review: from the full-resolution still. Live: from ONE ImageCapture still (all quads are mapped from video to
 * photo coordinates, falling back per crop to a snapshot of the video frame when the mapping looks implausible), or entirely from the
 * video snapshot when takePhoto is unavailable / fails. Quads are the tracks' current ones at capture time; tracks that vanished
 * while the still was being taken are skipped.
 */
async function gatherEntries(list, cur) {
  const quads = new Map(list.map((t) => [t, t.quad.map((p) => [...p])]));
  let frame = null, bmp = null, zoomRatio = 1;
  const vw = cur.w, vh = cur.h;
  if (cur.kind === 'camera') {
    if (video.videoWidth !== vw || video.videoHeight !== vh) return { entries: [], bmp: null };
    frame = document.createElement('canvas'); frame.width = vw; frame.height = vh;
    frame.getContext('2d').drawImage(video, 0, 0); // snapshot at the moment the quads were taken (fallback source)
    if (cam?.canTakePhoto) {
      try {
        const z0 = cam.currentZoom();
        bmp = await createImageBitmap(await cam.takeStill());
        zoomRatio = cam.currentZoom() / z0;
      } catch (e) { console.warn('takePhoto failed, batch crops come from the video frame:', e.message || e); bmp = null; }
    }
  }
  const entries = [], edge = batchEdgeFor(list.length);
  for (const t of list) {
    if (src !== cur || !tracker.tracks.includes(t) || t.recordId) continue; // disappeared meanwhile
    let source = cur.kind === 'camera' ? frame : pix(), quad = quads.get(t), from = cur.kind === 'camera' ? 'video' : 'still';
    if (bmp) {
      const m = mapQuadToPhoto(quad, { w: vw, h: vh }, { w: bmp.width, h: bmp.height }, { zoomRatio });
      if (m) { source = bmp; quad = m.quad; from = 'photo'; }
    }
    const hashes = computeHashes(hashCrop(source, quad)); // same normalisation as the live lookups
    const m = memory.match(hashes, settings.hashDist);
    if (m) { t.recordId = m.record.id; t.idState = 'done'; t.fromMemory = true; entries.push({ t, memory: true }); continue; }
    const canvas = cropQuad(source, quad, { pad: 0.04, maxEdge: edge });
    let single = null;
    entries.push({ t, hashes, canvas, from, batchUrl: canvasToJpegDataUrl(canvas, 0.85),
      single: () => (single ||= cropQuad(source, quad, { pad: 0.04, maxEdge: SINGLE_EDGE })),
      singleUrl() { return canvasToJpegDataUrl(this.single(), 0.9); } });
  }
  return { entries, bmp };
}

async function runBatchJob(list, cur) {
  const total = list.length;
  const drop = () => list.forEach((t) => { if (isPending(t)) t.idState = 'none'; });
  if (src !== cur) return drop(); // source changed while waiting for the previous batch
  list = list.filter((t) => tracker.tracks.includes(t) && !t.recordId);
  let progress = `Identifying ${plural(total)}…`;
  toast(progress, 0);
  const { entries: all, bmp } = await gatherEntries(list, cur);
  try {
    const memHits = all.filter((e) => e.memory).length, entries = all.filter((e) => !e.memory);
    drop(); // tracks that vanished / were not gathered return to unidentified
    entries.forEach((e) => { e.t.idState = 'running'; });
    debug.lastBatch = { requested: total, sent: entries.length, fromMemory: memHits, sources: entries.map((e) => e.from), crops: entries.map((e) => [e.canvas.width, e.canvas.height]) };
    let ok = memHits, failed = 0, skipped = 0, firstError = '', done = 0, daily = null;
    if (entries.length) {
      const meta = { provider: settings.provider, model: settings.provider === 'gemini' ? settings.gemini.model : settings.openai.model };
      const sizes = [];
      debug.lastBatch.bytes = entries.map((e) => e.batchUrl.length); // base64 payload of each crop
      await identifyEntries(entries, {
        settings, identifyBatch, identify,
        onChunk: async (start, outs) => {
          sizes.push(outs.length); debug.lastBatch.chunks = sizes.slice();
          for (let i = 0; i < outs.length; i++) {
            const e = entries[start + i], out = outs[i], t = e.t;
            try {
              if (out.error?.dailyQuota) { daily = out.error; t.idState = 'none'; continue; } // reset to unidentified, one clear message below
              if (out.error || !out.result) throw out.error || new Error('no answer');
              if (!out.result.is_stamp) { t.idState = 'error'; t.notStamp = true; failed++; continue; }
              const cv = out.individual ? e.single() : e.canvas;
              const rec = makeRecord(out.result, thumbnail(cv, 800, 0.85), e.hashes[0], { thumbSm: thumbnail(cv, 160, 0.75), ...meta });
              await dbPut(rec); memory.set(rec);
              t.recordId = rec.id; t.idState = 'done'; ok++;
            } catch (err) {
              t.idState = 'error'; failed++; if (err.skipped) skipped++; else firstError ||= err.message || String(err);
              if (cur.kind === 'camera') failedBoxes.push({ bbox: { ...t.bbox }, until: performance.now() + 60000 });
              console.warn('identification failed:', err);
            }
          }
          done += outs.length;
          if (done < entries.length) { progress = `Identifying ${plural(total)}… (${done + memHits} of ${total})`; toast(progress, 0); }
        },
      });
    }
    if (daily) { autoBlockedUntil = performance.now() + 10 * 60000; toast(daily.message, 9000); }
    else if (skipped && skipped === failed) toast(`${skipped} stamps could not be identified - tap them individually`, 7000);
    else toast(`Identified ${ok} of ${total}${failed ? ` (${failed} failed${firstError ? ': ' + firstError.slice(0, 120) : ''} - tap a box to retry)` : ''}`, failed ? 7000 : 4000);
  } finally { bmp?.close?.(); drop(); }
}

/** Review mode "Identify all": every box that is not yet identified, as balanced batches of up to 20. */
function identifyAll() {
  if (batchJobs && src?.kind === 'still') return 0; // already running: no duplicate runs
  const list = tracks.filter((t) => !recordOf(t) && !isPending(t));
  if (list.length) identifyBatchTracks(list);
  else toast(tracks.length ? 'All boxes are already identified' : 'No boxes to identify - long-press a stamp to add one');
  return list.length;
}
const pendingCount = () => tracks.filter((t) => !recordOf(t) && t.idState !== 'queued' && t.idState !== 'running').length;

/* ---------------- rendering ---------------- */
function render() {
  drawOverlay(view, tracks, settings, recordOf);
  // debug / HUD
  debug.detections = tracks.map((t) => {
    const pts = t.quad.map((p) => view.toScreen(p[0], p[1]));
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const rec = recordOf(t);
    return { id: t.id, bbox: t.bbox, hits: t.hits, state: styleFor(t, rec, settings).kind, idState: t.idState, recordId: t.recordId, fromMemory: !!t.fromMemory,
      screen: { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) } };
  });
  requestAnimationFrame(render);
}
setInterval(() => {
  if (!src) return;
  const boxes = `${tracks.length} box${tracks.length === 1 ? '' : 'es'}`;
  $('#hud').textContent = src.kind === 'still' ? `${boxes} · ${src.w}×${src.h} still · ${zoomLabel()}` : `${fps.toFixed(0)} fps · ${boxes} · ${src.w}×${src.h} · ${zoomLabel()}`;
  updateIdAllButton();
}, 250);
function updateIdAllButton() {
  if (src?.kind !== 'still') return;
  const b = $('#btnIdAll');
  b.textContent = `Identify all${tracks.length ? ` (${pendingCount()})` : ''}`; b.disabled = batchJobs > 0;
}

/* Waiting-for-quota countdown (limiter queue paused by the client budget or an HTTP 429 retry delay) */
limiter.onWait = (ms) => {
  const el = $('#quotaWait');
  if (ms === null) { el.hidden = true; return; }
  const text = `Waiting for quota (${Math.ceil(ms / 1000)} s)…`;
  if (el.textContent !== text) (window.__quotaTexts ||= []).push(text);
  el.textContent = text; el.hidden = false;
};

/* ---------------- interaction ---------------- */
/* ---------------- zoom (optical via the track, else digital) ---------------- */
const getZoom = () => (optical() ? cam.currentZoom() : view.zoom);
const zoomRange = () => (optical() ? cam.zoomCaps : { min: 1, max: view.maxZoom, step: 0.1 });
const zoomLabel = () => `${getZoom().toFixed(1)}x${optical() ? '' : ' digital'}`;
function setZoom(z, ax, ay) {
  if (!src) return;
  const r = zoomRange(); z = Math.min(r.max, Math.max(r.min, z));
  if (optical()) cam.setZoom(z); else view.zoomAt(z, ax, ay);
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
  $('#btnTorch').hidden = !(src?.kind === 'camera' && cam?.hasTorch); $('#btnTorch').setAttribute('aria-pressed', !!cam?.torchOn);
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
    if (!optical()) { view.panBy(s.mx - pinch.mx, s.my - pinch.my); pinch.mx = s.mx; pinch.my = s.my; } // two-finger drag pans too
    setZoom(pinch.z0 * (s.d / pinch.d), s.mx, s.my);
  } else if (ptrs.size === 1 && panFrom && !optical() && view.zoom > 1) {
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
for (const id of ['photoInput', 'nativeInput']) $('#' + id).addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
$('#btnNative').addEventListener('click', openNative);
$('#setNative').addEventListener('click', () => { $('#settings').hidden = true; openNative(); });
$('#btnIdAll').addEventListener('click', identifyAll);
$('#btnBackLive').addEventListener('click', leaveReview);
window.addEventListener('popstate', () => { if (src?.kind === 'still') backToLive(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && src?.kind === 'still' && ![...document.querySelectorAll('.panel,.sheet')].some((p) => !p.hidden)) leaveReview();
});
// shutter: tap = full-resolution still, long-press (500 ms) = native camera app
{
  const sh = $('#shutter'); let timer = 0, longPressed = false;
  sh.addEventListener('pointerdown', () => { longPressed = false; clearTimeout(timer); timer = setTimeout(() => { longPressed = true; openNative(); }, LONG_PRESS_MS); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) sh.addEventListener(ev, () => clearTimeout(timer));
  sh.addEventListener('click', () => { if (longPressed) { longPressed = false; return; } capture(); });
  sh.addEventListener('contextmenu', (e) => e.preventDefault());
}
function setAuto(on) { settings.autoId = on; saveSettings(); $('#btnAuto').setAttribute('aria-pressed', on); }
$('#setVideoRes').addEventListener('change', () => { if (src?.kind === 'camera') startCamera(); });
$('#btnAuto').addEventListener('click', () => { setAuto(!settings.autoId); toast(`Auto-identify ${settings.autoId ? 'ON — new stable stamps are identified once' : 'off'}`); });
function setSourceNone() { src = null; tracks = []; video.hidden = true; $('#zoomBar').hidden = true; updateChrome(); $('#intro').hidden = false; $('#hud').hidden = true; updateCameraButton(); }
window.addEventListener('resize', () => view.resize());
window.addEventListener('orientationchange', () => setTimeout(() => view.resize(), 200));
document.addEventListener('visibilitychange', () => { // release the camera in the background (a reviewed still stays on screen)
  if (document.hidden && stream) { const live = src?.kind === 'camera'; stopCamera(); if (live) setSourceNone(); } });

/* ---------------- boot ---------------- */
(async function boot() {
  view.resize();
  initSettingsUI(() => {});
  initInventoryUI({ onChange: () => {} });
  setAuto(settings.autoId);
  await memory.load();
  navigator.storage?.persist?.().catch(() => {}); // thumbnails are ~100 KB each: ask the browser not to evict the inventory
  requestAnimationFrame(render);
  if ('serviceWorker' in navigator && !location.search.includes('nosw')) navigator.serviceWorker.register('./sw.js').catch(console.warn);
  const test = new URLSearchParams(location.search).get('test');
  if (test) loadStill(test); // relative to the page — used by automated tests
})();
