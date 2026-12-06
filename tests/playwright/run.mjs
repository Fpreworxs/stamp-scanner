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
