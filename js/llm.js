// Vision-LLM identification: Gemini, OpenAI-compatible chat completions, and a mock provider.
import { toNum } from './util.js';
import { limiter, effectiveMax, quotaError } from './limiter.js';

export const PROMPT = `You are an expert philatelist with deep knowledge of classic European stamps (especially the Italian states: Sardinia, Lombardy-Venetia, Tuscany, Naples, Two Sicilies, Papal States, Modena, Parma, Romagna) and of world stamps, with access to the Michel, Stanley Gibbons (SG) and Scott catalogues.

The image is a photo crop of ONE postage stamp (it may sit on an album page or stock card, can be slightly rotated, imperforate or perforated, used or unused, with glare or shadows). Identify it as precisely as you can.

Respond with STRICT JSON only (no markdown, no commentary) using exactly this structure:
{
  "is_stamp": true,
  "country": "issuing country/state, e.g. Sardinia",
  "issue": "issue / series name, e.g. 'King Victor Emmanuel II, embossed 1855'",
  "year": 1855,
  "face_value": "e.g. '20 c'",
  "colour": "stamp colour(s)",
  "design": "short description of the design",
  "catalogue_numbers": { "michel": null, "sg": null, "scott": null },
  "condition": { "state": "used | unused | unused no gum | mint ...", "cancellation": "type or none", "centring": "e.g. fine / off-centre", "faults": "thins, creases, tears, repairs... or none" },
  "value_eur_low": 0,
  "value_eur_high": 0,
  "confidence": 0.0,
  "reasoning": "brief justification: which features led to this identification and value"
}
Rules:
- If the image is not a postage stamp, set "is_stamp" to false and fill the other fields with null.
- Use null for anything you cannot determine. Never invent catalogue numbers; give them only if you are reasonably sure.
- "value_eur_low" and "value_eur_high" are numbers: your estimate of the typical market (retail/auction) value in EUR for exactly this item in the visible condition. Use a wide range when unsure. They are estimates, not catalogue values.
- "confidence" is a number from 0 to 1 for the overall identification.`;

/* ---------- robust JSON parsing ---------- */

