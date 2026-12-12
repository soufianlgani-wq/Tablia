import { toGray, binarize, estimateSkew, rotateCanvas, detectLines, cleanForOcr, flatToCanvas, gridCells, buildPage, stackParts, guessDecimal, parseValue } from './table.js';

const $ = id => document.getElementById(id);
const asset = p => new URL(p, import.meta.url).href;

/* ---------- Chargement paresseux des bibliothèques ---------- */
const loaded = {};
function loadScript(src) {
  return loaded[src] ??= new Promise((ok, ko) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => ko(new Error('Impossible de charger ' + src));
    document.head.appendChild(s);
  });
}
let pdfjs;
async function getPdfjs() {
  if (!pdfjs) {
    pdfjs = await import(asset('vendor/pdfjs/pdf.min.mjs'));
    pdfjs.GlobalWorkerOptions.workerSrc = asset('vendor/pdfjs/pdf.worker.min.mjs');
  }
  return pdfjs;
}
const DEBUG = new URLSearchParams(location.search).has('debug');
const TWO = !new URLSearchParams(location.search).has('one');
const PSM = new URLSearchParams(location.search).get('psm') || '11';
let worker = null, workerLang = '', progressHook = null;
async function getWorker(lang) {
  if (worker && workerLang === lang) return worker;
  if (worker) { await worker.terminate(); worker = null; }
  await loadScript(asset('vendor/tesseract/tesseract.min.js'));
  worker = await window.Tesseract.createWorker(lang.split('+'), 1, {
    workerPath: asset('vendor/tesseract/worker.min.js'),
    corePath: asset('vendor/tesseract/core/'),
    langPath: asset('vendor/tesseract/lang'),
    gzip: true,
    workerBlobURL: false,
    logger: m => progressHook && progressHook(m)
  });
  await worker.setParameters({ tessedit_pageseg_mode: PSM, preserve_interword_spaces: '1', user_defined_dpi: '300' });
  workerLang = lang;
  return worker;
}

/* ---------- Progression et messages ---------- */
function progress(title, frac, sub = '') {
  $('prog').classList.add('on');
  $('progT').textContent = title;
  $('progB').style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%';
  $('progS').textContent = sub;
}
function done() { $('prog').classList.remove('on'); }
function error(text) { $('msg').textContent = text; $('msg').classList.add('on'); }

/* ---------- Fichiers → pages ---------- */
function canvasFrom(src, w, h, scale) {
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
function imageScale(w, h) {
  let s = 1;
  if (w < 1600) s = Math.min(3, 2000 / w);
  if (w * s > 3600) s = 3600 / w;
  if (w * h * s * s > 14e6) s = Math.sqrt(14e6 / (w * h));
  return s;
}
async function decodeImage(file) {
  try { return await createImageBitmap(file); }
  catch (e) {
    if (/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name)) {
      await loadScript(asset('vendor/heic2any/heic2any.min.js'));
      const jpg = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.95 });
      return await createImageBitmap(Array.isArray(jpg) ? jpg[0] : jpg);
    }
    throw new Error(`Le fichier « ${file.name} » n'est pas une image lisible.`);
  }
}
async function* pagesOf(file) {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!isPdf) {
    const img = await decodeImage(file);
    yield { name: file.name, total: 1, canvas: canvasFrom(img, img.width, img.height, imageScale(img.width, img.height)), words: null };
    return;
  }
  const lib = await getPdfjs();
  const pdf = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const v1 = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(4, 2400 / Math.max(v1.width, 1)) });
    const c = document.createElement('canvas');
    c.width = Math.ceil(viewport.width); c.height = Math.ceil(viewport.height);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, canvas: c, viewport }).promise;
    // PDF créé par un logiciel : on lit directement son texte, sans OCR
    const tc = await page.getTextContent();
    const words = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const tx = lib.Util.transform(viewport.transform, it.transform);
      if (Math.abs(tx[1]) > 0.01 || Math.abs(tx[2]) > 0.01) continue; // texte tourné
      const fh = Math.abs(tx[3]) || Math.hypot(tx[2], tx[3]);
      const width = it.width * viewport.scale;
      const cw = width / it.str.length;
      let x = tx[4];
      for (const part of it.str.split(/(\s+)/)) {
        if (part.trim()) words.push({ text: part, x0: x, x1: x + cw * part.length, y0: tx[5] - fh * 0.8, y1: tx[5] + fh * 0.2, conf: 100 });
        x += cw * part.length;
      }
    }
    const chars = words.reduce((s, w) => s + w.text.length, 0);
    yield { name: pdf.numPages > 1 ? `${file.name} · page ${i}` : file.name, total: pdf.numPages, canvas: c, words: chars >= 10 ? words : null };
  }
}

