// Tablia : reconstruction de tableaux à partir d'une image.
// Tout se passe dans le navigateur : préparation de l'image, détection des
// traits du tableau, puis regroupement des mots lus en lignes et colonnes.

/* ---------- Préparation de l'image ---------- */

export function toGray(ctx, W, H) {
  const d = ctx.getImageData(0, 0, W, H).data;
  const g = new Uint8ClampedArray(W * H);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) {
    // pixels transparents = fond blanc
    const a = d[i + 3] / 255;
    g[j] = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) * a + 255 * (1 - a);
  }
  return g;
}

// Seuillage adaptatif (méthode de Bradley) : résiste aux ombres et aux
// fonds colorés des photos prises au téléphone.
export function binarize(gray, W, H, t = 0.15) {
  const s = Math.max(16, Math.round(W / 24)), h = s >> 1;
  const integ = new Uint32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += gray[y * W + x];
      integ[(y + 1) * (W + 1) + x + 1] = integ[y * (W + 1) + x + 1] + row;
    }
  }
  const bin = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - h), y1 = Math.min(H - 1, y + h);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - h), x1 = Math.min(W - 1, x + h);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum = integ[(y1 + 1) * (W + 1) + x1 + 1] - integ[y0 * (W + 1) + x1 + 1]
                - integ[(y1 + 1) * (W + 1) + x0] + integ[y0 * (W + 1) + x0];
      const v = gray[y * W + x];
      if (v * count < sum * (1 - t) && v < 225) bin[y * W + x] = 1;
    }
  }
  return bin;
}

// Angle d'inclinaison (en radians) qui aligne le mieux les lignes de texte.
export function estimateSkew(bin, W, H) {
  const pts = [];
  const step = Math.max(1, Math.round(Math.sqrt((W * H) / 400000)));
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) if (bin[y * W + x]) pts.push(x, y);
  if (pts.length < 200) return 0;
  const bins = new Float64Array(H + W + 10);
  const score = deg => {
    const a = Math.tan(deg * Math.PI / 180);
    bins.fill(0);
    for (let i = 0; i < pts.length; i += 2) {
      const b = Math.round((pts[i + 1] - pts[i] * a) / 2) + (W >> 1);
      if (b >= 0 && b < bins.length) bins[b]++;
    }
    let s = 0;
    for (let i = 0; i < bins.length; i++) s += bins[i] * bins[i];
    return s;
  };
  let best = 0, bs = score(0);
  for (let d = -6; d <= 6.001; d += 0.25) { const s = score(d); if (s > bs) { bs = s; best = d; } }
  let fine = best;
  for (let d = best - 0.25; d <= best + 0.25; d += 0.05) { const s = score(d); if (s > bs) { bs = s; fine = d; } }
  return fine * Math.PI / 180;
}

