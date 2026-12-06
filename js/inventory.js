// Inventory panel (list / search / sort / export / import) and the stamp detail sheet (result card + editor).
import { $, esc, toast, toNum, valueFor, fmtEur, fmtRange, uid, download } from './util.js';
import { dbPut, dbDelete, dbPutMany } from './db.js';
import { memory } from './memory.js';
import { settings } from './settings.js';

/** Build an inventory record from a normalized LLM result. */
export function makeRecord(result, thumb, hash, meta = {}) {
  const now = Date.now();
  return { id: uid(), created: now, updated: now, thumb, hash, notes: '', ...result, ...meta };
}

/* ---------------- list ---------------- */
const titleOf = (r) => [r.country || 'Unknown', r.issue].filter(Boolean).join(' · ') + (r.year ? ` (${r.year})` : '');

function filtered() {
  const q = $('#invSearch').value.trim().toLowerCase();
  let list = memory.list();
  if (q) {
    list = list.filter((r) => [r.country, r.issue, r.year, r.face_value, r.colour, r.design, r.condition, r.notes,
      r.catalogue_numbers?.michel, r.catalogue_numbers?.sg, r.catalogue_numbers?.scott].join(' ').toLowerCase().includes(q));
  }
  const sort = $('#invSort').value;
  const val = (r) => valueFor(r, 'high') ?? -1;
  list.sort(sort === 'value' ? (a, b) => val(b) - val(a) : sort === 'country' ? (a, b) => (a.country || '').localeCompare(b.country || '') || val(b) - val(a) : (a, b) => b.created - a.created);
  return list;
}

export function renderInventory() {
  const list = filtered(), all = memory.list();
  let lo = 0, hi = 0;
  for (const r of all) { lo += toNum(r.value_eur_low) ?? toNum(r.value_eur_high) ?? 0; hi += toNum(r.value_eur_high) ?? toNum(r.value_eur_low) ?? 0; }
  $('#invTotal').innerHTML = `<b>${all.length}</b> stamp${all.length === 1 ? '' : 's'} · estimated total <b>${fmtEur((lo + hi) / 2)}</b> (${fmtEur(lo)}–${fmtEur(hi)}) · AI estimates`;
  $('#invList').innerHTML = list.length ? list.map((r) => {
    const v = valueFor(r, settings.compare);
    return `<li data-id="${r.id}"><img src="${esc(r.thumbSm || r.thumb || '')}" alt="" loading="lazy" decoding="async"><div class="t"><b>${esc(titleOf(r))}</b>
      <span>${esc([r.face_value, r.colour, r.condition].filter(Boolean).join(' · '))}</span></div>
      <div class="v ${v !== null && v > settings.thresholdEur ? 'hi' : ''}">${esc(fmtRange(r))}</div></li>`;
  }).join('') : `<li class="empty">${all.length ? 'No matches.' : 'No stamps yet. Tap a box on the camera view to identify one.'}</li>`;
}

/* ---------------- export / import ---------------- */
const CSV_COLS = ['id', 'country', 'issue', 'year', 'face_value', 'colour', 'design', 'michel', 'sg', 'scott', 'condition',
  'value_eur_low', 'value_eur_high', 'confidence', 'notes', 'created', 'reasoning'];
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function exportCsv() {
  const rows = memory.list().map((r) => CSV_COLS.map((c) => csvCell(
    c === 'created' ? new Date(r.created).toISOString() : ['michel', 'sg', 'scott'].includes(c) ? r.catalogue_numbers?.[c] : r[c])).join(','));
  download('stamps.csv', '﻿' + [CSV_COLS.join(','), ...rows].join('\r\n'), 'text/csv');
}
const exportJson = () => download('stamps.json', JSON.stringify({ app: 'stamp-scanner', version: 1, exported: new Date().toISOString(), stamps: memory.list() }, null, 1), 'application/json');

async function importJson(file) {
  try {
    const data = JSON.parse(await file.text());
    const incoming = Array.isArray(data) ? data : data.stamps;
    if (!Array.isArray(incoming)) throw new Error('No "stamps" array found');
    const merged = [];
    for (const r of incoming) {
      if (!r || !r.id) continue;
      const cur = memory.byId(r.id);
      if (!cur || (r.updated || 0) >= (cur.updated || 0)) merged.push(r); // merge by id, newer wins
    }
    await dbPutMany(merged); merged.forEach((r) => memory.set(r));
    renderInventory(); toast(`Imported ${merged.length} of ${incoming.length} stamps`);
  } catch (e) { toast('Import failed: ' + e.message, 5000); }
}

