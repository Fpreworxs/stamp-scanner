// Draws tracked stamp boxes on the overlay canvas.
//   red thick      identified & value above threshold   (label: country year value range)
//   green thin     identified, below threshold          (short label)
//   yellow dashed  identification queued / in progress
//   grey thin      not (yet) identified
import { valueFor, fmtRange, fmtEur } from './util.js';

const COLORS = { red: '#ff3b30', green: '#34c759', yellow: '#ffd60a', grey: 'rgba(255,255,255,.7)' };

/** Visual style of a track; also exposed for tests via __stampDebug. */
export function styleFor(track, rec, cfg) {
  if (track.idState === 'running' || track.idState === 'queued') return { kind: 'busy', color: COLORS.yellow, width: 3, dash: [10, 7] };
  if (rec) {
    const v = valueFor(rec, cfg.compare);
    if (v !== null && v > cfg.thresholdEur) return { kind: 'valuable', color: COLORS.red, width: 6, dash: [] };
    return { kind: 'known', color: COLORS.green, width: 2.5, dash: [] };
  }
  return { kind: 'unknown', color: COLORS.grey, width: 2, dash: [] };
}

function labelFor(style, rec) {
  if (!rec) return '';
  const head = [rec.country, rec.year].filter(Boolean).join(' ');
  if (style.kind === 'valuable') return `${head} · ${fmtRange(rec)}`;
  return `${(rec.country || '?').slice(0, 14)} ${fmtEur(valueFor(rec, 'high'))}`;
}

export function drawOverlay(view, tracks, cfg, recordOf) {
  const { ctx, dpr } = view;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, view.w, view.h);
  ctx.lineJoin = 'round';
  ctx.font = '600 13px system-ui, sans-serif'; ctx.textBaseline = 'middle';
  for (const t of tracks) {
    const rec = recordOf(t);
    const st = styleFor(t, rec, cfg);
    const pts = t.quad.map((p) => view.toScreen(p[0], p[1]));
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath();
    ctx.setLineDash(st.dash);
    ctx.lineWidth = st.width + 2.5; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke(); // dark halo: visible on light pages too
    ctx.lineWidth = st.width; ctx.strokeStyle = st.color;
    if (st.kind === 'valuable') { ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 6; }
    ctx.stroke(); ctx.shadowBlur = 0; ctx.setLineDash([]);
    const text = t.notStamp ? 'not a stamp' : labelFor(st, rec);
    if (text) {
      const top = pts.reduce((a, b) => (b[1] < a[1] ? b : a));
      const tw = ctx.measureText(text).width + 12, x = Math.min(Math.max(2, top[0]), view.w - tw - 2);
      const y = top[1] - 14 < 12 ? top[1] + 16 : top[1] - 14;
      ctx.fillStyle = 'rgba(0,0,0,.72)'; ctx.fillRect(x, y - 10, tw, 20);
      ctx.fillStyle = st.kind === 'valuable' ? '#ff6b62' : st.color; ctx.fillText(text, x + 6, y);
    }
  }
}
