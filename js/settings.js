// Settings store (localStorage only) + settings panel UI.
import { $, toast } from './util.js';
import { testConnection } from './llm.js';

const KEY = 'stampscanner.settings.v1';
export const DEFAULTS = {
  provider: 'gemini',
  gemini: { key: '', model: 'gemini-3.5-flash-lite' },
  // `keys` remembers one API key per base URL so switching presets does not mix keys up
  openai: { baseUrl: 'https://api.x.ai/v1', model: 'grok-4', key: '', keys: {} },
  thresholdEur: 25,
  compare: 'high', // 'high' (upper estimate) | 'mid'
  hashDist: 10,    // recognition-memory max combined Hamming distance (0..64)
  autoId: false,
  maxRpm: 12,          // client-side request budget per minute (Gemini free tier: 15)
  paidTier: false,     // lifts the budget to 300 requests/min
  sharpCapture: true,  // best-of-3 frames + full-resolution still for identification crops
  videoRes: 'auto',    // 'auto' (highest keeping >=15 fps) | '720p' | '1080p' | 'max'; stills use ImageCapture
};
const PRESET_URLS = { xai: 'https://api.x.ai/v1', openai: 'https://api.openai.com/v1', openrouter: 'https://openrouter.ai/api/v1' };

function merge(base, over) {
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], over[k]) : over[k];
  return out;
}
export const settings = merge(structuredClone(DEFAULTS), JSON.parse(localStorage.getItem(KEY) || '{}'));
export const saveSettings = () => localStorage.setItem(KEY, JSON.stringify(settings));
// Migrate video resolution: '4k' became 'max'; the old default '1080p' (never a deliberate choice) became 'auto'.
if (settings.videoRes === '4k') settings.videoRes = 'max';
if (!settings.resMigrated) { if (settings.videoRes === '1080p') settings.videoRes = 'auto'; settings.resMigrated = true; saveSettings(); }
// Migrate models Google no longer offers to new keys.
if (['gemini-2.5-flash', 'gemini-2.5-flash-lite', ''].includes(settings.gemini.model)) { settings.gemini.model = DEFAULTS.gemini.model; saveSettings(); }

/** Wire up the settings form. `onChange` is called after every edit. */
export function initSettingsUI(onChange = () => {}) {
  const s = settings;
  const el = (id) => $('#' + id);
  const showProvider = () => document.querySelectorAll('[data-provider]').forEach((d) => (d.hidden = d.dataset.provider !== s.provider));
  const syncPreset = () => {
    const match = [...el('setPreset').options].find((o) => {
      const [name, model] = o.value.split('|');
      return PRESET_URLS[name] === s.openai.baseUrl && model === s.openai.model;
    });
    el('setPreset').value = match ? match.value : 'custom|';
  };
  const fill = () => {
    el('setProvider').value = s.provider;
    el('setGeminiKey').value = s.gemini.key; el('setGeminiModel').value = s.gemini.model;
    el('setBaseUrl').value = s.openai.baseUrl; el('setModel').value = s.openai.model; el('setOpenaiKey').value = s.openai.key;
    el('setVideoRes').value = s.videoRes; el('setSharp').checked = s.sharpCapture;
    el('setThreshold').value = s.thresholdEur; el('setCompare').value = s.compare; el('setHashDist').value = s.hashDist;
    el('setMaxRpm').value = s.maxRpm; el('setPaid').checked = s.paidTier; el('setMaxRpm').disabled = s.paidTier;
    showProvider(); syncPreset();
  };
  const commit = () => { saveSettings(); onChange(); };
  const on = (id, fn) => el(id).addEventListener('input', () => { fn(el(id).value); commit(); });

  on('setProvider', (v) => { s.provider = v; showProvider(); });
  on('setGeminiKey', (v) => (s.gemini.key = v.trim()));
  on('setGeminiModel', (v) => (s.gemini.model = v.trim()));
  on('setBaseUrl', (v) => { s.openai.baseUrl = v.trim(); s.openai.key = s.openai.keys[s.openai.baseUrl] || ''; el('setOpenaiKey').value = s.openai.key; syncPreset(); });
  on('setModel', (v) => { s.openai.model = v.trim(); syncPreset(); });
  on('setOpenaiKey', (v) => { s.openai.key = v.trim(); s.openai.keys[s.openai.baseUrl] = s.openai.key; });
  on('setThreshold', (v) => (s.thresholdEur = Math.max(0, parseFloat(v) || 0)));
  on('setVideoRes', (v) => (s.videoRes = v));
  el('setSharp').addEventListener('change', () => { s.sharpCapture = el('setSharp').checked; commit(); });
  on('setMaxRpm', (v) => (s.maxRpm = Math.min(300, Math.max(1, parseInt(v, 10) || DEFAULTS.maxRpm))));
  el('setPaid').addEventListener('change', () => { s.paidTier = el('setPaid').checked; el('setMaxRpm').disabled = s.paidTier; commit(); });
  on('setCompare', (v) => (s.compare = v));
  on('setHashDist', (v) => (s.hashDist = Math.min(32, Math.max(0, parseInt(v, 10) || 0))));
  el('setPreset').addEventListener('change', () => {
    const [name, model] = el('setPreset').value.split('|');
    if (name === 'custom') return;
    s.openai.baseUrl = PRESET_URLS[name]; s.openai.model = model;
    s.openai.key = s.openai.keys[s.openai.baseUrl] || '';
    fill(); commit();
  });
  el('btnTest').addEventListener('click', async () => {
    const out = el('testResult'); out.textContent = 'Testing…';
    try { out.textContent = '✅ ' + await testConnection(s); } catch (e) { out.textContent = '❌ ' + e.message; }
  });
  el('btnClearData').addEventListener('click', () => {
    if (!confirm('Remove all saved settings and API keys from this browser? (Inventory is kept.)')) return;
    localStorage.removeItem(KEY);
    Object.assign(s, structuredClone(DEFAULTS)); fill(); commit(); toast('Settings cleared');
  });
  fill();
  return { fill };
}