/* ---------- Analyse d'une page ---------- */
async function analyse(pg, lang, onProg) {
  let canvas = pg.canvas;
  let W = canvas.width, H = canvas.height;
  let ctx = canvas.getContext('2d', { willReadFrequently: true });
  let bin = binarize(toGray(ctx, W, H), W, H);
  if (!pg.words) {
    const a = estimateSkew(bin, W, H);
    if (Math.abs(a) > 0.1 * Math.PI / 180) {
      canvas = rotateCanvas(canvas, a);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      bin = binarize(toGray(ctx, W, H), W, H);
    }
  }
  const lines = detectLines(bin, W, H);
  let words = pg.words;
  if (!words) {
    const clean = cleanForOcr(bin, W, H, lines);
    const ocr = flatToCanvas(toGray(ctx, W, H), bin, clean, W, H);
    if (DEBUG) window.__ocr = ocr;
    const w = await getWorker(lang);
    progressHook = m => { if (m.status === 'recognizing text') onProg(m.progress); };
    const { data } = await w.recognize(ocr, {}, { blocks: true, text: false });
    progressHook = null;
    words = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) for (const wd of l.words) {
      words.push({ text: wd.text, conf: wd.confidence, x0: wd.bbox.x0, y0: wd.bbox.y0, x1: wd.bbox.x1, y1: wd.bbox.y1 });
    }
    // Seconde lecture en mode « page » : elle rattrape les mots que la première a manqués.
    if (TWO) {
      await w.setParameters({ tessedit_pageseg_mode: '3' });
      progressHook = m => { if (m.status === 'recognizing text') onProg(0.5 + m.progress / 2); };
      const r2 = await w.recognize(ocr, {}, { blocks: true, text: false });
      progressHook = null;
      await w.setParameters({ tessedit_pageseg_mode: PSM });
      const ov = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
      const extra = [];
      for (const b of r2.data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) for (const wd of l.words) {
        const n = { text: wd.text, conf: wd.confidence, x0: wd.bbox.x0, y0: wd.bbox.y0, x1: wd.bbox.x1, y1: wd.bbox.y1 };
        const area = (n.x1 - n.x0) * (n.y1 - n.y0);
        if (n.conf >= 60 && /[\p{L}\p{N}]/u.test(n.text) && !words.some(o => ov(o, n) > 0.2 * Math.min(area, (o.x1 - o.x0) * (o.y1 - o.y0)))) extra.push(n);
      }
      words.push(...extra);
    }
    // Cases du tableau restées vides alors qu'elles contiennent de l'encre : on les relit une par une.
    const todo = gridCells(lines).filter(c => {
      const pad = 4;
      if (words.some(w => (w.x0 + w.x1) / 2 > c.x0 && (w.x0 + w.x1) / 2 < c.x1 && (w.y0 + w.y1) / 2 > c.y0 && (w.y0 + w.y1) / 2 < c.y1)) return false;
      let ink = 0;
      for (let y = Math.round(c.y0 + pad); y < c.y1 - pad; y++) for (let x = Math.round(c.x0 + pad); x < c.x1 - pad; x++) ink += clean[y * W + x];
      return ink >= 30;
    }).slice(0, 120);
    if (todo.length) {
      await w.setParameters({ tessedit_pageseg_mode: '7' });
      for (const c of todo) {
        const rect = { left: Math.round(c.x0 + 2), top: Math.round(c.y0 + 2), width: Math.round(c.x1 - c.x0 - 4), height: Math.round(c.y1 - c.y0 - 4) };
        if (rect.width < 8 || rect.height < 8) continue;
        const r = await w.recognize(ocr, { rectangle: rect }, { blocks: true, text: false });
        for (const b of r.data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) for (const wd of l.words) {
          words.push({ text: wd.text, conf: wd.confidence, x0: wd.bbox.x0, y0: wd.bbox.y0, x1: wd.bbox.x1, y1: wd.bbox.y1 });
        }
      }
      await w.setParameters({ tessedit_pageseg_mode: PSM });
    }
  }
  const { parts } = buildPage(words, lines);
  return { canvas, parts, words, table: stackParts(parts) };
}

/* ---------- Déroulé ---------- */
let pages = [], current = 0;
let focus = { r: 0, c: 0 }, baseName = 'tableau';