/** Extract the first balanced {...} object from arbitrary text (string-aware), strip code fences. */
export function parseJsonLoose(text) {
  if (typeof text !== 'string') throw new Error('Empty response');
  const t = text.replace(/```(?:json)?/gi, '').trim();
  try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch { /* fall through */ }
  const start = t.indexOf('{');
  if (start < 0) throw new Error('No JSON object in response');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(t.slice(start, i + 1));
  }
  throw new Error('Unbalanced JSON in response');
}

const str = (v) => (v === null || v === undefined || v === '' ? '' : String(v));

/** Coerce whatever the model returned into the inventory field schema. */
export function normalizeResult(r) {
  let cond = r.condition;
  if (cond && typeof cond === 'object') {
    cond = [cond.state, cond.cancellation && `cancellation: ${cond.cancellation}`, cond.centring && `centring: ${cond.centring}`,
      cond.faults && `faults: ${cond.faults}`].filter(Boolean).join('; ');
  }
  const cat = r.catalogue_numbers && typeof r.catalogue_numbers === 'object' ? r.catalogue_numbers : {};
  let lo = toNum(r.value_eur_low), hi = toNum(r.value_eur_high);
  if (lo !== null && hi !== null && lo > hi) [lo, hi] = [hi, lo];
  const conf = toNum(r.confidence);
  return {
    is_stamp: r.is_stamp !== false && String(r.is_stamp).toLowerCase() !== 'false',
    country: str(r.country), issue: str(r.issue), year: str(r.year), face_value: str(r.face_value),
    colour: str(r.colour), design: str(r.design),
    catalogue_numbers: { michel: cat.michel ?? null, sg: cat.sg ?? null, scott: cat.scott ?? null },
    condition: str(cond), value_eur_low: lo, value_eur_high: hi,
    confidence: conf === null ? null : Math.min(1, Math.max(0, conf)), reasoning: str(r.reasoning),
  };
}

/* ---------- providers ---------- */

// Every provider HTTP call goes through the shared limiter (sliding-window budget, FIFO, automatic 429 pause + re-send).
// `free` (testConnection only) bypasses the budget.
function http(url, init, free = false, timeoutMs = 90000) {
  return free ? rawHttp(url, init, timeoutMs) : limiter.run(() => rawHttp(url, init, timeoutMs), { key: url });
}
async function rawHttp(url, init, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const body = await res.text();
    if (!res.ok) throw quotaError(res.status, body, res.headers);
    return JSON.parse(body);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Request timed out');
    throw e;
  } finally { clearTimeout(timer); }
}

// Provider calls take `parts`: [{ text } | { image: <JPEG data URL> }] in order, so single and batched requests share one path.
async function callGemini(cfg, parts, gen = {}, free = false) {
  const model = cfg.model || 'gemini-3.5-flash-lite';
  const gp = parts.map((p) => (p.image ? { inline_data: { mime_type: 'image/jpeg', data: p.image.split(',')[1] } } : { text: p.text }));
  const data = await http(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: gp }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2, ...gen } }),
  }, free);
  const cand = data.candidates?.[0];
  if (!cand) throw new Error('Gemini returned no candidates' + (data.promptFeedback?.blockReason ? ` (${data.promptFeedback.blockReason})` : ''));
  return (cand.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
}

async function callOpenAI(cfg, parts, free = false) {
  const base = (cfg.baseUrl || 'https://api.x.ai/v1').replace(/\/+$/, '');
  const content = parts.map((p) => (p.image ? { type: 'image_url', image_url: { url: p.image } } : { type: 'text', text: p.text }));
  const body = { model: cfg.model, messages: [{ role: 'user', content }], response_format: { type: 'json_object' } };
  const send = (b) => http(`${base}/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` }, body: JSON.stringify(b),
  }, free);
  let data;
  try { data = await send(body); }
  catch (e) { // some endpoints/models reject response_format: retry once without it
    if (e.status === 400 && /response_format|json_object/i.test(e.message)) { delete body.response_format; data = await send(body); }
    else throw e;
  }
  const c = data.choices?.[0]?.message?.content;
  return Array.isArray(c) ? c.map((p) => p.text || '').join('') : c;
}

/* Mock provider. Test hooks: globalThis.__mockCalls (log of calls, written when a request is SENT) and globalThis.__mockConfig =
   { drop: [1-based indices left out of a batch answer], failBatch: true, status429: n (first n calls throw HTTP 429),
     status429On: [k, ...] (the k-th call, 1-based, throws 429), retryDelaySec: n (429 text/RetryInfo carries this delay), daily429: true }. */
let mockCount = 0, mockCallNo = 0;
const mockLog = (e) => (globalThis.__mockCalls ||= []).push({ ...e, ts: Date.now() });
const mockCfg = () => globalThis.__mockConfig || {};
function mock429(c) {
  const sec = c.retryDelaySec;
  const body = c.daily429
    ? { error: { code: 429, message: 'You exceeded your current quota (mock, daily).', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }
    : { error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, model: mock'
        + (sec != null ? ` Please retry in ${sec}s.` : ''), details: sec != null ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: `${Math.ceil(sec)}s` }] : [] } };
  return quotaError(429, JSON.stringify(body), null);
}
async function mockGate() {
  const c = mockCfg(), no = ++mockCallNo;
  await new Promise((r) => setTimeout(r, 700));
  if (c.status429 > 0) { c.status429--; throw mock429(c); }
  if ((c.status429On || []).includes(no) || c.daily429) throw mock429(c);
  mockCount++;
}
const MOCK_VALUES = [12, 40, 75];
function mockItem(i, tag) {
  const hi = MOCK_VALUES[i % 3];
  return {
    is_stamp: true, country: 'Sardinia', issue: `Victor Emmanuel II, embossed (MOCK ${tag})`, year: 1855 + (i % 5), face_value: `${5 * (i + 1)} c`,
    colour: ['Blue', 'Red', 'Green'][i % 3], design: 'Embossed head of Victor Emmanuel II in oval', catalogue_numbers: { michel: String(i + 1), sg: null, scott: null },
    condition: { state: 'unused', cancellation: 'none', centring: 'good', faults: 'none' },
    value_eur_low: Math.round(hi * 0.6), value_eur_high: hi, confidence: 0.9, reasoning: `Mock provider response #${mockCount} - not a real identification.`,
  };
}
const callMock = () => limiter.run(async () => {
  mockLog({ kind: 'single', n: 1 });
  await mockGate();
  return JSON.stringify({ ...mockItem(1, 'single'), value_eur_low: 25, value_eur_high: 40 });
}, { key: 'mock' });
const callMockBatch = (n) => limiter.run(async () => {
  mockLog({ kind: 'batch', n });
  await mockGate();
  const c = mockCfg();
  if (c.failBatch) throw new Error('mock batch failure');
  const drop = new Set(c.drop || []), items = [];
  for (let i = 0; i < n; i++) {
    await new Promise((r) => setTimeout(r, 15)); // small per-item delay
    if (!drop.has(i + 1)) items.push({ index: i + 1, ...mockItem(i, 'batch') });
  }
  return JSON.stringify(items);
}, { key: 'mock' });