export function rotateCanvas(src, angle) {
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(-angle);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

/* ---------- Traits du tableau ---------- */

function segments(bin, W, H, horizontal, minLen, gap) {
  const out = [];
  const A = horizontal ? H : W, B = horizontal ? W : H;
  for (let a = 0; a < A; a++) {
    let start = -1, last = -1;
    for (let b = 0; b <= B; b++) {
      const dark = b < B && (horizontal ? bin[a * W + b] : bin[b * W + a]);
      if (dark) { if (start < 0) start = b; last = b; }
      else if (start >= 0 && (b - last > gap || b === B)) {
        if (last - start + 1 >= minLen) out.push({ a, b0: start, b1: last });
        start = -1;
      }
    }
  }
  return out;
}

function mergeSegments(segs, maxThick) {
  const lines = [];
  let active = [];
  for (const s of segs) {
    active = active.filter(l => l.a1 >= s.a - 2);
    let hit = null;
    for (const l of active) {
      const ov = Math.min(l.b1, s.b1) - Math.max(l.b0, s.b0);
      if (ov > 0.5 * Math.min(l.b1 - l.b0, s.b1 - s.b0)) { hit = l; break; }
    }
    if (hit) { hit.a1 = s.a; hit.b0 = Math.min(hit.b0, s.b0); hit.b1 = Math.max(hit.b1, s.b1); }
    else { const l = { a0: s.a, a1: s.a, b0: s.b0, b1: s.b1 }; lines.push(l); active.push(l); }
  }
  return lines.filter(l => l.a1 - l.a0 + 1 <= maxThick);
}

// Un vrai trait est plein et entouré de blanc ; une lettre en gras ne l'est pas.
function isRule(bin, W, H, l, horiz) {
  const len = horiz ? l.x1 - l.x0 + 1 : l.y1 - l.y0 + 1;
  const at = (a, b) => (horiz ? (a >= 0 && a < H ? bin[a * W + b] : 0) : (a >= 0 && a < W ? bin[b * W + a] : 0));
  const ratio = a => { let n = 0; const b0 = horiz ? l.x0 : l.y0; for (let i = 0; i < len; i++) n += at(a, b0 + i); return n / len; };
  const a0 = horiz ? l.y0 : l.x0, a1 = horiz ? l.y1 : l.x1, mid = Math.round((a0 + a1) / 2);
  let fill = 0;
  for (let a = a0; a <= a1; a++) fill = Math.max(fill, ratio(a));
  if (fill < 0.8) return false;
  const off = 3;
  return ratio(a0 - off) < 0.35 && ratio(a1 + off) < 0.35 && mid >= 0;
}

export function detectLines(bin, W, H) {
  const gap = Math.max(1, Math.round(W / 1500));
  const maxThick = Math.max(6, Math.round(W / 150));
  const hl = mergeSegments(segments(bin, W, H, true, Math.max(50, Math.round(W * 0.04)), gap), maxThick)
    .filter(l => isRule(bin, W, H, { x0: l.b0, x1: l.b1, y0: l.a0, y1: l.a1 }, true))
    .map(l => ({ x0: l.b0, x1: l.b1, y0: l.a0, y1: l.a1, y: (l.a0 + l.a1) / 2 }));
  // Hauteur minimale d'un trait vertical : plus grande qu'une lettre.
  const ys = hl.map(l => l.y).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < ys.length; i++) if (ys[i] - ys[i - 1] > 12) gaps.push(ys[i] - ys[i - 1]);
  gaps.sort((a, b) => a - b);
  const floor = Math.max(25, Math.round(W * 0.012));
  const minV = gaps.length >= 2 ? Math.max(floor, Math.round(gaps[0] * 0.6)) : Math.max(40, Math.round(H * 0.04));
  const vl = mergeSegments(segments(bin, W, H, false, minV, gap), maxThick)
    .filter(l => isRule(bin, W, H, { y0: l.b0, y1: l.b1, x0: l.a0, x1: l.a1 }, false))
    .map(l => ({ y0: l.b0, y1: l.b1, x0: l.a0, x1: l.a1, x: (l.a0 + l.a1) / 2 }));
  return { h: hl, v: vl };
}

