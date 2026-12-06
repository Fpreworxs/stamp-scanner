# Stamp Scanner

A static, installable web app (PWA) that finds postage stamps **live in the rear camera**, outlines them, and — on tap — asks a vision LLM to identify and value them. Valuable stamps get a **red rectangle**. Everything runs in the browser: no backend, no analytics, no build step.

Built for a Samsung Galaxy S10e / Android 12 / Chrome, but works in any modern mobile browser.

## Using it on a phone
1. Open the GitHub Pages URL (`https://<user>.github.io/stamp-scanner/`) in Chrome, then ⋮ → **Install app** / *Add to Home screen*.
2. **Settings** → pick a provider, paste your API key, tap **Test connection**.
3. **Start** the camera and hold the phone over an album page or stock card. White boxes = detected, unidentified stamps.
4. **Tap a box** to crop that stamp at full camera resolution and identify it (yellow dashed = in progress). A result card opens; it is saved to the **Inventory** automatically and can be corrected.
5. **Auto-ID** toggle: identify each new, stable stamp once (max 1 request at a time, rate-limited).
6. **Photo** loads a picture from the gallery/camera instead of the live view (same pipeline).

### Camera controls
- **Zoom**: pinch the live view, or use the **1x / 2x / Max** buttons and slider above the toolbar. If the camera track reports a `zoom` capability (Chrome on Android usually does for the main rear camera) this is *real optical/sensor zoom* (label e.g. `2.4x`); updates are throttled to ~12/s. Otherwise — and for photos — it falls back to **digital zoom** (label `2.0x digital`, max 8x): pinch zooms about your fingers, drag pans. Detection always runs on the full frame and boxes are mapped back, so overlay, taps and identify crops stay correct; digital zoom resets whenever the stream restarts.
- **Focus**: continuous autofocus is requested on start. Tap an empty spot to focus there (single-shot with a point of interest, then back to continuous) — a ring is always shown, but focusing is a no-op if the camera doesn't support it. Tapping a box still identifies it.
- **Torch** 🔦 button appears only if the track supports `torch`.
- **Sharp capture** (Settings, on by default): on identify, grabs 3 frames over ~300 ms and keeps the sharpest crop (Laplacian variance); if `ImageCapture.takePhoto()` exists it also takes a full-resolution still, maps the box into it (centred-crop assumption when aspect ratios differ, zoom-aware) and uses that crop unless it is clearly blurrier than the video crop. Any failure falls back to the plain video frame.
- **Video resolution** (Settings): 1080p (default, keeps ~30 fps), 4K or 720p for the live view; applies when the camera restarts. The HUD shows the actual resolution and zoom.

Caveats: browsers don't have to honour `pointsOfInterest`/torch/zoom even when advertised; `takePhoto()` briefly freezes the preview (~0.5–2 s) and can fire the flash/shutter sound on some devices; the video→photo mapping is a heuristic and silently falls back to the video frame when implausible; digital zoom adds no real detail.

Box colours: **red thick** = value above your threshold (default €25, compared on the *upper* estimate or the *mid* of the range — Settings) · **green thin** = identified · **yellow dashed** = identifying · **grey/white thin** = unidentified.

### Recognition memory
Each identified crop is stored with a 64-bit pHash (DCT) + 64-bit dHash and a colour signature. When a tracked box appears, its crop is hashed (also rotated 90/180/270°) and compared with the inventory; a match (Hamming distance ≤ the Settings value) labels it instantly **without any API call**. Slightly different copies of the same design (different centring/cancel) may or may not match — lower/raise the distance in Settings.

## Providers
| Provider | Setup |
|---|---|
| Google Gemini | API key from Google AI Studio; model default `gemini-3.5-flash-lite` (`generateContent`, JSON mode) |
| OpenAI-compatible | Base URL + model + key. Presets: xAI `grok-4`, OpenAI `gpt-4.1-mini` / `gpt-4o`, OpenRouter. Any `/chat/completions` endpoint with image input works |
| Mock | Returns a fake 25–40 € stamp; for testing the UI without a key |

**Cost notes:** each identification sends one JPEG crop (≤1600 px) and costs roughly a fraction of a cent to a few cents depending on the model (small "flash"/"mini" models are cheapest). Recognition memory avoids repeat calls for stamps you already have; keep Auto-ID off unless you need it.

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
Useful URL params: `?test=test-images/x.jpg` (auto-load a still), `&nosw` (skip service worker), `&dp=cannyLo:20,cannyHi:60` (override detector parameters). `window.__stampDebug` exposes `{detections, fps, ready, setZoom(z, x, y), getZoom(), lastCrop}`.
After changing shipped files bump `VERSION` in `sw.js` so installed clients refresh.

## Deploy
Push to `main`; `.github/workflows/pages.yml` publishes `index.html`, `sw.js`, `manifest.webmanifest`, `css/ js/ icons/ vendor/` (tests, tools and node_modules are excluded). All paths are relative, so it works under `/stamp-scanner/`.

Test images: see `test-images/CREDITS.md` (public-domain Wikimedia Commons scans).