/**
 * Identify a stamp image.
 * @param {object} settings full settings object (see settings.js)
 * @param {string|null} imageDataUrl JPEG data URL
 */
export async function identify(settings, imageDataUrl) {
  const raw = await runProvider(settings, [{ text: PROMPT }, ...(imageDataUrl ? [{ image: imageDataUrl }] : [])]);
  return normalizeResult(parseJsonLoose(raw));
}

/* ---------- batched identification ----------
 * Design decision (measured on the real Gemini API, gemini-3.5-flash-lite, 12 crops of real Sardinia stamps): ONE request with
 * several separately labelled images ("Stamp #1" text part before each image) plus a responseSchema returned all 12 items with
 * complete, correct fields (10.7 s, ~13.6k prompt tokens). A single numbered contact-sheet image was faster/cheaper but returned
 * wrong / degraded structure (missing fields). So: multi-image, not contact sheet. */

export const batchPrompt = (n) => PROMPT
  .replace(/The image is a photo crop of ONE postage stamp[^\n]*/,
    `You receive ${n} labelled photo crops, "Stamp #1" to "Stamp #${n}", each showing ONE postage stamp (it may sit on an album page or stock card, can be slightly rotated, imperforate or perforated, used or unused, with glare or shadows). Identify each stamp independently of the others, as precisely as you can.`)
  .replace(/Respond with STRICT JSON only[^\n]*\n\{/,
    `Respond with STRICT JSON only (no markdown, no commentary): a JSON array with exactly one object per stamp, all ${n} of them, in order, each using exactly this structure:\n{\n  "index": 1,`)
  + '\n- "index" is the number N of the label "Stamp #N" that precedes the image the object describes (1-based).';

const nul = (type, extra = {}) => ({ type, nullable: true, ...extra });
/** Gemini REST responseSchema for a batch answer: ARRAY of one object per stamp. */
export const BATCH_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      index: { type: 'INTEGER' }, is_stamp: { type: 'BOOLEAN' },
      country: nul('STRING'), issue: nul('STRING'), year: nul('INTEGER'), face_value: nul('STRING'), colour: nul('STRING'), design: nul('STRING'),
      catalogue_numbers: nul('OBJECT', { properties: { michel: nul('STRING'), sg: nul('STRING'), scott: nul('STRING') } }),
      condition: nul('OBJECT', { properties: { state: nul('STRING'), cancellation: nul('STRING'), centring: nul('STRING'), faults: nul('STRING') } }),
      value_eur_low: nul('NUMBER'), value_eur_high: nul('NUMBER'), confidence: { type: 'NUMBER' }, reasoning: { type: 'STRING' },
    },
    required: ['index', 'is_stamp', 'confidence', 'reasoning'],
  },
};

