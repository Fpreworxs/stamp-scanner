// Small shared helpers.
export const $ = (sel, root = document) => root.querySelector(sel);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Parse a number from loosely formatted input ("€1,200", "40", 12.5). Returns null if not numeric. */
export function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/[€\s]/g, '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.');
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/** The value used for red/green decisions: upper estimate or mid of the range. */
export function valueFor(rec, mode = 'high') {
  if (!rec) return null;
  const lo = toNum(rec.value_eur_low), hi = toNum(rec.value_eur_high);
  if (lo === null && hi === null) return null;
  const a = lo ?? hi, b = hi ?? lo;
  return mode === 'mid' ? (a + b) / 2 : Math.max(a, b);
}

export function fmtEur(n) {
  if (n === null || n === undefined) return '–';
  const d = n >= 100 ? 0 : n >= 10 ? 0 : 1;
  return '€' + n.toLocaleString('en', { maximumFractionDigits: d });
}
export function fmtRange(rec) {
  const lo = toNum(rec.value_eur_low), hi = toNum(rec.value_eur_high);
  if (lo === null && hi === null) return '–';
  if (lo === null || hi === null || lo === hi) return fmtEur(lo ?? hi);
  return `${fmtEur(lo)}–${fmtEur(hi)}`;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer;
export function toast(msg, ms = 3000) {
  (window.__toasts ||= []).push(msg); // test hook
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  if (ms > 0) toastTimer = setTimeout(() => (el.hidden = true), ms); // ms <= 0: persistent until the next toast
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function download(filename, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