async function run(files) {
  files = [...files].filter(Boolean);
  if (!files.length) return;
  $('msg').classList.remove('on');
  $('result').classList.remove('on');
  pages = [];
  baseName = files[0].name.replace(/\.[^.]+$/, '') || 'tableau';
  const lang = $('lang').value;
  try {
    progress('Ouverture du fichier…', 0.02);
    let n = 0;
    for (const f of files) {
      for await (const pg of pagesOf(f)) {
        n++;
        const label = files.length > 1 || pg.total > 1 ? `Page ${n}` : 'Lecture du tableau';
        if (!pg.words && !worker) progress('Chargement du moteur de lecture…', 0.05, 'Environ 10 Mo, une seule fois : il reste ensuite dans votre navigateur.');
        else progress(`${label}…`, 0.1);
        const res = await analyse(pg, lang, p => progress(`${label} : lecture du texte…`, 0.1 + 0.85 * p, Math.round(p * 100) + ' %'));
        pages.push({ name: pg.name, ...res });
      }
    }
    done();
    if (!pages.length) throw new Error('Aucune page trouvée dans ce fichier.');
    current = 0;
    showResult();
  } catch (e) {
    console.error(e);
    done();
    error(e.message && !/^[A-Z][a-z]+Error/.test(e.message) ? e.message : 'La conversion a échoué. Essayez avec une image plus nette ou un autre format (JPG, PNG, PDF).');
  }
}

/* ---------- Aperçu et correction ---------- */
const colName = i => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = (i - m - 1) / 26; } return s; };
const isNum = (t, dec) => { const v = parseValue(t, dec).v; return typeof v === 'number' || v instanceof Date; };

function showResult() {
  $('result').classList.add('on');
  const tabs = $('tabs');
  tabs.innerHTML = '';
  if (pages.length > 1) pages.forEach((p, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.role = 'tab'; b.textContent = `Page ${i + 1}`; b.title = p.name;
    b.setAttribute('aria-selected', i === current);
    b.onclick = () => { current = i; showResult(); };
    tabs.appendChild(b);
  });
  $('dlc').textContent = pages.length > 1 && $('mode').value === 'sheets' ? `Télécharger .csv (page ${current + 1})` : 'Télécharger .csv';
  $('srcName').textContent = pages[current].name;
  drawSource();
  renderGrid();
  if (!$('result').dataset.seen) { $('result').dataset.seen = 1; $('result').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
}

function drawSource() {
  const p = pages[current], src = p.canvas, out = $('srcCanvas');
  const s = Math.min(1, 1400 / src.width);
  out.width = Math.round(src.width * s); out.height = Math.round(src.height * s);
  const ctx = out.getContext('2d');
  ctx.drawImage(src, 0, 0, out.width, out.height);
  if (!$('showGrid').checked) return;
  ctx.save(); ctx.scale(s, s);
  ctx.lineWidth = Math.max(2, 3 / s);
  for (const part of p.parts) {
    const b = part.box; if (!b) continue;
    ctx.strokeStyle = 'rgba(29,111,66,.9)';
    ctx.fillStyle = 'rgba(255,230,0,.12)';
    ctx.fillRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    ctx.strokeStyle = 'rgba(29,111,66,.55)';
    ctx.setLineDash([10, 8]);
    for (const x of b.xs.slice(1, -1)) { ctx.beginPath(); ctx.moveTo(x, b.y0); ctx.lineTo(x, b.y1); ctx.stroke(); }
    for (const y of b.ys.slice(1, -1)) { ctx.beginPath(); ctx.moveTo(b.x0, y); ctx.lineTo(b.x1, y); ctx.stroke(); }
    ctx.setLineDash([]);
  }
  ctx.restore();
}

function renderGrid() {
  const t = pages[current].table, g = $('grid');
  const dec = guessDecimal(pages.map(p => p.table));
  const nc = t.rows[0].length;
  const cover = new Map();
  for (const m of t.merges) for (let r = m.r0; r <= m.r1; r++) for (let c = m.c0; c <= m.c1; c++) cover.set(r + ',' + c, m);
  let html = '<thead><tr><th></th>' + Array.from({ length: nc }, (_, c) => `<th scope="col">${colName(c)}</th>`).join('') + '</tr></thead><tbody>';
  t.rows.forEach((row, r) => {
    html += `<tr class="${t.bold.includes(r) ? 'hd' : ''}"><th scope="row" data-row="${r}" title="Cliquez pour définir cette ligne comme en-tête">${r + 1}</th>`;
    row.forEach((v, c) => {
      const m = cover.get(r + ',' + c);
      if (m && (m.r0 !== r || m.c0 !== c)) return;
      const span = m ? ` rowspan="${m.r1 - m.r0 + 1}" colspan="${m.c1 - m.c0 + 1}"` : '';
      const cls = [t.conf[r][c] < 70 && v ? 'lo' : '', isNum(v, dec) ? 'num' : ''].join(' ').trim();
      html += `<td contenteditable="true" spellcheck="false" data-r="${r}" data-c="${c}"${span}${cls ? ` class="${cls}"` : ''}>${esc(v)}</td>`;
    });
    html += '</tr>';
  });
  g.innerHTML = html + '</tbody>';
}
const esc = s => String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

$('grid').addEventListener('input', e => {
  const td = e.target.closest('td'); if (!td) return;
  const t = pages[current].table;
  t.rows[+td.dataset.r][+td.dataset.c] = td.innerText.replace(/\n+$/, '');
  t.conf[+td.dataset.r][+td.dataset.c] = 100;
  td.classList.remove('lo');
});
$('grid').addEventListener('focusin', e => { const td = e.target.closest('td'); if (td) focus = { r: +td.dataset.r, c: +td.dataset.c }; });
$('grid').addEventListener('keydown', e => {
  const td = e.target.closest('td'); if (!td) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const next = $('grid').querySelector(`td[data-r="${+td.dataset.r + 1}"][data-c="${td.dataset.c}"]`);
    if (next) next.focus();
  }
});
$('grid').addEventListener('click', e => {
  const th = e.target.closest('th[data-row]'); if (!th) return;
  const t = pages[current].table, r = +th.dataset.row;
  t.bold = t.bold.includes(r) ? t.bold.filter(x => x !== r) : [...t.bold, r];
  renderGrid();
});