// Image noir et blanc propre pour l'OCR : sans les traits du tableau et
// sans les petites taches (poussière, grain du scan, bruit JPEG).
export function cleanForOcr(bin, W, H, lines) {
  const b = bin.slice();
  for (const l of lines.h) for (let y = Math.max(0, l.y0 - 2); y <= Math.min(H - 1, l.y1 + 2); y++) b.fill(0, y * W + Math.max(0, l.x0 - 1), y * W + Math.min(W, l.x1 + 2));
  for (const l of lines.v) for (let y = Math.max(0, l.y0 - 1); y <= Math.min(H - 1, l.y1 + 1); y++) b.fill(0, y * W + Math.max(0, l.x0 - 2), y * W + Math.min(W, l.x1 + 3));
  // Petites taches isolées = bruit. Une petite tache proche d'une lettre
  // (virgule, point, accent) est conservée.
  const minArea = Math.max(10, Math.round((W / 1000) ** 2 * 6));
  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  const big = new Uint8Array(W * H);
  const small = [];
  for (let i = 0; i < b.length; i++) {
    if (!b[i] || seen[i]) continue;
    let sp = 0;
    const pix = [];
    stack[sp++] = i; seen[i] = 1;
    while (sp) {
      const k = stack[--sp];
      pix.push(k);
      const x = k % W, up = k >= W, dn = k < b.length - W, lf = x > 0, rt = x < W - 1;
      const push = j => { if (b[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; } };
      if (up) { push(k - W); if (lf) push(k - W - 1); if (rt) push(k - W + 1); }
      if (dn) { push(k + W); if (lf) push(k + W - 1); if (rt) push(k + W + 1); }
      if (lf) push(k - 1);
      if (rt) push(k + 1);
    }
    if (pix.length >= minArea * 2) for (const k of pix) big[k] = 1;
    else if (pix.length < minArea) small.push(pix);
  }
  const integ = new Uint32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) { row += big[y * W + x]; integ[(y + 1) * (W + 1) + x + 1] = integ[y * (W + 1) + x + 1] + row; }
  }
  const r = Math.max(6, Math.round(W / 160));
  for (const pix of small) {
    let x0 = W, x1 = 0, y0 = H, y1 = 0;
    for (const k of pix) { const x = k % W, y = (k - x) / W; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    let near = 0;
    if (pix.length > 2) {
      const X0 = Math.max(0, x0 - r), X1 = Math.min(W - 1, x1 + r), Y0 = Math.max(0, y0 - r), Y1 = Math.min(H - 1, y1 + r);
      near = integ[(Y1 + 1) * (W + 1) + X1 + 1] - integ[Y0 * (W + 1) + X1 + 1] - integ[(Y1 + 1) * (W + 1) + X0] + integ[Y0 * (W + 1) + X0];
    }
    if (!near) for (const k of pix) b[k] = 0;
  }
  return b;
}

