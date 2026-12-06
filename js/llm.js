// Vision-LLM identification: Gemini, OpenAI-compatible chat completions, and a mock provider.
import { toNum } from './util.js';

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

async function http(url, init, timeoutMs = 90000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const body = await res.text();
    if (!res.ok) {
      let msg = body.slice(0, 300);
      try { const j = JSON.parse(body); msg = j.error?.message || j.message || msg; } catch { /* keep raw */ }
      const err = new Error(`HTTP ${res.status}: ${msg}`); err.status = res.status; throw err;
    }
    return JSON.parse(body);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Request timed out');
    throw e;
  } finally { clearTimeout(timer); }
}

async function callGemini(cfg, prompt, imageDataUrl) {
  const model = cfg.model || 'gemini-3.5-flash-lite';
  const parts = [{ text: prompt }];
  if (imageDataUrl) parts.push({ inline_data: { mime_type: 'image/jpeg', data: imageDataUrl.split(',')[1] } });
  const data = await http(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } }),
  });
  const cand = data.candidates?.[0];
  if (!cand) throw new Error('Gemini returned no candidates' + (data.promptFeedback?.blockReason ? ` (${data.promptFeedback.blockReason})` : ''));
  return (cand.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
}

async function callOpenAI(cfg, prompt, imageDataUrl) {
  const base = (cfg.baseUrl || 'https://api.x.ai/v1').replace(/\/+$/, '');
  const content = [{ type: 'text', text: prompt }];
  if (imageDataUrl) content.push({ type: 'image_url', image_url: { url: imageDataUrl } });
  const body = { model: cfg.model, messages: [{ role: 'user', content }], response_format: { type: 'json_object' } };
  const send = (b) => http(`${base}/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` }, body: JSON.stringify(b),
  });
  let data;
  try { data = await send(body); }
  catch (e) { // some endpoints/models reject response_format: retry once without it
    if (e.status === 400 && /response_format|json_object/i.test(e.message)) { delete body.response_format; data = await send(body); }
    else throw e;
  }
  const c = data.choices?.[0]?.message?.content;
  return Array.isArray(c) ? c.map((p) => p.text || '').join('') : c;
}

let mockCount = 0;
async function callMock() {
  await new Promise((r) => setTimeout(r, 700));
  mockCount++;
  return JSON.stringify({
    is_stamp: true, country: 'Sardinia', issue: 'Victor Emmanuel II, embossed (MOCK)', year: 1855, face_value: '20 c',
    colour: 'Blue', design: 'Embossed head of Victor Emmanuel II in oval', catalogue_numbers: { michel: '8', sg: '10', scott: '9' },
    condition: { state: 'unused', cancellation: 'none', centring: 'good', faults: 'none' },
    value_eur_low: 25, value_eur_high: 40, confidence: 0.9, reasoning: `Mock provider response #${mockCount} - not a real identification.`,
  });
}

/**
 * Identify a stamp image.
 * @param {object} settings full settings object (see settings.js)
 * @param {string|null} imageDataUrl JPEG data URL
 */
export async function identify(settings, imageDataUrl) {
  const raw = await runProvider(settings, PROMPT, imageDataUrl);
  return normalizeResult(parseJsonLoose(raw));
}

async function runProvider(settings, prompt, imageDataUrl) {
  switch (settings.provider) {
    case 'gemini':
      if (!settings.gemini.key) throw new Error('Set your Gemini API key in Settings');
      return callGemini(settings.gemini, prompt, imageDataUrl);
    case 'openai':
      if (!settings.openai.key) throw new Error('Set your API key in Settings');
      return callOpenAI({ ...settings.openai, key: settings.openai.keys?.[settings.openai.baseUrl] ?? settings.openai.key }, prompt, imageDataUrl);
    case 'mock': return callMock();
    default: throw new Error('Unknown provider');
  }
}

/** Cheap text-only request to validate key / endpoint / model. */
export async function testConnection(settings) {
  if (settings.provider === 'mock') return 'Mock provider OK';
  const raw = await runProvider(settings, 'Reply with the JSON object {"ok": true} and nothing else.', null);
  const j = parseJsonLoose(raw);
  return j.ok ? 'Connection OK' : `Reply received: ${JSON.stringify(j).slice(0, 80)}`;
}