function edit(act) {
  const t = pages[current].table;
  const nr = t.rows.length, nc = t.rows[0].length;
  const { r, c } = { r: Math.min(focus.r, nr - 1), c: Math.min(focus.c, nc - 1) };
  const shiftMerges = (axis, at, d) => {
    t.merges = t.merges.flatMap(m => {
      const a0 = axis === 'r' ? 'r0' : 'c0', a1 = axis === 'r' ? 'r1' : 'c1';
      if (d < 0 && m[a0] <= at && m[a1] >= at) return [];
      const n = { ...m };
      if (n[a0] >= at) n[a0] += d; else if (d > 0 && n[a1] >= at) return [];
      if (n[a1] >= at) n[a1] = Math.max(n[a0], m[a1] + d);
      return [n];
    });
  };
  if (act === 'addRow') {
    t.rows.splice(r + 1, 0, Array(nc).fill('')); t.conf.splice(r + 1, 0, Array(nc).fill(100));
    shiftMerges('r', r + 1, 1); t.bold = t.bold.map(x => (x > r ? x + 1 : x)); focus.r = r + 1;
  } else if (act === 'addCol') {
    t.rows.forEach(row => row.splice(c + 1, 0, '')); t.conf.forEach(row => row.splice(c + 1, 0, 100));
    shiftMerges('c', c + 1, 1); focus.c = c + 1;
  } else if (act === 'delRow') {
    if (nr <= 1) return;
    t.rows.splice(r, 1); t.conf.splice(r, 1); shiftMerges('r', r, -1);
    t.bold = t.bold.filter(x => x !== r).map(x => (x > r ? x - 1 : x));
  } else if (act === 'delCol') {
    if (nc <= 1) return;
    t.rows.forEach(row => row.splice(c, 1)); t.conf.forEach(row => row.splice(c, 1)); shiftMerges('c', c, -1);
  }
  renderGrid();
  const td = $('grid').querySelector(`td[data-r="${Math.min(focus.r, t.rows.length - 1)}"][data-c="${Math.min(focus.c, t.rows[0].length - 1)}"]`);
  if (td) td.focus();
}
document.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => edit(b.dataset.act)));
$('showGrid').addEventListener('change', drawSource);

