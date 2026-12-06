// Perceptual hashing of stamp crops: 64-bit pHash (DCT of 32x32 gray) + 64-bit dHash,
// plus a rotation-invariant chroma signature used to separate same-design / different-colour issues.
// The *query* is hashed in all 4 right-angle rotations so an upside-down / sideways stamp still matches.
const N = 32;
const COS = Array.from({ length: 8 }, (_, u) =>
  Float32Array.from({ length: N }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N))));
const POP = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** Draw `canvas` onto 32x32 (two-step for decent anti-aliasing) and return gray + chroma. */
function sample(canvas) {
  let src = canvas;
  while (src.width > N * 4) { // halve repeatedly (cheap box filter via browser)
    const t = document.createElement('canvas');
    t.width = src.width >> 1; t.height = src.height >> 1;
    t.getContext('2d').drawImage(src, 0, 0, t.width, t.height);
    src = t;
  }
  const c = document.createElement('canvas'); c.width = c.height = N;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, N, N);
  const d = ctx.getImageData(0, 0, N, N).data;
  const gray = new Float32Array(N * N);
  let r1 = 0, g1 = 0, b1 = 0, r2 = 0, g2 = 0, b2 = 0, n2 = 0;
  for (let i = 0; i < N * N; i++) {
    const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    r1 += r; g1 += g; b1 += b;
    const x = i % N, y = (i / N) | 0;
    if (x >= 8 && x < 24 && y >= 8 && y < 24) { r2 += r; g2 += g; b2 += b; n2++; }
  }
  const chroma = (r, g, b) => { const s = r + g + b + 1e-6; return [r / s, g / s]; };
  return { gray, chroma: [...chroma(r1, g1, b1), ...chroma(r2, g2, b2)] };
}

const rot90 = (g) => { const o = new Float32Array(N * N); for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) o[y * N + x] = g[(N - 1 - x) * N + y]; return o; };

function bitsToHex(bits) {
  let s = '';
  for (let i = 0; i < 64; i += 4) s += (bits[i] * 8 + bits[i + 1] * 4 + bits[i + 2] * 2 + bits[i + 3]).toString(16);
  return s;
}

function pHash(gray) {
  // separable DCT-II, only the 8x8 low-frequency block
  const tmp = new Float32Array(8 * N); // [u][y]
  for (let u = 0; u < 8; u++) for (let y = 0; y < N; y++) {
    let s = 0; for (let x = 0; x < N; x++) s += gray[y * N + x] * COS[u][x];
    tmp[u * N + y] = s;
  }
  const f = new Float32Array(64);
  for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) {
    let s = 0; for (let y = 0; y < N; y++) s += tmp[u * N + y] * COS[v][y];
    f[v * 8 + u] = s;
  }
  const sorted = Array.from(f).slice(1).sort((a, b) => a - b);
  const med = (sorted[30] + sorted[31]) / 2;
  return bitsToHex(Array.from(f, (c, i) => (i > 0 && c > med ? 1 : 0)));
}

function dHash(gray) {
  // area-average 32x32 -> 9 wide x 8 high, then compare horizontal neighbours
  const W = 9, H = 8, g = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const x0 = Math.floor((i * N) / W), x1 = Math.ceil(((i + 1) * N) / W);
    const y0 = Math.floor((j * N) / H), y1 = Math.ceil(((j + 1) * N) / H);
    let s = 0, c = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += gray[y * N + x]; c++; }
    g[j * W + i] = s / c;
  }
  const bits = [];
  for (let j = 0; j < H; j++) for (let i = 0; i < 8; i++) bits.push(g[j * W + i] > g[j * W + i + 1] ? 1 : 0);
  return bitsToHex(bits);
}

/** @returns {{p:string,d:string,c:number[]}[]} hashes for rotations 0, 90, 180, 270 (index 0 is the canonical/stored one) */
export function computeHashes(canvas) {
  const { gray, chroma } = sample(canvas);
  const out = []; let g = gray;
  for (let r = 0; r < 4; r++) { out.push({ p: pHash(g), d: dHash(g), c: chroma }); g = rot90(g); }
  return out;
}

export function hamming(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += POP[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
  return s;
}

/** Combined distance 0..64 = mean of pHash and dHash Hamming distances. */
export const hashDistance = (a, b) => (hamming(a.p, b.p) + hamming(a.d, b.d)) / 2;
export const chromaDistance = (a, b) => Math.max(...a.c.map((v, i) => Math.abs(v - b.c[i])));
