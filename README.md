# Stamp Scanner

A static, installable web app (PWA) that finds postage stamps **live in the rear camera**, outlines them, and — on tap — asks a vision LLM to identify and value them. Valuable stamps get a **red rectangle**. Everything runs in the browser: no backend, no analytics, no build step.

Built for a Samsung Galaxy S10e / Android 12 / Chrome, but works in any modern mobile browser.

## Using it on a phone
1. Open the GitHub Pages URL (`https://<user>.github.io/stamp-scanner/`) in Chrome, then ⋮ → **Install app** / *Add to Home screen*.
2. **Settings** → pick a provider, paste your API key, tap **Test connection**.
3. **Start** the camera and hold the phone over an album page or stock card. White boxes = detected, unidentified stamps.
4. **Tap a box** to crop that stamp at full camera resolution and identify it (yellow dashed = in progress). A result card opens; it is saved to the **Inventory** automatically and can be corrected.
5. **Auto-ID** toggle: once the scene has been steady for ~1 s, ALL visible, not yet identified stamps are identified together in one batched request (see *Batched identification*).
6. **Photo** loads a picture from the gallery/camera instead of the live view (same pipeline).

### Camera controls
- **Zoom**: pinch the live view, or use the **1x / 2x / Max** buttons and slider above the toolbar. If the camera track reports a `zoom` capability (Chrome on Android usually does for the main rear camera) this is *real optical/sensor zoom* (label e.g. `2.4x`); updates are throttled to ~12/s. Otherwise — and for photos — it falls back to **digital zoom** (label `2.0x digital`, max 8x): pinch zooms about your fingers, drag pans. Detection always runs on the full frame and boxes are mapped back, so overlay, taps and identify crops stay correct; digital zoom resets whenever the stream restarts.
- **Focus**: continuous autofocus is requested on start. Tap an empty spot to focus there (single-shot with a point of interest, then back to continuous) — a ring is always shown, but focusing is a no-op if the camera doesn't support it. Tapping a box still identifies it.
- **Torch** 🔦 button appears only if the track supports `torch`.
- **Sharp capture** (Settings, on by default): on identify, grabs 3 frames over ~300 ms and keeps the sharpest crop (Laplacian variance); if `ImageCapture.takePhoto()` exists it also takes a full-resolution still, maps the box into it (centred-crop assumption when aspect ratios differ, zoom-aware) and uses that crop unless it is clearly blurrier than the video crop. Any failure falls back to the plain video frame.
- **Video resolution** (Settings): **Auto** (default) starts at 1080p and steps up (1440p → 2160p → sensor max), measuring the delivered frame rate for ~1.5 s per step, and keeps the largest size that still runs at ≥ 15 fps. Or fix it at 720p, 1080p or Max. A toast and the HUD show the resulting stream size. Detection always runs on a downscaled frame, so a bigger stream costs little. Any failure silently keeps the current stream.

### Capture and review mode
- **Shutter** (round button, bottom centre, only while the camera runs): takes a full-resolution still with `ImageCapture.takePhoto()` (max `imageWidth/Height` from `getPhotoCapabilities()`, flash only if the torch is on, no red-eye reduction). If `ImageCapture` is missing or fails, the current video frame at full stream resolution is used instead.
- **Native camera (max quality)**: hold the shutter for 0.5 s, or use the 📸 button next to it, or *Settings → Native camera*. This opens the phone's own camera app (`<input type=file capture=environment>`), which usually gives the best image. The Photo (gallery) button uses the same decoding path; EXIF orientation is respected (`createImageBitmap(..., {imageOrientation: 'from-image'})`, `<img>` fallback).
- The still opens in **review mode**: the live view freezes (the camera stream stays alive but paused, so **Back to live** is instant), boxes are detected on a downscaled copy while the full-resolution bitmap is kept, and the HUD shows e.g. `4032×3024 still`. Pinch/drag to zoom up to 16× to inspect detail. Tap a box to identify it (the crop is cut from the full-resolution still), long-press an empty area for a manual box, **Identify all (N)** identifies every unidentified box as a batch (up to 12 stamps per request, with progress; single taps still work meanwhile). **Back to live**, Escape or the Android back gesture return to the camera.
- **Crops / thumbnails**: the crop sent to the LLM has its long edge capped at 1600 px (JPEG 0.9). The inventory stores an ~800 px thumbnail (JPEG 0.85, typically 60–150 KB) plus a 160 px list thumbnail; the JSON export contains both as data URIs. Roughly 100 KB per stamp means ~100 MB per 1000 stamps in IndexedDB (the app asks the browser for persistent storage). Memory hashes are computed from a crop normalised in two steps (≤ 512 px, then ≤ 128 px, then 32×32), so a stamp hashes the same from a live frame and from a full-resolution still.

Caveats: browsers don't have to honour `pointsOfInterest`/torch/zoom even when advertised; `takePhoto()` briefly freezes the preview (~0.5–2 s) and can fire the flash/shutter sound on some devices; the video→photo mapping is a heuristic and silently falls back to the video frame when implausible; digital zoom adds no real detail.