/* ---------------- detail sheet ---------------- */
const FIELDS = [
  ['country', 'Country'], ['issue', 'Issue / series'], ['year', 'Year', 'pair'], ['face_value', 'Face value', 'pair'], ['colour', 'Colour'],
  ['design', 'Design'], ['michel', 'Michel', 'pair3'], ['sg', 'SG', 'pair3'], ['scott', 'Scott', 'pair3'],
  ['condition', 'Condition'], ['value_eur_low', 'Value low (EUR)', 'pair num'], ['value_eur_high', 'Value high (EUR)', 'pair num'], ['notes', 'My notes', 'area'],
];
let currentId = null, onSheetChange = () => {};

export function openSheet(id) {
  const r = memory.byId(id);
  if (!r) return;
  currentId = id;
  $('#sheetTitle').textContent = titleOf(r);
  $('#sheetThumb').src = r.thumb || '';
  const v = valueFor(r, settings.compare);
  $('#sheetValue').innerHTML = `${esc(fmtRange(r))}<small>est. value EUR · confidence ${r.confidence === null || r.confidence === undefined ? '?' : Math.round(r.confidence * 100) + '%'}</small>`;
  $('#sheetValue').style.color = v !== null && v > settings.thresholdEur ? 'var(--red)' : 'var(--green)';
  const val = (k) => (['michel', 'sg', 'scott'].includes(k) ? r.catalogue_numbers?.[k] : r[k]) ?? '';
  const html = []; let group = [];
  const flush = () => { if (group.length) { html.push(`<div class="pair">${group.join('')}</div>`); group = []; } };
  for (const [k, label, kind = ''] of FIELDS) {
    const inp = kind.includes('area') ? `<textarea name="${k}" rows="2">${esc(val(k))}</textarea>`
      : `<input name="${k}" value="${esc(val(k))}" ${kind.includes('num') ? 'inputmode="decimal"' : ''}>`;
    const cell = `<label>${label}${inp}</label>`;
    if (kind.includes('pair')) { group.push(cell); if (group.length === (kind.includes('pair3') ? 3 : 2)) flush(); } else { flush(); html.push(cell); }
  }
  flush();
  if (r.reasoning) html.push(`<label>AI reasoning<span class="reasoning">${esc(r.reasoning)}</span></label>`);
  $('#sheetForm').innerHTML = html.join('');
  $('#sheet').hidden = false;
}
export const closeSheet = () => { $('#sheet').hidden = true; currentId = null; };

async function saveSheet() {
  const r = memory.byId(currentId); if (!r) return;
  const f = new FormData($('#sheetForm')), g = (k) => (f.get(k) ?? '').toString().trim();
  Object.assign(r, {
    country: g('country'), issue: g('issue'), year: g('year'), face_value: g('face_value'), colour: g('colour'), design: g('design'),
    condition: g('condition'), notes: g('notes'), value_eur_low: toNum(g('value_eur_low')), value_eur_high: toNum(g('value_eur_high')),
    catalogue_numbers: { michel: g('michel') || null, sg: g('sg') || null, scott: g('scott') || null }, updated: Date.now(),
  });
  await dbPut(r); memory.set(r); closeSheet(); renderInventory(); onSheetChange(); toast('Saved');
}
async function deleteSheet() {
  if (!confirm('Delete this stamp from the inventory?')) return;
  await dbDelete(currentId); memory.remove(currentId); closeSheet(); renderInventory(); onSheetChange();
}

export function initInventoryUI({ onChange }) {
  onSheetChange = onChange;
  $('#invSearch').addEventListener('input', renderInventory);
  $('#invSort').addEventListener('change', renderInventory);
  $('#invList').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (li) openSheet(li.dataset.id); });
  $('#invMenuBtn').addEventListener('click', () => ($('#invMenu').hidden = !$('#invMenu').hidden));
  $('#exportCsv').addEventListener('click', () => { exportCsv(); $('#invMenu').hidden = true; });
  $('#exportJson').addEventListener('click', () => { exportJson(); $('#invMenu').hidden = true; });
  $('#importJson').addEventListener('click', () => { $('#importInput').click(); $('#invMenu').hidden = true; });
  $('#importInput').addEventListener('change', (e) => { if (e.target.files[0]) importJson(e.target.files[0]); e.target.value = ''; });
  $('#sheetSave').addEventListener('click', (e) => { e.preventDefault(); saveSheet(); });
  $('#sheetDelete').addEventListener('click', deleteSheet);
  $('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet' || e.target.closest('[data-close]')) closeSheet(); });
}
