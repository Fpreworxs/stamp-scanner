// Manual check of the REAL batched identification (NOT part of `npm test`; uses the network and your API key).
//   GEMINI_KEY_FILE=/path/to/keyfile CROPS_DIR=/path/with/crop1.jpg..crop12.jpg node tests/real-batch-check.mjs
// Optional: GEMINI_MODEL (default gemini-3.5-flash-lite), CHECK_PROVIDER=mock (offline smoke test of this script, no key needed).
// The key is read from the file, never printed; it is redacted from any error text.
import fs from 'node:fs';
import path from 'node:path';
import { identifyBatch } from '../js/llm.js';

const dir = process.env.CROPS_DIR, keyFile = process.env.GEMINI_KEY_FILE, provider = process.env.CHECK_PROVIDER || 'gemini';
if (!dir || (provider === 'gemini' && !keyFile)) {
  console.error('Usage: GEMINI_KEY_FILE=<file with the key> CROPS_DIR=<dir with crop1.jpg..crop12.jpg> node tests/real-batch-check.mjs');
  process.exit(2);
}
const key = provider === 'gemini' ? fs.readFileSync(keyFile, 'utf8').trim() : '';
const redact = (t) => { let s = String(t); if (key) s = s.split(key).join('[REDACTED]'); return s.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]'); };

const files = fs.readdirSync(dir).filter((f) => /^crop(\d+)\.jpe?g$/i.test(f)).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/))).slice(0, 12);
if (!files.length) { console.error(`No crop*.jpg files in ${dir}`); process.exit(2); }
const urls = files.map((f) => 'data:image/jpeg;base64,' + fs.readFileSync(path.join(dir, f)).toString('base64'));
const settings = { provider, gemini: { key, model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite' } };

console.log(`Sending ${urls.length} crops (${Math.round(urls.reduce((a, u) => a + u.length, 0) / 1024)} KB base64) in ONE ${provider} request, model ${settings.gemini.model}…`);
const t0 = Date.now();
try {
  const res = await identifyBatch(settings, urls);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const ok = res.filter(Boolean), stamps = ok.filter((r) => r.is_stamp);
  const complete = ok.filter((r) => r.country && r.issue && r.year && r.face_value && r.value_eur_high !== null && r.confidence !== null);
  console.log(`done in ${secs} s: ${ok.length}/${urls.length} items parsed (null/missing: ${res.length - ok.length}), ${stamps.length} is_stamp, ${complete.length} with all key fields`);
  res.forEach((r, i) => console.log(`#${i + 1} ` + (r ? `${r.country} | ${r.issue.slice(0, 40)} | ${r.year} | ${r.face_value} | ${r.colour} | €${r.value_eur_low}-${r.value_eur_high} | conf ${r.confidence}` : 'NULL (would be retried individually)')));
  process.exit(ok.length === urls.length ? 0 : 1);
} catch (e) { console.error('FAILED: ' + redact(e.message || e)); process.exit(1); }
