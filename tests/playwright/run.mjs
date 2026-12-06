// End-to-end tests: static server + headless Chromium (Playwright).
// Run: npm test   (screenshots go to /workspace/stamp-scanner-shots/)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = process.env.SHOTS_DIR || '/workspace/stamp-scanner-shots';
fs.mkdirSync(SHOTS, { recursive: true });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };

const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html')));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };

// Expected stamp counts per image (tolerance: at least `min`, at most `max` boxes)
const IMAGES = [
  { file: 'album-real-sardinia.jpg', min: 16, max: 18, n: 17 },
  { file: 'album-light-perforated.jpg', min: 11, max: 13, n: 12 },
  { file: 'album-black-perforated.jpg', min: 8, max: 10, n: 9 },
];

const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const ctxOpts = { viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['camera'] };

async function waitSettled(page, frames = 15) {
  await page.waitForFunction((n) => window.__stampDebug?.ready && window.__stampDebug.frames >= n, frames, { timeout: 60000 });
  await page.waitForTimeout(400);
}

try {
  /* ---------- 1. detection on still images ---------- */
  for (const img of IMAGES) {
    const ctx = await browser.newContext(ctxOpts); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?test=test-images/${img.file}&nosw`);
    await waitSettled(page);
    const dets = await page.evaluate(() => window.__stampDebug.detections);
    await page.screenshot({ path: `${SHOTS}/detect-${img.file.replace('.jpg', '')}.png` });
    check(dets.length >= img.min && dets.length <= img.max, `${img.file}: ${dets.length} boxes (expected ~${img.n}, accept ${img.min}-${img.max})`);
    await ctx.close();
  }

  /* ---------- 1b. close-up photos: ONE large stamp touching its neighbours (real-world failure) + manual fallback ---------- */
  const iou = (a, b) => { const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y), i = w > 0 && h > 0 ? w * h : 0; return i / (a.w * a.h + b.w * b.h - i); };
  const CLOSEUPS = [
    { file: 'closeup-stockbook-portrait.jpg', rect: { x: 108, y: 440, w: 864, h: 1115 }, shot: 'detect-closeup-stockbook', views: [{ width: 412, height: 869 }, { width: 360, height: 740 }] },
    { file: 'closeup-landscape-light.jpg', rect: { x: 285, y: 220, w: 1230, h: 758 }, shot: 'detect-closeup-landscape-light', views: [{ width: 412, height: 869 }] },
  ];
  for (const c of CLOSEUPS) for (const vp of c.views) {
    const ctx = await browser.newContext({ ...ctxOpts, viewport: vp }); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?test=test-images/${c.file}&nosw`);
    await waitSettled(page);
    const dets = await page.evaluate(() => window.__stampDebug.detections);
    const best = Math.max(0, ...dets.map((d) => iou(d.bbox, c.rect)));
    if (vp.width === 412) await page.screenshot({ path: `${SHOTS}/${c.shot}.png` });
    check(best > 0.7, `${c.file} @${vp.width}x${vp.height}: big stamp detected (IoU ${best.toFixed(2)}, ${dets.length} boxes total)`);
    await ctx.close();
  }
  {
    // forced zero detections (?dp=minArea:0.95 rejects every candidate) → photo-mode tap uses the manual fallback
    const rect = CLOSEUPS[0].rect;
    const open = async (extra = '') => {
      const ctx = await browser.newContext({ ...ctxOpts, viewport: { width: 412, height: 869 } }); const page = await ctx.newPage();
      page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
      await page.goto(`${BASE}/index.html?test=test-images/${CLOSEUPS[0].file}&nosw${extra}`);
      await waitSettled(page, 8);
      return { ctx, page };
    };
    const toScreen = (page, x, y) => page.evaluate(([x, y]) => { // source px → CSS px of the still (contain fit, no zoom)
      const r = document.querySelector('#still').getBoundingClientRect(), img = document.querySelector('#still'), k = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
      return [r.left + (r.width - img.naturalWidth * k) / 2 + x * k, r.top + (r.height - img.naturalHeight * k) / 2 + y * k];
    }, [x, y]);
    let { ctx, page } = await open('&dp=minArea:0.95');
    check((await page.evaluate(() => window.__stampDebug.detections.length)) === 0, 'forced zero detections');
    const [tx, ty] = await toScreen(page, rect.x + rect.w / 2, rect.y + rect.h / 2);
    await page.mouse.click(tx, ty);
    await page.waitForFunction(() => window.__stampDebug.detections.length === 1, null, { timeout: 8000 }).catch(() => {});
    let dets = await page.evaluate(() => window.__stampDebug.detections);
    check(dets.length === 1 && iou(dets[0].bbox, rect) > 0.7, `tap with 0 boxes → manual box around the stamp (IoU ${dets[0] ? iou(dets[0].bbox, rect).toFixed(2) : 'none'})`);
    check((await page.evaluate(() => window.__toasts || [])).includes('No stamp outline found - using selected area'), 'manual box toast shown');
    await page.screenshot({ path: `${SHOTS}/manual-box-region.png` });
    await ctx.close();
    // tap on blank page background (no blob) → centred ~70 % rectangle
    ({ ctx, page } = await open('&dp=minArea:0.95'));
    const [bx, by] = await toScreen(page, 40, 1000);
    await page.mouse.click(bx, by);
    await page.waitForFunction(() => window.__stampDebug.detections.length === 1, null, { timeout: 8000 }).catch(() => {});
    dets = await page.evaluate(() => window.__stampDebug.detections);
    const b0 = dets[0]?.bbox;
    check(!!b0 && Math.abs(b0.w / 1080 - 0.7) < 0.02 && Math.abs(b0.h / 2000 - 0.7) < 0.02, `tap on background → centred 70% fallback box (${b0 ? `${Math.round(b0.w)}x${Math.round(b0.h)}` : 'none'})`);
    await page.screenshot({ path: `${SHOTS}/manual-box-fallback-rect.png` });
    await ctx.close();
    // long-press (500 ms) on an empty area works with boxes present; a plain tap there does not create a box
    ({ ctx, page } = await open());
    const n0 = (await page.evaluate(() => window.__stampDebug.detections)).length;
    const [lx, ly] = await toScreen(page, 40, 1000); // dark page, left of the big stamp
    await page.mouse.click(lx, ly); await page.waitForTimeout(600);
    check((await page.evaluate(() => window.__stampDebug.manualBoxes || 0)) === 0, 'plain tap on empty area with boxes present = focus only');
    await page.mouse.move(lx, ly); await page.mouse.down(); await page.waitForTimeout(700); await page.mouse.up();
    await page.waitForFunction(() => window.__stampDebug.manualBoxes === 1, null, { timeout: 8000 }).catch(() => {});
    check((await page.evaluate(() => window.__stampDebug.manualBoxes || 0)) === 1, 'long-press on empty area → manual box');
    await page.screenshot({ path: `${SHOTS}/manual-box-longpress.png` });
    await ctx.close();
  }

  /* ---------- 2. mock identification → red box → inventory → memory ---------- */
  {
    const ctx = await browser.newContext(ctxOpts); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?test=test-images/album-light-perforated.jpg&nosw`);
    await waitSettled(page);
    // choose the mock provider through the settings UI
    await page.click('#btnSet');
    await page.selectOption('#setProvider', 'mock');
    await page.click('#btnTest');
    await page.waitForFunction(() => document.querySelector('#testResult').textContent.includes('OK'));
    await page.screenshot({ path: `${SHOTS}/settings-mock.png` });
    await page.click('#settings [data-close]');
    // tap the first stamp
    const d0 = (await page.evaluate(() => window.__stampDebug.detections))[0];
    await page.mouse.click(d0.screen.x + d0.screen.w / 2, d0.screen.y + d0.screen.h / 2);
    await page.waitForFunction(() => window.__stampDebug.detections.some((d) => d.idState === 'running'), null, { timeout: 5000 }).catch(() => {});
    await page.screenshot({ path: `${SHOTS}/identify-busy-yellow.png` });
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 15000 });
    await page.screenshot({ path: `${SHOTS}/identify-result-card.png` });
    check((await page.textContent('.note')).includes('rough AI estimates'), 'result card shows estimate disclaimer');
    await page.click('#sheet [data-close]');
    await page.waitForTimeout(300);
    let dets = await page.evaluate(() => window.__stampDebug.detections);
    check(dets.some((d) => d.state === 'valuable'), 'identified stamp (40 EUR upper > 25 threshold) is drawn as valuable/red');
    await page.screenshot({ path: `${SHOTS}/identify-red-box.png` });
    // recognition memory: the other copies of the identical stamp design get labelled without API calls
    await page.waitForFunction(() => window.__stampDebug.detections.filter((d) => d.fromMemory).length >= 0, null, { timeout: 3000 });
    // inventory
    await page.click('#btnInv');
    await page.waitForSelector('#invList li[data-id]');
    await page.screenshot({ path: `${SHOTS}/inventory.png` });
    check((await page.locator('#invList li[data-id]').count()) === 1, 'inventory has 1 record');
    check((await page.textContent('#invTotal')).includes('1 stamp'), 'inventory total shown');
    await page.fill('#invSearch', 'sardinia');
    check((await page.locator('#invList li[data-id]').count()) === 1, 'inventory search matches');
    await page.fill('#invSearch', 'zzzz');
    check((await page.locator('#invList li[data-id]').count()) === 0, 'inventory search filters out');
    await page.fill('#invSearch', '');
    // reload the same photo: stamp must be recognised from memory (IndexedDB persisted) with no API call
    await page.click('#inventory [data-close]');
    await page.goto(`${BASE}/index.html?test=test-images/album-light-perforated.jpg&nosw`);
    await waitSettled(page, 15);
    dets = await page.evaluate(() => window.__stampDebug.detections);
    const known = dets.filter((d) => d.fromMemory).length;
    check(known >= 1, `after reload ${known} box(es) recognised from memory without API`);
    await page.screenshot({ path: `${SHOTS}/memory-recognised.png` });
    // export JSON content check
    await page.click('#btnInv'); await page.click('#invMenuBtn');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#exportJson')]);
    const json = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
    check(json.stamps.length === 1 && json.stamps[0].thumb.startsWith('data:image/jpeg'), 'JSON export includes thumbnail data URI');
    await ctx.close();
  }

  /* ---------- 3. camera path with Chromium's fake webcam (fps, mapping, no crash) ---------- */
  {
    const ctx = await browser.newContext(ctxOpts); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?nosw`);
    await page.click('#introStart');
    await page.waitForFunction(() => window.__stampDebug?.ready && window.__stampDebug.frames > 30, null, { timeout: 60000 });
    const fps = await page.evaluate(() => window.__stampDebug.fps);
    await page.screenshot({ path: `${SHOTS}/camera-fake.png` });
    check(fps >= 10, `camera pipeline fps = ${fps.toFixed(1)} (headless software, fake webcam)`);
    await ctx.close();
  }

  /* ---------- 3b. digital zoom (photo mode): overlay boxes must stay aligned with the stamps ---------- */
  {
    const ctx = await browser.newContext(ctxOpts); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?test=test-images/album-light-perforated.jpg&nosw`);
    await waitSettled(page);
    const before = await page.evaluate(() => window.__stampDebug.detections);
    // distance (CSS px) between each box centre and where the actual image pixel of the box centre is drawn
    const misalign = () => page.evaluate(() => {
      const img = document.querySelector('#still'), r = img.getBoundingClientRect(); // includes the CSS zoom transform
      const k = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
      const ox = r.left + (r.width - img.naturalWidth * k) / 2, oy = r.top + (r.height - img.naturalHeight * k) / 2;
      return window.__stampDebug.detections.map((d) => Math.hypot(ox + (d.bbox.x + d.bbox.w / 2) * k - (d.screen.x + d.screen.w / 2), oy + (d.bbox.y + d.bbox.h / 2) * k - (d.screen.y + d.screen.h / 2)));
    });
    check(Math.max(...await misalign()) < 6, 'zoom 1x: boxes aligned with image pixels');
    await page.evaluate(() => window.__stampDebug.setZoom(2));
    await page.waitForTimeout(500);
    const z = await page.evaluate(() => window.__stampDebug.getZoom());
    check(z.mode === 'digital' && z.label === '2.0x digital' && (await page.textContent('#zoomLabel')) === '2.0x digital', `digital zoom label: "${z.label}"`);
    check((await page.textContent('#hud')).includes('2.0x digital'), 'HUD shows zoom + resolution');
    const after = await page.evaluate(() => window.__stampDebug.detections);
    check(after.length === before.length, `same box count under zoom (${after.length})`);
    const C = [180, 370]; // viewport centre
    const off = before.map((b) => { const a = after.find((d) => d.id === b.id); return a ? Math.hypot((b.screen.x + b.screen.w / 2 - C[0]) * 2 + C[0] - (a.screen.x + a.screen.w / 2), (b.screen.y + b.screen.h / 2 - C[1]) * 2 + C[1] - (a.screen.y + a.screen.h / 2)) : 1e9; });
    check(Math.max(...off) < 6, `2x about centre: box centres at 2x distance from centre (max err ${Math.max(...off).toFixed(1)}px)`);
    check(Math.max(...await misalign()) < 6, 'zoom 2x: boxes aligned with image pixels');
    await page.screenshot({ path: `${SHOTS}/zoom-digital-2x.png` });
    await page.evaluate(() => window.__stampDebug.setZoom(3.3, 90, 640)); // off-centre anchor + clamping
    await page.waitForTimeout(500);
    check(Math.max(...await misalign()) < 6, 'zoom 3.3x about an off-centre point: boxes aligned with image pixels');
    // pinch with real two-finger touch events (CDP) zooms and suppresses the tap
    await page.evaluate(() => window.__stampDebug.setZoom(1));
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
    await touch('touchStart', [[150, 370], [210, 370]]);
    for (let i = 1; i <= 8; i++) await touch('touchMove', [[150 - i * 10, 370], [210 + i * 10, 370]]);
    await touch('touchEnd', []);
    await page.waitForTimeout(200);
    const pz = (await page.evaluate(() => window.__stampDebug.getZoom())).zoom;
    check(pz > 3.4 && pz < 3.9, `pinch (60px → 220px) zoomed to ${pz.toFixed(2)}x`);
    await page.evaluate(() => window.__stampDebug.setZoom(1));
    await page.waitForTimeout(300);
    check(Math.abs((await page.evaluate(() => window.__stampDebug.getZoom())).zoom - 1) < 1e-6, 'zoom reset to 1x');
    // tap on empty area shows the focus ring; no-op on stills
    await page.mouse.click(5, 5);
    check(await page.evaluate(() => document.querySelector('#focusRing').classList.contains('go')), 'tap on empty area shows focus ring');
    await ctx.close();
  }

  /* ---------- 3c. identify crop under digital zoom comes from the right stamp ---------- */
  {
    const ctx = await browser.newContext(ctxOpts); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?test=test-images/album-light-perforated.jpg&nosw`);
    await page.evaluate(() => localStorage.setItem('stampscanner.settings.v1', JSON.stringify({ provider: 'mock' })));
    await page.reload(); await waitSettled(page);
    await page.evaluate(() => window.__stampDebug.setZoom(2.5, 180, 370));
    await page.waitForTimeout(500);
    const d = await page.evaluate(() => { // fully visible box closest to the viewport centre
      const ds = window.__stampDebug.detections.filter((d) => d.screen.x > 0 && d.screen.y > 0 && d.screen.x + d.screen.w < 360 && d.screen.y + d.screen.h < 740);
      ds.sort((a, b) => Math.hypot(a.screen.x + a.screen.w / 2 - 180, a.screen.y + a.screen.h / 2 - 370) - Math.hypot(b.screen.x + b.screen.w / 2 - 180, b.screen.y + b.screen.h / 2 - 370));
      return ds[0];
    });
    check(!!d, 'a fully visible box exists at 2.5x');
    await page.mouse.click(d.screen.x + d.screen.w / 2, d.screen.y + d.screen.h / 2);
    await page.waitForFunction(() => window.__stampDebug.lastCrop, null, { timeout: 15000 });
    await page.waitForSelector('#sheet:not([hidden])');
    const diff = await page.evaluate(async (bb) => { // mean abs diff (0..255) between the crop and the expected source region, 32x32 gray
      const img = document.querySelector('#still'), cr = new Image(); cr.src = window.__stampDebug.lastCrop.url; await cr.decode();
      const g = (draw) => { const c = document.createElement('canvas'); c.width = c.height = 32; const x = c.getContext('2d'); draw(x); const p = x.getImageData(0, 0, 32, 32).data; return Array.from({ length: 1024 }, (_, i) => (p[i * 4] + p[i * 4 + 1] + p[i * 4 + 2]) / 3); };
      const pad = 0.04, px = bb.w * pad, py = bb.h * pad;
      const a = g((x) => x.drawImage(cr, 0, 0, 32, 32));
      const e = g((x) => x.drawImage(img, bb.x - px, bb.y - py, bb.w + 2 * px, bb.h + 2 * py, 0, 0, 32, 32));
      const wrong = g((x) => x.drawImage(img, bb.x + bb.w * 1.5, bb.y, bb.w, bb.h, 0, 0, 32, 32)); // the neighbouring stamp
      const md = (u, v) => u.reduce((s, q, i) => s + Math.abs(q - v[i]), 0) / u.length;
      return { right: md(a, e), wrong: md(a, wrong), crop: window.__stampDebug.lastCrop };
    }, d.bbox);
    await page.screenshot({ path: `${SHOTS}/zoom-identify-crop.png` });
    check(diff.right < 25 && diff.right < diff.wrong, `identify crop under 2.5x zoom matches the tapped stamp (diff ${diff.right.toFixed(1)}, neighbour ${diff.wrong.toFixed(1)}, ${diff.crop.w}x${diff.crop.h})`);
    await ctx.close();
  }

  /* ---------- 3d. camera controls UI (fake camera has no optical zoom → digital fallback; no torch) ---------- */
  {
    const ctx = await browser.newContext({ ...ctxOpts, viewport: { width: 412, height: 869 } }); const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
    await page.goto(`${BASE}/index.html?nosw`);
    await page.click('#introStart');
    await page.waitForFunction(() => window.__stampDebug?.ready && window.__stampDebug.frames > 10, null, { timeout: 60000 });
    check(await page.isVisible('#zoomBar'), 'zoom controls visible with camera');
    check(!(await page.isVisible('#btnTorch')), 'torch button hidden when track has no torch capability');
    await page.click('#zoom2');
    await page.waitForTimeout(300);
    check((await page.textContent('#zoomLabel')) === '2.0x digital', `2x button → "${await page.textContent('#zoomLabel')}"`);
    await page.click('#zoomMax');
    check((await page.textContent('#zoomLabel')) === '8.0x digital', 'Max button → 8.0x digital');
    await page.fill('#zoomSlider', '2.4');
    check((await page.textContent('#zoomLabel')) === '2.4x digital', 'slider → 2.4x digital');
    await page.click('#zoom1');
    await page.mouse.click(200, 300); // empty area: ring, no crash though focus is unsupported
    check(await page.evaluate(() => document.querySelector('#focusRing').classList.contains('go')), 'focus ring on camera tap');
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${SHOTS}/zoom-controls.png` });
    const hud = await page.textContent('#hud');
    check(/\d+×\d+/.test(hud) && hud.includes('1.0x'), `HUD: ${hud}`);
    // restarting the stream resets digital zoom
    await page.click('#zoom2'); await page.click('#btnCamera'); await page.click('#introStart');
    await page.waitForFunction(() => window.__stampDebug.frames > 5);
    await page.waitForTimeout(300);
    check((await page.evaluate(() => window.__stampDebug.getZoom())).zoom === 1, 'digital zoom reset after camera restart');
    await ctx.close();
  }

  /* ---------- 3e. capture → review mode (stubbed ImageCapture returns a 3072x1956 JPEG), resolution, native/gallery paths ---------- */
  {
    const vp = { width: 412, height: 869 };
    const mockSettings = () => localStorage.setItem('stampscanner.settings.v1', JSON.stringify({ provider: 'mock', resMigrated: true }));
    const stubImageCapture = () => {
      window.__takePhotoCalls = [];
      window.ImageCapture = class {
        constructor(track) { this.track = track; }
        async getPhotoCapabilities() { return { imageWidth: { min: 640, max: 4032, step: 1 }, imageHeight: { min: 480, max: 3024, step: 1 }, fillLightMode: ['off', 'flash'], redEyeReduction: 'controllable' }; }
        async takePhoto(s) { window.__takePhotoCalls.push(s || null); return (await fetch('/test-images/hires-sardinia-3072.jpg')).blob(); }
      };
    };
    const newPage = async (init = [], opts = {}) => {
      const ctx = await browser.newContext({ ...ctxOpts, viewport: vp, ...opts }); const page = await ctx.newPage();
      page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
      await page.addInitScript(mockSettings);
      for (const f of init) await page.addInitScript(f);
      return { ctx, page };
    };
    const startLive = async (page) => {
      await page.goto(`${BASE}/index.html?nosw`);
      check(!(await page.isVisible('#shutter')), 'shutter hidden before the camera runs');
      await page.click('#introStart');
      await page.waitForFunction(() => window.__stampDebug?.ready && window.__stampDebug.frames > 10, null, { timeout: 60000 });
    };
    const toReview = async (page, n = 5) => {
      await page.click('#shutter');
      await page.waitForFunction((n) => window.__stampDebug.source()?.kind === 'still' && window.__stampDebug.detections.length >= n, n, { timeout: 60000 });
      await page.waitForTimeout(500);
    };
    const live = (page) => page.evaluate(() => { const v = document.querySelector('#video'); return { paused: v.paused, track: v.srcObject?.getVideoTracks()[0]?.readyState }; });

    /* A. shutter → review with boxes, zoom to 16x, tap = crop from the still, Identify all, Back to live */
    let { ctx, page } = await newPage([stubImageCapture]);
    await startLive(page);
    const t = await page.waitForFunction(() => (window.__toasts || []).find((m) => /^Video \d+×\d+/.test(m)), null, { timeout: 40000 }).then((h) => h.jsonValue()).catch(() => null);
    const hudRes = (await page.textContent('#hud')).match(/(\d+)×(\d+)/);
    check(!!t && !!hudRes && t.startsWith(`Video ${hudRes[1]}×${hudRes[2]}`), `resolution toast "${t}" matches the HUD (${hudRes && hudRes[0]})`);
    check(await page.isVisible('#shutter'), 'shutter visible while the camera runs');
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOTS}/shutter-button.png` });
    await toReview(page, 10);
    const calls = await page.evaluate(() => window.__takePhotoCalls);
    check(calls.length === 1 && calls[0].imageWidth === 4032 && calls[0].imageHeight === 3024 && calls[0].redEyeReduction === false && calls[0].fillLightMode !== 'flash',
      `takePhoto used max size, no red-eye, no flash while the torch is off: ${JSON.stringify(calls[0])}`);
    let sc = await page.evaluate(() => window.__stampDebug.source());
    check(sc.w === 3072 && sc.h === 1956, `review shows the full-res still (${sc.w}×${sc.h})`);
    check((await page.textContent('#hud')).includes('3072×1956 still'), `HUD: ${await page.textContent('#hud')}`);
    check(!(await page.isVisible('#shutter')) && (await page.isVisible('#btnIdAll')) && (await page.isVisible('#btnBackLive')), 'review UI: shutter hidden, Identify all + Back to live visible');
    const lv = await live(page);
    check(lv.paused && lv.track === 'live', 'live stream kept alive but paused during review');
    const dets = await page.evaluate(() => window.__stampDebug.detections);
    check(dets.length >= 14 && dets.length <= 19, `${dets.length} boxes on the captured still (expected ~17)`);
    await page.screenshot({ path: `${SHOTS}/review-mode.png` });
    // zoom: up to 16x on stills, boxes stay aligned with the image
    await page.evaluate(() => window.__stampDebug.setZoom(40));
    check((await page.evaluate(() => window.__stampDebug.getZoom())).zoom === 16, 'still zoom is capped at 16x');
    const d1 = dets.find((d) => d.screen.w > 20) || dets[0];
    await page.evaluate(([x, y]) => window.__stampDebug.setZoom(7, x, y), [d1.screen.x + d1.screen.w / 2, d1.screen.y + d1.screen.h / 2]);
    await page.waitForTimeout(500);
    const mis = await page.evaluate(() => { // box centre vs where the image pixel is drawn
      const img = document.querySelector('#still'), r = img.getBoundingClientRect(), k = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
      const ox = r.left + (r.width - img.naturalWidth * k) / 2, oy = r.top + (r.height - img.naturalHeight * k) / 2;
      return Math.max(...window.__stampDebug.detections.map((d) => Math.hypot(ox + (d.bbox.x + d.bbox.w / 2) * k - (d.screen.x + d.screen.w / 2), oy + (d.bbox.y + d.bbox.h / 2) * k - (d.screen.y + d.screen.h / 2))));
    });
    check(mis < 6, `zoomed 7x on the still: boxes aligned (max err ${mis.toFixed(1)}px)`);
    await page.screenshot({ path: `${SHOTS}/review-zoomed.png` });
    await page.evaluate(() => window.__stampDebug.setZoom(1));
    await page.waitForTimeout(300);
    // tap a box → identification crop comes from the full-res still
    const tap = (await page.evaluate(() => window.__stampDebug.detections)).filter((d) => d.screen.y + d.screen.h < 660).sort((a, b) => b.bbox.w - a.bbox.w)[0];
    await page.mouse.click(tap.screen.x + tap.screen.w / 2, tap.screen.y + tap.screen.h / 2);
    await page.waitForFunction(() => window.__stampDebug.lastCrop, null, { timeout: 15000 });
    await page.waitForSelector('#sheet:not([hidden])');
    const crop = await page.evaluate(() => window.__stampDebug.lastCrop);
    check(crop.from === 'still' && crop.srcW === 3072 && crop.w >= tap.bbox.w * 0.95 && crop.w <= tap.bbox.w * 1.2, `crop ${crop.w}x${crop.h} taken from the 3072px still (box ${Math.round(tap.bbox.w)}px wide)`);
    const rec = await page.evaluate(async () => { const r = (await import('/js/memory.js')).memory.list()[0]; const dim = async (u) => { const i = new Image(); i.src = u; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }; return { thumb: await dim(r.thumb), small: await dim(r.thumbSm), len: r.thumb.length, hash: r.hash }; });
    check(Math.max(...rec.thumb) <= 800 && Math.max(...rec.thumb) >= Math.min(800, Math.max(crop.w, crop.h)) - 1 && Math.max(...rec.small) <= 160, `thumbnail ${rec.thumb.join('x')} (${(rec.len / 1024).toFixed(0)} KB), list thumbnail ${rec.small.join('x')}`);
    await page.click('#sheet [data-close]');
    // the same stamp from the low-res original gives a ~3x smaller crop, i.e. the still really delivers more pixels
    {
      const o = await newPage(); await o.page.goto(`${BASE}/index.html?test=test-images/album-real-sardinia.jpg&nosw`); await waitSettled(o.page);
      const dl = (await o.page.evaluate(() => window.__stampDebug.detections)).filter((d) => d.screen.y + d.screen.h < 660).sort((a, b) => b.bbox.w - a.bbox.w)[0];
      await o.page.mouse.click(dl.screen.x + dl.screen.w / 2, dl.screen.y + dl.screen.h / 2);
      await o.page.waitForFunction(() => window.__stampDebug.lastCrop, null, { timeout: 15000 });
      const lc = await o.page.evaluate(() => window.__stampDebug.lastCrop);
      check(crop.w / lc.w > 2.4, `still crop ${crop.w}px vs low-res crop ${lc.w}px (x${(crop.w / lc.w).toFixed(1)})`);
      await o.ctx.close();
    }
    // Identify all queues every box (rate limit lowered for the test); inventory gets several items
    await page.evaluate(() => window.__stampDebug.setGap(100));
    const idAllLabel = await page.textContent('#btnIdAll');
    check(/Identify all \(\d+\)/.test(idAllLabel), `button label: "${idAllLabel}"`);
    await page.click('#btnIdAll');
    await page.waitForFunction(() => window.__stampDebug.detections.filter((d) => d.idState === 'queued' || d.idState === 'running').length >= 3, null, { timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => window.__stampDebug.detections.filter((d) => d.idState === 'done').length >= 5, null, { timeout: 60000 }).catch(() => {});
    const inv = await page.evaluate(async () => (await import('/js/memory.js')).memory.list().length);
    check(inv >= 4, `Identify all → ${inv} inventory items (queue still running)`);
    await page.screenshot({ path: `${SHOTS}/review-identify-all.png` });
    // Back to live (button, history) is instant and the stream resumes
    await page.evaluate(() => { // in-page latency from the click to the live view being shown again
      const v = document.querySelector('#video'); window.__bt = {};
      document.querySelector('#btnBackLive').addEventListener('click', () => (window.__bt.t0 = performance.now()), { capture: true });
      new MutationObserver(() => { if (!v.hidden && window.__bt.t0 && !window.__bt.t1) window.__bt.t1 = performance.now(); }).observe(v, { attributes: true, attributeFilter: ['hidden'] });
    });
    await page.click('#btnBackLive');
    await page.waitForFunction(() => window.__stampDebug.source()?.kind === 'camera', null, { timeout: 8000 });
    const dt = await page.evaluate(() => Math.round(window.__bt.t1 - window.__bt.t0));
    const f0 = await page.evaluate(() => window.__stampDebug.frames);
    await page.waitForFunction((f) => window.__stampDebug.frames > f + 3, f0, { timeout: 10000 });
    check(dt < 1500 && (await page.isVisible('#shutter')) && !(await page.isVisible('#reviewBar')) && !(await live(page)).paused, `Back to live in ${dt} ms, shutter back, detection running`);
    // Escape also leaves review
    await toReview(page, 5);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__stampDebug.source()?.kind === 'camera', null, { timeout: 5000 });
    check(true, 'Escape → back to live');
    // long-press on the shutter (500 ms) opens the native camera route (file input with capture)
    const [fc] = await Promise.all([page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null), (async () => {
      const b = await page.locator('#shutter').boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(700); await page.mouse.up();
    })()]);
    check(!!fc && (await page.getAttribute('#nativeInput', 'capture')) === 'environment', 'long-press on the shutter opens the native camera chooser (capture=environment)');
    await page.waitForTimeout(300);
    check((await page.evaluate(() => window.__stampDebug.source()?.kind)) === 'camera', 'long-press did not also take a photo');
    if (fc) { await fc.setFiles(path.join(ROOT, 'test-images/closeup-stockbook-portrait.jpg')); } // native camera result → review
    await page.waitForFunction(() => window.__stampDebug.source()?.kind === 'still' && window.__stampDebug.source().w === 1080, null, { timeout: 30000 });
    await page.waitForFunction(() => window.__stampDebug.detections.length >= 1, null, { timeout: 30000 });
    await page.waitForTimeout(400);
    const big = (await page.evaluate(() => window.__stampDebug.detections)).sort((a, b) => b.bbox.w * b.bbox.h - a.bbox.w * a.bbox.h)[0];
    await page.evaluate(async () => { (await import('/js/memory.js')).memory.records.clear(); });
    await page.mouse.click(big.screen.x + big.screen.w / 2, big.screen.y + big.screen.h / 2);
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 15000 });
    const big800 = await page.evaluate(async () => { const r = (await import('/js/memory.js')).memory.list()[0]; const i = new Image(); i.src = r.thumb; await i.decode(); return [i.naturalWidth, i.naturalHeight, window.__stampDebug.lastCrop.w, window.__stampDebug.lastCrop.h]; });
    check(Math.max(big800[0], big800[1]) === 800 && Math.max(big800[2], big800[3]) <= 1600, `large crop ${big800[2]}x${big800[3]} → inventory thumbnail ${big800[0]}x${big800[1]} (800 px cap)`);
    await ctx.close();

    /* B. no ImageCapture → video-frame fallback at full stream resolution */
    ({ ctx, page } = await newPage([() => { delete window.ImageCapture; }]));
    await startLive(page);
    await page.click('#shutter');
    await page.waitForFunction(() => window.__stampDebug.source()?.kind === 'still', null, { timeout: 30000 });
    const fb = await page.evaluate(() => ({ cap: window.__stampDebug.lastCapture, src: window.__stampDebug.source(), toasts: window.__toasts }));
    check(fb.cap.how === 'video frame' && fb.src.w === fb.cap.w && fb.src.w >= 640 && fb.toasts.some((m) => m.includes('using video frame')), `fallback: video frame ${fb.src.w}×${fb.src.h} used when ImageCapture is unavailable`);
    await ctx.close();

    /* C. takePhoto rejects → video-frame fallback too */
    ({ ctx, page } = await newPage([() => { window.ImageCapture = class { async getPhotoCapabilities() { return {}; } async takePhoto() { throw new Error('boom'); } }; }]));
    await startLive(page);
    await page.click('#shutter');
    await page.waitForFunction(() => window.__stampDebug.source()?.kind === 'still', null, { timeout: 30000 });
    check((await page.evaluate(() => window.__stampDebug.lastCapture.how)) === 'video frame', 'takePhoto failure → video-frame fallback');
    await ctx.close();

    /* D. gallery / native file with EXIF Orientation 6: displayed 400x600, stored top-left (red) appears top-right */
    for (const noBitmap of [false, true]) {
      ({ ctx, page } = await newPage(noBitmap ? [() => { window.createImageBitmap = () => Promise.reject(new Error('unsupported')); }] : []));
      await page.goto(`${BASE}/index.html?nosw`);
      await page.setInputFiles('#photoInput', path.join(ROOT, 'test-images/exif-orientation6.jpg'));
      await page.waitForFunction(() => window.__stampDebug.source()?.kind === 'still', null, { timeout: 30000 });
      const o = await page.evaluate(async () => {
        const full = window.__stampDebug.source(), img = document.querySelector('#still');
        const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; const x = c.getContext('2d'); x.drawImage(img, 0, 0);
        const px = (X, Y) => Array.from(x.getImageData(X, Y, 1, 1).data.slice(0, 3));
        return { full, nat: [img.naturalWidth, img.naturalHeight], tr: px(c.width - 20, 20), tl: px(20, 20) };
      });
      check(o.full.w === 400 && o.full.h === 600 && o.tr[0] > 200 && o.tr[2] < 60 && o.tl[2] > 150, `EXIF orientation 6 respected (${noBitmap ? '<img> fallback' : 'createImageBitmap'}): ${o.full.w}×${o.full.h}, top-right ${o.tr}, top-left ${o.tl}`);
      if (!noBitmap) { // the crop source (full-res bitmap) is oriented like the display
        const b = await page.evaluate(async () => { const c = await new Promise((r) => { const i = document.querySelector('#still'); const cv = document.createElement('canvas'); cv.width = 400; cv.height = 600; cv.getContext('2d').drawImage(i, 0, 0); r(cv); }); return c.width; });
        check(b === 400, 'oriented still has portrait dimensions');
      }
      await ctx.close();
    }

    /* E. recognition-memory hashes of the same stamp agree between a low-res (live-like) crop and a 3x full-res crop */
    ({ ctx, page } = await newPage());
    await page.goto(`${BASE}/index.html?nosw`);
    const hd = await page.evaluate(async () => {
      const { hashCrop } = await import('/js/crop.js'), { computeHashes, hashDistance, chromaDistance } = await import('/js/phash.js');
      const load = async (u) => { const i = new Image(); i.src = u; await i.decode(); return i; };
      const lo = await load('/test-images/album-real-sardinia.jpg'), hi = await load('/test-images/hires-sardinia-3072.jpg');
      const quads = [[[40, 60], [140, 60], [140, 160], [40, 160]], [[300, 100], [420, 105], [418, 215], [298, 210]], [[600, 300], [700, 300], [700, 420], [600, 420]]];
      const out = [];
      for (const q of quads) {
        const a = computeHashes(hashCrop(lo, q))[0], b = computeHashes(hashCrop(hi, q.map(([x, y]) => [x * 3, y * 3])))[0];
        const other = computeHashes(hashCrop(lo, [[800, 400], [900, 400], [900, 520], [800, 520]]))[0];
        out.push({ same: hashDistance(a, b), chroma: chromaDistance(a, b), other: hashDistance(a, other) });
      }
      return out;
    });
    check(hd.every((h) => h.same <= 6 && h.chroma <= 0.03), `hash distance low-res vs full-res crop of the same stamp: ${hd.map((h) => `${h.same.toFixed(1)} (other ${h.other.toFixed(1)})`).join(', ')}`);
    await ctx.close();
  }

  const calls = (page) => page.evaluate(() => window.__mockCalls.map((c) => `${c.kind}:${c.n}`));
  /* ---------- 3f. BATCHED identification (mock provider): review "Identify all" ---------- */
  {
    const vp = { width: 412, height: 869 };
    const newBatchPage = async (file, mockCfg = null, extra = {}, windowMs = null) => {
      const ctx = await browser.newContext({ ...ctxOpts, viewport: vp }); const page = await ctx.newPage();
      page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
      await page.addInitScript((x) => localStorage.setItem('stampscanner.settings.v1', JSON.stringify({ provider: 'mock', resMigrated: true, ...x })), extra);
      await page.goto(`${BASE}/index.html?test=test-images/${file}&nosw`);
      await waitSettled(page);
      await page.evaluate((c) => { window.__mockCalls = []; window.__mockConfig = c; }, mockCfg);
      if (windowMs) await page.evaluate((w) => window.__stampDebug.setLimiter({ windowMs: w }), windowMs);
      return { ctx, page };
    };
    const dets = (page) => page.evaluate(() => window.__stampDebug.detections);
    const allDone = (page, n) => page.waitForFunction((n) => { const d = window.__stampDebug.detections; return d.length === n && d.every((x) => x.idState === 'done'); }, n, { timeout: 30000 });
    const records = (page) => page.evaluate(async () => (await import('/js/db.js')).dbAll());

    /* A. 12 boxes -> exactly ONE batch request, no single requests; values map to the right boxes */
    {
      const { ctx, page } = await newBatchPage('album-light-perforated.jpg');
      const before = await dets(page), n = before.length;
      await page.click('#btnIdAll');
      await page.waitForFunction(() => (window.__toasts || []).some((m) => /^Identifying \d+ stamps…$/.test(m)));
      await allDone(page, n);
      const c = await calls(page);
      check(n >= 11 && n <= 12 && c.length === 1 && c[0] === `batch:${n}`, `Identify all (${n} boxes): exactly one batch request [${c.join(', ')}]`);
      const after = await dets(page), recs = await records(page);
      check(recs.length === n, `inventory has ${recs.length} records for ${n} boxes`);
      await ctx.close();
    }

    /* B. 17 boxes -> ONE request (up to 20 per request); per-box values (12 / 40 / 75 EUR by index) match the red / green colouring */
    {
      const { ctx, page } = await newBatchPage('album-real-sardinia.jpg');
      const before = await dets(page), n = before.length;
      await page.click('#btnIdAll');
      await page.waitForFunction(() => (window.__toasts || []).some((m) => /^Identifying \d+ stamps…$/.test(m)));
      await page.waitForFunction(() => window.__stampDebug.detections.some((d) => d.idState === 'queued' || d.idState === 'running'));
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${SHOTS}/batch-progress.png` });
      check(await page.isVisible('#toast') && /Identifying \d+ stamps…/.test(await page.textContent('#toast')), 'persistent progress toast visible while the batch runs');
      await allDone(page, n);
      await page.waitForFunction(() => /^Identified \d+ of \d+/.test(document.querySelector('#toast').textContent));
      await page.screenshot({ path: `${SHOTS}/batch-done.png` });
      const c = await calls(page), want = [`batch:${n}`];
      check(n >= 16 && n <= 20 && JSON.stringify(c) === JSON.stringify(want), `${n} boxes -> ${want.length} batch requests only [${c.join(', ')}]`);
      check((await page.textContent('#toast')) === `Identified ${n} of ${n}`, `final toast: "${await page.textContent('#toast')}"`);
      const after = await dets(page), recs = await records(page), byId = new Map(recs.map((r) => [r.id, r]));
      check(recs.length === n, `inventory has ${recs.length} records`);
      check(new Set(recs.map((r) => r.catalogue_numbers?.michel)).size === n, 'records carry the distinct 1-based index of their request (michel = index)');
      // sent order = box order at click time; the mock's index within the request j = i -> value [12, 40, 75][j % 3] (threshold 25: 12 green, 40 / 75 red)
      let colourOk = 0, mapOk = 0;
      before.forEach((b, i) => {
        const a = after.find((d) => d.id === b.id), r = a && byId.get(a.recordId);
        if (r && r.catalogue_numbers.michel === String(i + 1)) mapOk++;
        if (a && a.state === (i % 3 === 0 ? 'known' : 'valuable')) colourOk++;
      });
      check(mapOk === n, `record index matches the box it was sent for (${mapOk}/${n})`);
      check(colourOk === n, `red/green colouring matches the per-box values (${colourOk}/${n})`);
      check(recs.every((r) => r.thumb.startsWith('data:image/jpeg') && r.thumbSm), 'records have thumbnails');
      const lb = await page.evaluate(() => window.__stampDebug.lastBatch);
      check(lb && lb.crops.every(([w, h]) => Math.max(w, h) <= (n > 12 ? 704 : 768)), `batch crops are <= ${n > 12 ? 704 : 768} px (${lb && Math.max(...lb.crops.flat())} max edge)`);
      await ctx.close();
    }

    /* C. batch answer without index 3 -> exactly ONE grouped retry (batch of 1); that box still gets identified */
    {
      const { ctx, page } = await newBatchPage('album-light-perforated.jpg', { drop: [3] });
      const n = (await dets(page)).length;
      await page.click('#btnIdAll');
      await allDone(page, n);
      const c = await calls(page);
      check(JSON.stringify(c) === JSON.stringify([`batch:${n}`, 'batch:1']), `missing index -> one grouped retry [${c.join(', ')}]`);
      const lb = await page.evaluate(() => window.__stampDebug.lastBatch);
      check((await records(page)).length === n && lb.sent === n, 'all boxes identified after the retry');
      await ctx.close();
    }

    /* D. HTTP 429 (server says "Please retry in 1s"): countdown shown, automatic re-send, success, no failure toast */
    {
      const { ctx, page } = await newBatchPage('album-light-perforated.jpg', { status429: 1, retryDelaySec: 1 }, {}, 2500);
      const n = (await dets(page)).length;
      await page.click('#btnIdAll');
      await page.waitForFunction(() => (window.__quotaTexts || []).some((m) => /^Waiting for quota \(\d+ s\)…$/.test(m)), null, { timeout: 10000 });
      await allDone(page, n);
      const c = await calls(page);
      check(JSON.stringify(c) === JSON.stringify([`batch:${n}`, `batch:${n}`]), `429 -> countdown -> automatic re-send succeeds [${c.join(', ')}]`);
      check(!(await page.evaluate(() => window.__toasts)).some((m) => /failed/i.test(m)), 'no failure toast for a per-minute 429');
      await page.waitForFunction(() => document.querySelector('#quotaWait').hidden);
      await ctx.close();
    }

    /* F. review mode, 25 boxes, Auto-ID ON, mock 429 (with retry-in text) on the 2nd request -> balanced 13+12, countdown, all identified */
    {
      const { ctx, page } = await newBatchPage('album-real-sardinia.jpg', { status429On: [2], retryDelaySec: 2 }, { autoId: true }, 3500);
      const src = await page.evaluate(() => window.__stampDebug.source());
      for (let k = 0; (await dets(page)).length < 25 && k < 40; k++) { // top up with manual boxes (small cells along the left/right margins)
        const col = k % 8, row = Math.floor(k / 8), w = src.w, h = src.h, x = w * (0.01 + col * 0.03), y = h * (0.005 + row * 0.012);
        const before = (await dets(page)).length;
        await page.evaluate(([q]) => window.__stampDebug.addManualBox(q), [[[x, y], [x + w * 0.025, y], [x + w * 0.025, y + h * 0.01], [x, y + h * 0.01]]]);
        await page.waitForFunction((b) => window.__stampDebug.detections.length > b, before, { timeout: 5000 }).catch(() => {});
      }
      const n = (await dets(page)).length;
      check(n === 25, `review scenario has ${n} boxes`);
      await page.click('#btnIdAll');
      check(await page.isDisabled('#btnIdAll'), '"Identify all" disabled while running');
      await page.evaluate(() => window.__stampDebug.enqueueAll()); // a second press must not duplicate anything
      await page.waitForFunction(() => (window.__quotaTexts || []).some((m) => /^Waiting for quota \(\d+ s\)…$/.test(m)), null, { timeout: 15000 });
      check(await page.isVisible('#quotaWait') && /^Waiting for quota \(\d+ s\)…$/.test(await page.textContent('#quotaWait')), 'countdown element visible: ' + (await page.textContent('#quotaWait')));
      await page.screenshot({ path: `${SHOTS}/quota-waiting.png` });
      await allDone(page, n);
      const c = await calls(page);
      check(JSON.stringify(c) === JSON.stringify(['batch:13', 'batch:12', 'batch:12']), `25 boxes -> 13 + 12 (+ re-send of the 429'd request) [${c.join(', ')}]`);
      check((await records(page)).length === n, 'all 25 identified (inventory has 25 records)');
      const toasts = await page.evaluate(() => window.__toasts);
      check(!toasts.some((m) => /failed/i.test(m)), 'no hard-failure toast');
      await page.waitForFunction(() => document.querySelector('#quotaWait').hidden);
      await page.waitForTimeout(1500);
      check((await calls(page)).length === 3, 'live Auto-ID did not fire during review');
      const lb = await page.evaluate(() => window.__stampDebug.lastBatch);
      const bytes = lb.bytes, chunk13 = bytes.slice(0, 13).reduce((a, b) => a + b, 0);
      console.log(`      payload: first chunk (13 crops <= 704 px) ${(chunk13 / 1e6).toFixed(2)} MB base64 -> 20 crops ~ ${(chunk13 / 13 * 20 / 1e6).toFixed(2)} MB`);
      check(chunk13 / 13 * 20 < 4e6, '20 crops stay under ~4 MB base64 (Gemini inline limit: 20 MB)');
      check(lb.crops.every(([w, h]) => Math.max(w, h) <= 704) && JSON.stringify(lb.chunks) === '[13,12]', `25 boxes: chunks ${JSON.stringify(lb.chunks)}, crops <= 704 px`);
      await ctx.close();
    }

    /* E. whole-batch failure: boxes return to unidentified, failure toast, no retry loop, manual tap still works */
    {
      const { ctx, page } = await newBatchPage('album-light-perforated.jpg', { failBatch: true });
      const n = (await dets(page)).length;
      await page.click('#btnIdAll');
      await page.waitForFunction(() => (window.__toasts || []).some((m) => /failed/.test(m) && /^Identified 0 of/.test(m)), null, { timeout: 15000 });
      await page.waitForTimeout(1500);
      const c = await calls(page), d = await dets(page);
      check(c.length === 1 && d.every((x) => x.idState === 'error' && x.state === 'unknown'), `failed batch: one request, boxes unidentified again [${c.join(', ')}]`);
      await ctx.close();
    }
  }

  /* ---------- 3g. live Auto-ID batches (fake camera playing an album photo) ---------- */
  {
    fs.mkdirSync('/tmp/stamp-batch-test', { recursive: true });
    const jpg = fs.readFileSync(path.join(ROOT, 'test-images/album-light-perforated.jpg'));
    fs.writeFileSync('/tmp/stamp-batch-test/album.mjpeg', Buffer.concat(Array.from({ length: 40 }, () => jpg)));
    const liveBrowser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--use-file-for-fake-video-capture=/tmp/stamp-batch-test/album.mjpeg'] });
    try {
      const ctx = await liveBrowser.newContext({ ...ctxOpts, viewport: { width: 412, height: 869 } }); const page = await ctx.newPage();
      page.on('pageerror', (e) => { console.log('pageerror', e.message); failures++; });
      await page.addInitScript(() => localStorage.setItem('stampscanner.settings.v1', JSON.stringify({ provider: 'mock', resMigrated: true, videoRes: '720p', autoId: true })));
      await page.goto(`${BASE}/index.html?nosw`);
      await page.evaluate(() => { window.__mockCalls = []; });
      await page.click('#introStart');
      await page.waitForFunction(() => window.__stampDebug?.ready && window.__stampDebug.frames > 5, null, { timeout: 60000 });
      await page.evaluate(() => window.__stampDebug.setBatchTiming({ stableMs: 700, cooldownMs: 3000 }));
      await page.waitForFunction(() => window.__mockCalls.length >= 1, null, { timeout: 40000 });
      await page.waitForFunction(() => window.__stampDebug.detections.length > 0 && window.__stampDebug.detections.every((d) => d.idState === 'done'), null, { timeout: 30000 });
      const lb1 = await page.evaluate(() => ({ ...window.__stampDebug.lastBatch, boxes: window.__stampDebug.detections.length }));
      let c = await calls(page);
      console.log('      live batch:', JSON.stringify({ ...lb1, crops: undefined }), `video ${JSON.stringify(await page.evaluate(() => window.__stampDebug.source()))}`);
      check(lb1.boxes >= 3 && c.length === 1 && c[0] === `batch:${lb1.sent}` && lb1.requested === lb1.boxes, `Auto-ID: ONE batch for all ${lb1.boxes} visible boxes [${c.join(', ')}]`);
      check(lb1.crops.every(([w, h]) => Math.max(w, h) <= 768), `live crops <= 768 px (sources: ${[...new Set(lb1.sources)].join('/')})`);
      await page.waitForTimeout(4500); // several stability windows + cooldowns pass: tracks must not be re-sent
      check((await calls(page)).length === 1, 'no refire for the same tracks');
      // a new box appears -> exactly one more batch, containing only it, no earlier than the cooldown after the first batch
      const src = await page.evaluate(() => window.__stampDebug.source());
      const t1 = await page.evaluate(() => window.__mockCalls[0].ts);
      await page.evaluate(({ w, h }) => window.__stampDebug.addManualBox([[w * 0.02, h * 0.02], [w * 0.1, h * 0.02], [w * 0.1, h * 0.1], [w * 0.02, h * 0.1]]), src);
      await page.waitForFunction(() => window.__mockCalls.length >= 2, null, { timeout: 20000 });
      await page.waitForTimeout(2500);
      const all = await page.evaluate(() => window.__mockCalls.map((c) => ({ k: `${c.kind}:${c.n}`, ts: c.ts })));
      check(all.length === 2 && all[1].k === 'batch:1', `new box -> one batch of 1 [${all.map((x) => x.k).join(', ')}]`);
      check(all[1].ts - t1 >= 3000, `cooldown respected (${all[1].ts - t1} ms between batches)`);
    } finally { await liveBrowser.close(); }
  }

  /* ---------- 4. PWA: service worker caches the shell incl. opencv.js; manifest uses relative paths ---------- */
  {
    const ctx = await browser.newContext(ctxOpts); const page = await ctx.newPage();
    await page.goto(`${BASE}/index.html`);
    await page.evaluate(() => navigator.serviceWorker.ready);
    const cached = await page.evaluate(async () => (await (await caches.open((await caches.keys())[0])).keys()).map((r) => new URL(r.url).pathname));
    check(cached.includes('/vendor/opencv.js') && cached.includes('/js/main.js'), `service worker cached ${cached.length} files incl. opencv.js`);
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
    check(mf.start_url === './' && mf.scope === './' && mf.icons.every((i) => !i.src.startsWith('/')), 'manifest start_url/scope/icons are relative');
    await ctx.close();
  }
} finally {
  await browser.close(); server.close();
}
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
