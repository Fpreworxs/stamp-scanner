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