Box colours: **red thick** = value above your threshold (default €25, compared on the *upper* estimate or the *mid* of the range — Settings) · **green thin** = identified · **yellow dashed** = identifying · **grey/white thin** = unidentified.

### Batched identification (Auto-ID and Identify all)

Both modes send many stamps in ONE request instead of one request per stamp, which avoids the free-tier per-minute request limit.

- **How:** one request holds up to **20 stamps**; bigger sets are split into balanced chunks of ~14 (25 → 13 + 12, 40 → 14 + 13 + 13), sent one after another. Each crop is a separate image labelled `Stamp #1`, `Stamp #2`, … and the answer is a JSON array with one object per stamp, mapped back by its `index`. Gemini uses a `responseSchema`; OpenAI-compatible endpoints get a labelled multi-image message and `response_format: json_object` (`{"stamps":[…]}` or a bare array are both accepted).
- **Why multi-image and not one contact sheet:** measured on the real Gemini API (`gemini-3.5-flash-lite`, 12 crops of real Sardinia stamps): labelled multi-image returned all 12 items with correct, complete fields (10.7 s, ~13.6k prompt tokens). A single numbered contact-sheet image was faster and cheaper but returned wrong / degraded structure (missing fields).
- **Crop size:** batch crops have a ≤768 px long edge (≤704 px when a request carries more than 12 stamps), JPEG 0.85; tapping a single box still sends ≤1600 px. **Payload:** a crop is typically 50–120 KB, so 20 crops ≈ 1–2.5 MB of base64 JSON (unit test: 20 × 120 KB = 2.4 MB, far below Gemini's 20 MB inline request limit).
- **Missing / garbled items:** stamps absent from a batch answer are retried **together as one smaller batch**; only those that still fail get a single 1600 px request, and only if there are ≤ 3 of them. With more, nothing more is sent: the boxes stay unidentified with the toast `N stamps could not be identified - tap them individually`.
- **Live Auto-ID:** a batch fires when the set of tracked boxes (same track IDs, IoU-stable positions) has been steady for ~1 s. Only boxes that are not identified, not pending, not matched by recognition memory (checked first, labelled instantly) and not already attempted are sent; they stay dashed yellow until the answer arrives, and a persistent toast shows `Identifying 9 stamps…` → `Identified 8 of 9`. A track is never re-sent automatically (a failed box can only be retried by tapping it; a re-created track on the same spot of a failed box is skipped for 60 s). **Cooldown:** ≥5 s after a batch before the next one, which then contains only the new boxes. One batch is in flight at a time.
- **Live crops:** all crops come from ONE full-resolution `ImageCapture.takePhoto()` still when available (box quads are mapped from video to photo coordinates; any crop whose mapping looks implausible, or all of them if the photo fails, are cut from a video-frame snapshot instead). Boxes that moved slightly between detection and the still are accepted; boxes that disappeared are skipped. In review mode the crops come from the already captured full-resolution still.
- **Request budget (limiter, `js/limiter.js`):** every provider HTTP call (single tap, batches, grouped retries, individual fallback, live Auto-ID; only *Test connection* is excluded) goes through ONE limiter with a sliding 60 s window and a FIFO queue. A request counts when it is sent; when the budget is used up requests wait and a `Waiting for quota (23 s)…` countdown (amber pill under the toast, updates every second, hides when nothing waits) is shown. Settings → *Request budget*: **Max requests per minute** (default **12**, Gemini free tier allows 15) and **Paid tier** (lifts it to 300/min).
- **HTTP 429:** the retry delay is read from (a) Gemini `error.details[]` `RetryInfo.retryDelay` (`57s`, `57.42s`), (b) the text `Please retry in 57.42s`, (c) the `Retry-After` header (seconds or HTTP date); it is rounded up plus 1 s margin (57.42 s → 59 s) and kept on the error (`retryAfterMs`, `quotaId`, `dailyQuota`). The limiter pauses its whole queue for that long (and fills the window so nothing bursts afterwards), shows the countdown, then re-sends the same request at the head of the queue. This is not a failure and shows no error toast; at most 6 retries per request, with exponential backoff (5, 10, 20 … s, max 60 s) when no delay can be parsed. A **daily** quota error (`PerDay` quota id, or "per day"/"daily" in the text) is not retried: the toast says `Daily free quota used up for this model - try again tomorrow, switch model, or enable a paid tier`, pending boxes go back to unidentified, further requests for that model fail fast for 10 minutes and Auto-ID pauses.
- **Auto-ID vs review:** Auto-ID never runs in review mode (the review *Identify all* is the only path there), does not fire while a batch is queued/in flight or requests are waiting for quota, and never re-sends tracks it already attempted. *Identify all* is disabled while running and skips boxes that are already pending.
- **Cost note:** 12 stamps in one call ≈ 13.6k prompt tokens (images dominate) versus 12 separate calls that each repeat the instruction text and count as 12 requests against the quota (RPM). Token cost per stamp is similar, the number of requests is 12× lower, and it finishes in ~11 s instead of ~12 rate-limited calls.
- **Tests:** `tests/real-batch-check.mjs` calls the real API with 12 pre-cut crops (`GEMINI_KEY_FILE=… CROPS_DIR=… node tests/real-batch-check.mjs`; not part of `npm test`).

### Recognition memory
Each identified crop is stored with a 64-bit pHash (DCT) + 64-bit dHash and a colour signature. When a tracked box appears, its crop is hashed (also rotated 90/180/270°) and compared with the inventory; a match (Hamming distance ≤ the Settings value) labels it instantly **without any API call**. Slightly different copies of the same design (different centring/cancel) may or may not match — lower/raise the distance in Settings.

## Providers
| Provider | Setup |
|---|---|
| Google Gemini | API key from Google AI Studio; model default `gemini-3.5-flash-lite` (`generateContent`, JSON mode) |
| OpenAI-compatible | Base URL + model + key. Presets: xAI `grok-4`, OpenAI `gpt-4.1-mini` / `gpt-4o`, OpenRouter. Any `/chat/completions` endpoint with image input works |
| Mock | Returns a fake 25–40 € stamp; for testing the UI without a key |

**Cost notes:** a single-stamp identification sends one JPEG crop (≤1600 px) and costs roughly a fraction of a cent to a few cents depending on the model (small "flash"/"mini" models are cheapest). Recognition memory avoids repeat calls for stamps you already have; keep Auto-ID off unless you need it.

**Values are rough AI estimates, not catalogue values.** Expensive classics (e.g. Sardinia 1851–55) are easy to mis-grade, forgeries are common — verify with a catalogue/expert.

## Privacy
- API keys live **only in your browser's localStorage** and are sent only to the provider you chose (Gemini: `x-goog-api-key` header; others: `Authorization: Bearer`). Nothing is stored in this repo.
- Camera frames never leave the device except the single stamp crop you (or Auto-ID) send to your chosen provider.
- The inventory is in IndexedDB on the device; export/import JSON/CSV from the Inventory ⋯ menu.

## How detection works
Frames are downscaled to 560 px wide and processed in a Web Worker running vendored **OpenCV.js 4.10** (`vendor/opencv.js`, loaded lazily, ~10 MB, cached by the service worker). Several candidate passes feed one shape filter (min-area-rect area 0.3–90 % of frame, aspect 0.4–2.5, fill ≥ 0.72, convexity ≥ 0.85, ≤ 8 polygon vertices):
- **A – edges:** gray → blur → Canny → morphological close (merges perforations) → external contours.
- **B – segmentation:** Otsu split, border-majority = page, small open (drops perforation teeth), plus an *erosion* variant (r = 2) whose rects are re-inflated – this keeps near-touching stamps apart where A's close merges them, and handles one large stamp (close-ups) next to neighbours.
- **Extras (only if A+B found < 3 boxes):** stronger erosions (r = 4, 7) and a half-resolution edge pass. So busy album pages cost ~+3 ms/frame, close-ups ~30 ms worst case (measured in Chromium, 560×1037 frame).
- **Selection:** partial stamps touching the image border are kept with a stricter fill and score penalty (blobs touching ≥ 3 sides are dropped); a candidate that is mostly the union of ≥ 2 good smaller candidates is rejected; the rest goes through best-first NMS (score ∝ fill³·√area).

A main-thread **IoU tracker** gives persistent IDs, EMA-smoothed corners and keeps tracks alive for 6 missed frames.

**Manual fallback:** in photo mode with 0 boxes a tap on the image, and a **long-press (500 ms) on any empty area in every mode**, searches for the dominant blob around that point (all passes, looser limits), else uses a centred 70 % rectangle, shows "No stamp outline found - using selected area", and identifies it as a manual box that lasts until the source changes. With the camera running, a plain tap on an empty area still only focuses.

## Development / tests
No build step: serve the folder with any static server (`python3 -m http.server`; camera needs HTTPS or `localhost`).
```
npm install && npx playwright install chromium
npm test            # unit tests (node) + browser tests; screenshots → /workspace/stamp-scanner-shots/ (override with SHOTS_DIR)
python3 tools/make_icons.py          # regenerate icons
python3 tools/make_test_images.py <downloads> test-images
```
Useful URL params: `?test=test-images/x.jpg` (auto-load a still), `&nosw` (skip service worker), `&dp=cannyLo:20,cannyHi:60` (override detector parameters). `window.__stampDebug` exposes `{detections, fps, ready, setZoom(z, x, y), getZoom(), lastCrop, setLimiter({windowMs}), limiterState()}`; the mock provider reads `window.__mockConfig` (`drop`, `failBatch`, `status429`, `status429On: [k]`, `retryDelaySec`, `daily429`).
After changing shipped files bump `VERSION` in `sw.js` so installed clients refresh.

## Deploy
Push to `main`; `.github/workflows/pages.yml` publishes `index.html`, `sw.js`, `manifest.webmanifest`, `css/ js/ icons/ vendor/` (tests, tools and node_modules are excluded). All paths are relative, so it works under `/stamp-scanner/`.

Test images: see `test-images/CREDITS.md` (public-domain Wikimedia Commons scans).