// Niveaux de gris « aplatis » : l'ombre et la couleur du fond disparaissent,
// les traits et les taches retirés de bin deviennent blancs.
export function flatToCanvas(gray, bin, clean, W, H) {
  const s = Math.max(16, Math.round(W / 24)), h = s >> 1;
  const integ = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) { row += gray[y * W + x]; integ[(y + 1) * (W + 1) + x + 1] = integ[y * (W + 1) + x + 1] + row; }
  }
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - h), y1 = Math.min(H - 1, y + h);
    for (let x = 0; x < W; x++) {
      const i = y * W + x, j = i * 4;
      let v;
      if (bin[i] && !clean[i]) v = 255;
      else {
        const x0 = Math.max(0, x - h), x1 = Math.min(W - 1, x + h);
        const mean = (integ[(y1 + 1) * (W + 1) + x1 + 1] - integ[y0 * (W + 1) + x1 + 1] - integ[(y1 + 1) * (W + 1) + x0] + integ[y0 * (W + 1) + x0]) / ((x1 - x0 + 1) * (y1 - y0 + 1));
        v = Math.min(255, (255 * gray[i]) / Math.max(1, mean * 1.05));
        if (!clean[i] && v > 160) v = 255;
      }
      img.data[j] = img.data[j + 1] = img.data[j + 2] = v; img.data[j + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Regroupe les traits qui se croisent : chaque groupe est un tableau quadrillé.
function gridComponents(lines) {
  const all = [...lines.h.map(l => ({ ...l, k: 'h' })), ...lines.v.map(l => ({ ...l, k: 'v' }))];
  const p = all.map((_, i) => i);
  const find = i => (p[i] === i ? i : (p[i] = find(p[i])));
  const tol = 8;
  for (let i = 0; i < all.length; i++) {
    if (all[i].k !== 'h') continue;
    const h = all[i];
    for (let j = 0; j < all.length; j++) {
      if (all[j].k !== 'v') continue;
      const v = all[j];
      if (v.x >= h.x0 - tol && v.x <= h.x1 + tol && h.y >= v.y0 - tol && h.y <= v.y1 + tol) p[find(i)] = find(j);
    }
  }
  const groups = new Map();
  all.forEach((l, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(l); });
  const comps = [];
  for (const g of groups.values()) {
    const h = g.filter(l => l.k === 'h'), v = g.filter(l => l.k === 'v');
    if (h.length < 2 || v.length < 2) continue;
    const x0 = Math.min(...g.map(l => l.x0)), x1 = Math.max(...g.map(l => l.x1));
    const y0 = Math.min(...g.map(l => l.y0)), y1 = Math.max(...g.map(l => l.y1));
    if (x1 - x0 < 60 || y1 - y0 < 30) continue;
    comps.push({ h, v, x0, x1, y0, y1 });
  }
  return comps.sort((a, b) => a.y0 - b.y0);
}

function cluster1d(vals, tol) {
  vals = [...vals].sort((a, b) => a - b);
  const out = [];
  let grp = [];
  for (const v of vals) {
    if (grp.length && v - grp[grp.length - 1] > tol) { out.push(grp.reduce((s, x) => s + x, 0) / grp.length); grp = []; }
    grp.push(v);
  }
  if (grp.length) out.push(grp.reduce((s, x) => s + x, 0) / grp.length);
  return out;
}

/* ---------- Mots → tableau ---------- */

const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

function joinWords(words, h) {
  // ordre de lecture : par ligne, puis de gauche à droite
  const ws = [...words].sort((a, b) => a.yc - b.yc);
  const lines = [];
  for (const w of ws) {
    const l = lines.find(L => Math.abs(L.yc - w.yc) < 0.5 * h);
    if (l) l.w.push(w); else lines.push({ yc: w.yc, w: [w] });
  }
  return lines.map(l => l.w.sort((a, b) => a.x0 - b.x0).map(w => w.text).join(' ')).join(' ');
}

function emptyTable(nr, nc) {
  return {
    rows: Array.from({ length: nr }, () => Array(nc).fill('')),
    conf: Array.from({ length: nr }, () => Array(nc).fill(100)),
    merges: [], bold: [], kind: 'text'
  };
}

// Y a-t-il un trait à la position pos, entre a0 et a1 ?
function hasRule(list, pos, a0, a1, horiz, tol) {
  const m = (a1 - a0) * 0.2, lo = a0 + m, hi = a1 - m;
  let cov = 0;
  for (const l of list) {
    const c = horiz ? l.y : l.x;
    if (Math.abs(c - pos) > tol) continue;
    const s0 = horiz ? l.x0 : l.y0, s1 = horiz ? l.x1 : l.y1;
    cov += Math.max(0, Math.min(hi, s1) - Math.max(lo, s0));
  }
  return cov >= 0.6 * (hi - lo);
}

function gridTable(comp, words, h) {
  const tol = Math.max(6, h * 0.4);
  let ys = cluster1d(comp.h.map(l => l.y), tol);
  let xs = cluster1d(comp.v.map(l => l.x), tol);
  // bords extérieurs absents : on prend l'étendue des traits
  if (ys[0] - comp.y0 > tol) ys.unshift(comp.y0);
  if (comp.y1 - ys[ys.length - 1] > tol) ys.push(comp.y1);
  if (xs[0] - comp.x0 > tol) xs.unshift(comp.x0);
  if (comp.x1 - xs[xs.length - 1] > tol) xs.push(comp.x1);
  const nr = ys.length - 1, nc = xs.length - 1;
  if (nr < 1 || nc < 1) return null;

  const covered = (list, pos, a0, a1, horiz) => hasRule(list, pos, a0, a1, horiz, tol);
  const mergedRight = [], mergedDown = [];
  for (let r = 0; r < nr; r++) {
    mergedRight.push([]); mergedDown.push([]);
    for (let c = 0; c < nc; c++) {
      mergedRight[r][c] = c < nc - 1 && !covered(comp.v, xs[c + 1], ys[r], ys[r + 1], false);
      mergedDown[r][c] = r < nr - 1 && !covered(comp.h, ys[r + 1], xs[c], xs[c + 1], true);
    }
  }
  // cellules fusionnées → rectangles
  const owner = Array.from({ length: nr }, () => Array(nc).fill(null));
  const merges = [];
  for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) {
    if (owner[r][c]) continue;
    let c1 = c;
    while (c1 < nc - 1 && mergedRight[r][c1] && !owner[r][c1 + 1]) c1++;
    let r1 = r;
    const rowOk = rr => {
      for (let k = c; k <= c1; k++) if (owner[rr][k] || !mergedDown[rr - 1][k]) return false;
      for (let k = c; k < c1; k++) if (!mergedRight[rr][k]) return false;
      return true;
    };
    while (r1 < nr - 1 && rowOk(r1 + 1)) r1++;
    const m = { r0: r, c0: c, r1, c1 };
    for (let i = r; i <= r1; i++) for (let k = c; k <= c1; k++) owner[i][k] = m;
    if (r1 > r || c1 > c) merges.push(m);
  }
  const t = emptyTable(nr, nc);
  t.kind = 'grid';
  t.merges = merges;
  const bucket = Array.from({ length: nr }, () => Array.from({ length: nc }, () => []));
  const find = (arr, v) => { for (let i = 0; i < arr.length - 1; i++) if (v < arr[i + 1]) return i; return arr.length - 2; };
  for (const w of words) {
    const r = find(ys, w.yc), c = find(xs, w.xc);
    const m = owner[r][c];
    bucket[m.r0][m.c0].push(w);
  }
  for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) {
    const b = bucket[r][c];
    if (!b.length) continue;
    t.rows[r][c] = joinWords(b, h);
    t.conf[r][c] = Math.min(...b.map(w => w.conf));
  }
  // en-tête sur deux niveaux (ex. « Trimestre 1 » au-dessus de « Maths ») : les deux lignes sont des en-têtes
  t.bold = merges.some(m => m.r0 === 0 && m.r1 === 0 && m.c1 > m.c0) && nr > 2 ? [0, 1] : [0];
  t.box = { x0: comp.x0, y0: comp.y0, x1: comp.x1, y1: comp.y1, xs, ys };
  return t;
}