/** First balanced {...} or [...] in arbitrary text (string-aware), code fences stripped. Throws if none. */
export function parseJsonAny(text) {
  if (typeof text !== 'string') throw new Error('Empty response');
  const t = text.replace(/```(?:json)?/gi, '').trim();
  try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch { /* fall through */ }
  const a = t.indexOf('['), o = t.indexOf('{');
  const start = a < 0 ? o : o < 0 ? a : Math.min(a, o);
  if (start < 0) throw new Error('No JSON in response');
  const open = t[start], close = open === '[' ? ']' : '}';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return JSON.parse(t.slice(start, i + 1));
  }
  throw new Error('Unbalanced JSON in response');
}

/**
 * Parse a batch answer into an array of exactly n entries (index i = stamp #i+1): a normalized result, or null when the item is
 * missing or malformed. Accepts a bare array, {stamps|results|items:[...]}, or any object holding one array; items are mapped by
 * their 1-based "index" (positionally only if no item carries one). Never throws.
 */
export function parseBatchResponse(text, n) {
  const out = new Array(n).fill(null);
  let v;
  try { v = parseJsonAny(text); } catch { return out; }
  let arr = Array.isArray(v) ? v : v?.stamps ?? v?.results ?? v?.items ?? (v && typeof v === 'object' ? Object.values(v).find(Array.isArray) : null);
  if (!Array.isArray(arr)) arr = v && typeof v === 'object' && n === 1 && 'is_stamp' in v ? [v] : null; // single object answer to a 1-stamp batch
  if (!arr) return out;
  const idxOf = (it) => (it && typeof it === 'object' ? toNum(it.index ?? it.stamp ?? it.id) : null);
  const indexed = arr.some((it) => idxOf(it) !== null);
  arr.forEach((it, pos) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return;
    const idx = indexed ? idxOf(it) : pos + 1;
    if (!Number.isInteger(idx) || idx < 1 || idx > n || out[idx - 1]) return;
    if (!('is_stamp' in it) && !it.country && !it.issue && it.value_eur_low == null && it.value_eur_high == null) return; // malformed
    try { out[idx - 1] = normalizeResult(it); } catch { /* leave null */ }
  });
  return out;
}

/**
 * Identify several stamp crops in ONE request (multi-image, labelled "Stamp #i"). Same order as the input; entries the model
 * skipped or garbled are null (the caller retries those individually).
 * @param {string[]} imageDataUrls JPEG data URLs
 */
export async function identifyBatch(settings, imageDataUrls) {
  const n = imageDataUrls.length;
  if (!n) return [];
  const parts = [{ text: batchPrompt(n) }];
  imageDataUrls.forEach((u, i) => parts.push({ text: `Stamp #${i + 1}` }, { image: u }));
  return parseBatchResponse(await runProvider(settings, parts, { batch: n }), n);
}

function runProvider(settings, parts, opts = {}) {
  limiter.setMax(effectiveMax(settings)); // 'Max requests per minute' / 'Paid tier' apply to every path
  return dispatch(settings, parts, opts);
}
async function dispatch(settings, parts, { batch = 0, free = false } = {}) {
  switch (settings.provider) {
    case 'gemini':
      if (!settings.gemini.key) throw new Error('Set your Gemini API key in Settings');
      return callGemini(settings.gemini, parts, batch ? { responseSchema: BATCH_SCHEMA } : {}, free);
    case 'openai': {
      if (!settings.openai.key) throw new Error('Set your API key in Settings');
      const cfg = { ...settings.openai, key: settings.openai.keys?.[settings.openai.baseUrl] ?? settings.openai.key };
      if (batch) parts = [{ text: parts[0].text + '\nReturn a JSON object {"stamps": [ ...one object per stamp as described above... ]}.' }, ...parts.slice(1)];
      return callOpenAI(cfg, parts, free);
    }
    case 'mock': return batch ? callMockBatch(batch) : callMock();
    default: throw new Error('Unknown provider');
  }
}

/** Cheap text-only request to validate key / endpoint / model. */
export async function testConnection(settings) {
  if (settings.provider === 'mock') return 'Mock provider OK';
  const raw = await dispatch(settings, [{ text: 'Reply with the JSON object {"ok": true} and nothing else.' }], { free: true });
  const j = parseJsonLoose(raw);
  return j.ok ? 'Connection OK' : `Reply received: ${JSON.stringify(j).slice(0, 80)}`;
}