/* ---------- Export ---------- */
const norm = row => row.map(v => v.toLowerCase().replace(/\s+/g, ' ').trim()).join('|');
function sheetsToExport() {
  if ($('mode').value !== 'one' || pages.length === 1) return pages.map((p, i) => ({ name: pages.length > 1 ? `Page ${i + 1}` : 'Tableau', t: p.table }));
  const out = { rows: [], conf: [], merges: [], bold: [] };
  const nc = Math.max(...pages.map(p => p.table.rows[0].length));
  let header = null;
  for (const p of pages) {
    const t = p.table;
    const h = t.bold.length ? t.rows[t.bold[0]] : null;
    let skip = -1;
    if (h && header && norm(h) === norm(header)) skip = t.bold[0];
    if (h && !header) header = h;
    const map = [];
    t.rows.forEach((row, r) => {
      if (r === skip) return;
      map[r] = out.rows.length;
      out.rows.push([...row, ...Array(nc - row.length).fill('')]);
      if (t.bold.includes(r)) out.bold.push(out.rows.length - 1);
    });
    for (const m of t.merges) if (m.r0 !== skip && map[m.r0] !== undefined && map[m.r1] !== undefined) out.merges.push({ ...m, r0: map[m.r0], r1: map[m.r1] });
  }
  return [{ name: 'Tableau', t: out }];
}

$('dlx').addEventListener('click', async () => {
  const btn = $('dlx'); btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
  try {
    await loadScript(asset('vendor/exceljs/exceljs.min.js'));
    const wb = new window.ExcelJS.Workbook();
    wb.creator = 'Tablia';
    const dec = guessDecimal(pages.map(p => p.table));
    for (const { name, t } of sheetsToExport()) {
      const ws = wb.addWorksheet(name);
      const nc = t.rows[0].length;
      const widths = Array(nc).fill(8);
      const border = { style: 'thin', color: { argb: 'FFBFBFBF' } };
      t.rows.forEach((row, r) => {
        const isHead = t.bold.includes(r);
        // un titre seul sur sa ligne ne doit pas élargir la colonne
        const lone = nc > 1 && row.filter(v => v !== '').length === 1;
        row.forEach((text, c) => {
          const cell = ws.getCell(r + 1, c + 1);
          if (text !== '') {
            const { v, fmt } = isHead ? { v: text } : parseValue(text, dec);
            cell.value = v;
            if (fmt) cell.numFmt = fmt;
            if (typeof v === 'number' || v instanceof Date) cell.alignment = { horizontal: 'right', vertical: 'top' };
            else cell.alignment = { vertical: 'top', wrapText: text.length > 50 };
            if (!lone) widths[c] = Math.max(widths[c], Math.min(50, (v instanceof Date ? 10 : String(text).length) + 2));
          }
          cell.border = { top: border, left: border, bottom: border, right: border };
          if (isHead) {
            cell.font = { bold: true };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } };
            cell.alignment = { vertical: 'middle', wrapText: true };
          }
        });
      });
      widths.forEach((w, c) => { ws.getColumn(c + 1).width = w; });
      for (const m of t.merges) ws.mergeCells(m.r0 + 1, m.c0 + 1, m.r1 + 1, m.c1 + 1);
      if (t.bold.length && t.bold[0] < 5) ws.views = [{ state: 'frozen', ySplit: t.bold[0] + 1 }];
    }
    const buf = await wb.xlsx.writeBuffer();
    save(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), baseName + '.xlsx');
  } catch (e) {
    console.error(e); error("Le fichier Excel n'a pas pu être créé. Réessayez.");
  } finally { btn.disabled = false; btn.textContent = label; }
});

$('dlc').addEventListener('click', () => {
  const list = sheetsToExport();
  const t = list.length > 1 ? list[current].t : list[0].t;
  const q = v => (/[;"\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  const csv = '﻿' + t.rows.map(r => r.map(q).join(';')).join('\r\n');
  save(new Blob([csv], { type: 'text/csv;charset=utf-8' }), baseName + (list.length > 1 ? `-page${current + 1}` : '') + '.csv');
});

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ---------- Dépôt de fichiers ---------- */
const drop = $('drop');
$('file').addEventListener('change', e => { run(e.target.files); e.target.value = ''; });
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => run(e.dataTransfer.files));
window.addEventListener('paste', e => {
  if (e.target.closest && e.target.closest('td')) return;
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length) run(files);
});
$('mode').addEventListener('change', () => { if (pages.length) showResult(); });
$('again').addEventListener('click', () => {
  $('result').classList.remove('on'); delete $('result').dataset.seen; pages = [];
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('file').click();
});
// Le moteur de lecture se télécharge en avance pendant que la personne choisit son fichier.
drop.addEventListener('pointerenter', () => loadScript(asset('vendor/tesseract/tesseract.min.js')).catch(() => {}), { once: true });