function textTable(words, h, vLines) {
  if (!words.length) return null;
  // 1. lignes
  const ws = [...words].sort((a, b) => a.yc - b.yc);
  const rows = [];
  for (const w of ws) {
    const r = rows[rows.length - 1];
    if (r && w.yc - r.yc < 0.55 * h) { r.w.push(w); r.yc = r.w.reduce((s, x) => s + x.yc, 0) / r.w.length; }
    else rows.push({ yc: w.yc, w: [w] });
  }
  // 2. groupes de mots (une expression = une cellule)
  for (const r of rows) {
    r.w.sort((a, b) => a.x0 - b.x0);
    r.p = [];
    for (const w of r.w) {
      const p = r.p[r.p.length - 1];
      const sep = vLines.some(v => v.x > (p ? p.x1 : 0) && v.x < w.x0 && w.yc > v.y0 && w.yc < v.y1);
      if (p && !sep && w.x0 - p.x1 < 0.65 * Math.max(h * 0.8, w.y1 - w.y0, p.hh)) { p.w.push(w); p.x1 = Math.max(p.x1, w.x1); p.hh = Math.max(p.hh, w.y1 - w.y0); }
      else r.p.push({ x0: w.x0, x1: w.x1, hh: w.y1 - w.y0, w: [w] });
    }
  }
  // 3. colonnes : les couloirs verticaux vides que partagent les lignes du tableau
  const multi = rows.filter(r => r.p.length >= 2);
  const minX = Math.min(...words.map(w => w.x0)), maxX = Math.max(...words.map(w => w.x1));
  let seps = [];
  if (multi.length) {
    const W = Math.ceil(maxX - minX) + 2;
    const cov = new Uint16Array(W);
    for (const r of multi) for (const p of r.p) for (let x = Math.floor(p.x0 - minX); x <= Math.ceil(p.x1 - minX); x++) cov[x]++;
    const allow = multi.length >= 3 ? Math.max(1, Math.floor(multi.length * 0.15)) : 0;
    const minGap = Math.max(3, h * 0.35);
    let s = -1;
    for (let x = 0; x <= W; x++) {
      const free = x < W && cov[x] <= allow;
      if (free && s < 0) s = x;
      if (!free && s >= 0) {
        if (x - s >= minGap && s > 0 && x < W) {
          seps.push(minX + (s + x) / 2);
        }
        s = -1;
      }
    }
  }
  for (const v of vLines) if (v.x > minX && v.x < maxX) seps.push(v.x);
  seps = cluster1d(seps, h * 0.5);
  const nc = seps.length + 1;
  const colOf = p => {
    // colonne qui recouvre le plus le groupe de mots
    let best = 0, bv = -Infinity;
    const bounds = [-Infinity, ...seps, Infinity];
    for (let c = 0; c < nc; c++) {
      const ov = Math.min(p.x1, bounds[c + 1]) - Math.max(p.x0, bounds[c]);
      if (ov > bv) { bv = ov; best = c; }
    }
    return best;
  };
  const t = emptyTable(rows.length, nc);
  rows.forEach((r, i) => {
    const cells = Array.from({ length: nc }, () => []);
    for (const p of r.p) cells[colOf(p)].push(...p.w);
    cells.forEach((b, c) => {
      if (!b.length) return;
      t.rows[i][c] = b.sort((x, y) => x.x0 - y.x0).map(w => w.text).join(' ');
      t.conf[i][c] = Math.min(...b.map(w => w.conf));
    });
  });
  const firstMulti = rows.findIndex(r => r.p.length >= 2);
  t.bold = firstMulti >= 0 ? [firstMulti] : [];
  t.box = { x0: minX, y0: Math.min(...words.map(w => w.y0)), x1: maxX, y1: Math.max(...words.map(w => w.y1)), xs: [minX, ...seps, maxX], ys: [] };
  return t;
}

// Retire les lignes et colonnes entièrement vides.
export function compact(t) {
  const nr = t.rows.length, nc = t.rows[0]?.length || 0;
  const keepR = [], keepC = [];
  for (let r = 0; r < nr; r++) if (t.rows[r].some(v => v !== '')) keepR.push(r);
  for (let c = 0; c < nc; c++) if (t.rows.some(row => row[c] !== '')) keepC.push(c);
  const mapR = new Map(keepR.map((r, i) => [r, i])), mapC = new Map(keepC.map((c, i) => [c, i]));
  const merges = [];
  for (const m of t.merges) {
    const rs = keepR.filter(r => r >= m.r0 && r <= m.r1), cs = keepC.filter(c => c >= m.c0 && c <= m.c1);
    if (!rs.length || !cs.length || !mapR.has(m.r0) || !mapC.has(m.c0)) continue;
    const n = { r0: mapR.get(rs[0]), r1: mapR.get(rs[rs.length - 1]), c0: mapC.get(cs[0]), c1: mapC.get(cs[cs.length - 1]) };
    if (n.r1 > n.r0 || n.c1 > n.c0) merges.push(n);
  }
  return {
    ...t,
    rows: keepR.map(r => keepC.map(c => t.rows[r][c])),
    conf: keepR.map(r => keepC.map(c => t.conf[r][c])),
    merges,
    bold: t.bold.filter(r => mapR.has(r)).map(r => mapR.get(r))
  };
}

// Cases des quadrillages, pour relire celles où l'OCR n'a rien trouvé.
export function gridCells(lines) {
  const cells = [];
  for (const comp of gridComponents(lines)) {
    const ys = cluster1d(comp.h.map(l => l.y), 8), xs = cluster1d(comp.v.map(l => l.x), 8);
    for (let r = 0; r < ys.length - 1; r++) for (let c = 0; c < xs.length - 1; c++) {
      // seulement les cases fermées par quatre traits (pas les cellules fusionnées)
      const closed = hasRule(comp.v, xs[c], ys[r], ys[r + 1], false, 8) && hasRule(comp.v, xs[c + 1], ys[r], ys[r + 1], false, 8)
        && hasRule(comp.h, ys[r], xs[c], xs[c + 1], true, 8) && hasRule(comp.h, ys[r + 1], xs[c], xs[c + 1], true, 8);
      if (closed) cells.push({ x0: xs[c], x1: xs[c + 1], y0: ys[r], y1: ys[r + 1] });
    }
  }
  return cells;
}

// Assemble les mots d'une page : tableaux quadrillés + texte autour.
export function buildPage(rawWords, lines) {
  const words = rawWords
    .filter(w => w.text && w.text.trim())
    .filter(w => w.conf >= 15 && !(w.conf < 50 && !/[\p{L}\p{N}]{2,}|\p{N}[.,]\p{N}|^\p{N}$/u.test(w.text)))
    .filter(w => !(/^[|\[\]{}_—–~`'"!:;,.\\/]+$/.test(w.text.trim()) && w.conf < 70))
    .map(w => ({ ...w, text: w.text.trim(), xc: (w.x0 + w.x1) / 2, yc: (w.y0 + w.y1) / 2 }));
  const h = median(words.map(w => w.y1 - w.y0)) || 20;
  const comps = gridComponents(lines);
  const blocks = [];
  const used = new Set();
  for (const comp of comps) {
    const inside = words.filter(w => !used.has(w) && w.xc >= comp.x0 - 2 && w.xc <= comp.x1 + 2 && w.yc >= comp.y0 - 2 && w.yc <= comp.y1 + 2);
    inside.forEach(w => used.add(w));
    const t = gridTable(comp, inside, h);
    if (t) blocks.push({ y: comp.y0, t });
  }
  // texte hors des quadrillages, découpé en bandes entre les tableaux
  const rest = words.filter(w => !used.has(w));
  const cuts = [-Infinity, ...comps.map(c => c.y0), Infinity];
  const freeV = lines.v.filter(v => !comps.some(c => c.v.includes(v)) && v.y1 - v.y0 > h * 3);
  for (let i = 0; i < cuts.length - 1; i++) {
    const band = rest.filter(w => w.yc >= cuts[i] && w.yc < cuts[i + 1]);
    if (!band.length) continue;
    const t = textTable(band, h, freeV);
    if (t) blocks.push({ y: Math.min(...band.map(w => w.y0)), t });
  }
  blocks.sort((a, b) => a.y - b.y);
  const parts = blocks.map(b => ({ ...compact(b.t), box: b.t.box, kind: b.t.kind }));
  return { parts: parts.filter(p => p.rows.length), textHeight: h };
}

// Un seul tableau par page : les blocs sont empilés les uns sous les autres.
export function stackParts(parts) {
  const nc = Math.max(1, ...parts.map(p => p.rows[0]?.length || 0));
  const out = { rows: [], conf: [], merges: [], bold: [] };
  // le premier quadrillage donne la ligne d'en-tête, sinon le premier bloc
  const headerPart = parts.findIndex(p => p.kind === 'grid');
  parts.forEach((p, i) => {
    const off = out.rows.length;
    for (let r = 0; r < p.rows.length; r++) {
      out.rows.push([...p.rows[r], ...Array(nc - p.rows[r].length).fill('')]);
      out.conf.push([...p.conf[r], ...Array(nc - p.conf[r].length).fill(100)]);
    }
    for (const m of p.merges) out.merges.push({ r0: m.r0 + off, r1: m.r1 + off, c0: m.c0, c1: m.c1 });
    if (i === headerPart || (headerPart < 0 && i === 0)) out.bold.push(...p.bold.map(r => r + off));
  });
  if (!out.rows.length) { out.rows.push(['']); out.conf.push([100]); }
  fixDates(out);
  return out;
}

// Dans une colonne de dates, « 09042024 » ou « 0904/2024 » redevient « 09/04/2024 ».
function fixDates(t) {
  const nc = t.rows[0].length;
  const isDate = v => /^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$/.test(v);
  for (let c = 0; c < nc; c++) {
    const vals = t.rows.map(r => r[c]).filter(v => v);
    if (vals.length < 3 || vals.filter(isDate).length < vals.length * 0.4) continue;
    const sep = (vals.find(isDate).match(/[\/.\-]/) || ['/'])[0];
    t.rows.forEach((row, r) => {
      const v = row[c];
      if (!v || isDate(v)) return;
      const d = v.replace(/[\/.\-\s]/g, '');
      const m = d.match(/^(\d{2})(\d{2})(\d{4})$/);
      if (m && +m[1] >= 1 && +m[1] <= 31 && +m[2] >= 1 && +m[2] <= 12) { row[c] = m[1] + sep + m[2] + sep + m[3]; t.conf[r][c] = Math.min(t.conf[r][c], 50); }
    });
  }
}

/* ---------- Valeurs : nombres, montants, pourcentages, dates ---------- */

export function guessDecimal(tables) {
  let comma = 0, dot = 0;
  for (const t of tables) for (const row of t.rows) for (const v of row) {
    if (/\d,\d{1,2}(?!\d)/.test(v)) comma++;
    if (/\d\.\d{1,2}(?!\d)/.test(v)) dot++;
  }
  return dot > comma ? '.' : ',';
}

export function parseValue(raw, dec = ',') {
  const s = String(raw ?? '').trim();
  if (!s) return { v: null };
  // dates jj/mm/aaaa
  let m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})$/);
  if (m) {
    let [_, d, mo, y] = m; d = +d; mo = +mo; y = +y;
    if (y < 100) y += y < 50 ? 2000 : 1900;
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) {
      const date = new Date(Date.UTC(y, mo - 1, d));
      if (date.getUTCMonth() === mo - 1) return { v: date, fmt: 'dd/mm/yyyy' };
    }
  }
  m = s.match(/^(\(?)\s*([+\-−]?)\s*([€$£]?)\s*([\d][\d\s  .,']*)\s*([€$£%]|EUR|MAD|DH|USD)?\s*(\)?)$/i);
  if (!m) return { v: s };
  const [, po, sign, cur1, numRaw, cur2, pc] = m;
  let n = numRaw.replace(/[\s  ']/g, '');
  if (!/\d/.test(n)) return { v: s };
  // codes avec zéros en tête (ex. 00123) : on garde le texte
  if (/^0\d/.test(n) && !/[.,]/.test(n)) return { v: s };
  const hasC = n.includes(','), hasD = n.includes('.');
  if (hasC && hasD) {
    const decSep = n.lastIndexOf(',') > n.lastIndexOf('.') ? ',' : '.';
    const thou = decSep === ',' ? '.' : ',';
    n = n.split(thou).join('').replace(decSep, '.');
  } else if (hasC || hasD) {
    const sep = hasC ? ',' : '.';
    const parts = n.split(sep);
    if (parts.length > 2) {
      if (!parts.slice(1).every(p => p.length === 3)) return { v: s };
      n = parts.join('');
    } else if (parts[1].length === 3 && sep !== dec) n = parts.join('');
    else n = parts.join('.');
  }
  if (!/^\d+(\.\d+)?$/.test(n) || n.replace('.', '').length > 15) return { v: s };
  let v = parseFloat(n);
  if (sign === '-' || sign === '−' || (po && pc)) v = -v;
  const cur = (cur1 || cur2 || '').toUpperCase();
  const decimals = n.includes('.') ? n.split('.')[1].length : 0;
  const base = decimals ? '#,##0.' + '0'.repeat(Math.min(decimals, 4)) : '#,##0';
  if (cur === '%') return { v: +(v / 100).toFixed(decimals + 2), fmt: decimals ? '0.' + '0'.repeat(decimals) + '%' : '0%' };
  if (cur === '€' || cur === 'EUR') return { v, fmt: base + ' "€"' };
  if (cur === '$' || cur === 'USD') return { v, fmt: '"$"' + base };
  if (cur === '£') return { v, fmt: '"£"' + base };
  if (cur === 'MAD' || cur === 'DH') return { v, fmt: base + ' "' + cur + '"' };
  // années (2024) : sans séparateur de milliers
  if (!decimals && v >= 1900 && v <= 2100 && !/[.,\s]/.test(numRaw.trim())) return { v, fmt: '0' };
  return { v, fmt: base };
}
