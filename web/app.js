// SPDX-License-Identifier: GPL-3.0-or-later
//
// Boardview UI. The board is parsed in a Web Worker (worker.js → wasm) and
// arrives here as one JSON string plus Int32Array geometry buffers. Nothing
// is sent anywhere; recent files and net notes are kept in this browser only
// when the user asks for it.

import { createSchematic, pdfKind, REFDES } from './schematic.js';
import { bundleASC, ascBoardName } from './asc.mjs';
import { looksLikeXZZ, xzzKeyLooksValid } from './xzz.mjs';
import { parseKeyHex } from './des.mjs';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => n.toLocaleString('en-US');
const cv = $('cv'), ctx = cv.getContext('2d'), stage = $('stage');
const LCOL = ['#d9533f', '#3a8f5c', '#c78a2c', '#4a9a77', '#b14fc4', '#2f9fb8', '#5c9a3f', '#c76a8c', '#7c8f3a', '#3f72d9'];
const lcol = (i) => LCOL[i % LCOL.length];

// Canvas colours per theme. The page chrome follows CSS light-dark().
const THEMES = {
  dark: { bg: '#070a08', outline: '#4e6b5c', partOl: '#b9c4be', label: '#e6efe9', labelSel: '#ff8fb8', via: '#8a9a91',
    netVia: '#7ff0ff', netEdge: '#e8fbff', measure: '#ffd34f', measureBg: '#000000cc', pourA: 0.22, trackA: 0.75, ghostA: 0.18 },
  light: { bg: '#eef1ec', outline: '#6d8578', partOl: '#4f5c55', label: '#18201c', labelSel: '#c2185b', via: '#7d8a83',
    netVia: '#0b8fa6', netEdge: '#0b5563', measure: '#8a5a00', measureBg: '#ffffffdd', pourA: 0.28, trackA: 0.85, ghostA: 0.24 },
};
let theme = 'dark', C = THEMES.dark;
const UNIT_MM = 0.000254;      // coordinates are 0.01 mil
const GC = 4000;               // hit-test grid cell, 40 mil

// Board state (reset on every open)
let B = null, F = null, side = 0, sel = { net: 0, part: -1 }, view = { s: 1, cx: 0, cy: 0, r: 0 }, DPR = 1, W = 0, H = 0;
let show = { pours: true, tracks: true, vias: true, ghost: true, lay: new Set([0]) };
let netPins = [], trkPath = [], pourPath = [], viaPath = null, partBox = [], grid = new Map(), netName = [];
let netGeom = null;            // cached geometry of the selected net
let refIdx = new Map(), netIdx = new Map();   // refdes -> part, net name -> net
let boardId = '', boardTitle = '', notes = {};
let measure = { on: false, a: null, b: null };
let parseSecs = '';
const homeHTML = $('info').innerHTML;   // empty inspector, restored on clear

// ------------------------------------------------------------ opening files

let worker = null, busy = false, menuOpen = false;

// Boards and schematics opened in this tab stay in memory (parsed), so the
// menu can switch between them instantly. Nothing here is stored on disk.
const session = [];   // { id, kind: 'brd' | 'pdf', name, size, file, json?, bufs?, secs?, pdfId?, state? }
let activeBrd = null, activePdf = null, pendingPair = null;
const fileId = (f) => `${f.name}|${f.size}|${f.lastModified}`;

function setBusy(on, name) {
  busy = on;
  $('openView').hidden = on;
  $('busyView').hidden = !on;
  if (name) $('busyName').textContent = name;
  updateDrop();
}

// The open card is shown at start, while loading, and as the menu.
function updateDrop() {
  $('drop').style.display = busy || (!B && !pdfBoard) || menuOpen ? '' : 'none';
  document.body.classList.toggle('menu-open', menuOpen);
  $('menuTitle').textContent = session.length ? 'Boards and schematics' : 'Open a boardview';
  $('menuBack').hidden = !(menuOpen && (B || pdfBoard || S.loaded));
  renderSession();
}

function showMenu() { menuOpen = true; $('err').textContent = ''; updateDrop(); renderRecent(); $('menuBack').focus?.(); }
function closeMenu() { if (!menuOpen) return; menuOpen = false; updateDrop(); }

function renderSession() {
  const el = $('session');
  if (!session.length) { el.innerHTML = ''; return; }
  const row = (e) => {
    const active = e === activeBrd || e === activePdf;
    return `<div class="${active ? 'on' : ''}"><button data-sess="${esc(e.id)}|${e.kind}" title="${active ? 'Currently open' : 'Switch to this file'}">` +
      `<span class="kind">${e.kind === 'brd' ? 'Board' : 'Schematic'}</span>${esc(e.name)}${e.kind === 'brd' && e.pdfId ? ` <span class="pair">+ ${esc((session.find((x) => x.id === e.pdfId) || { name: 'schematic' }).name)}</span>` : ''}</button>` +
      (active ? '<span class="cur">open</span>' : `<button class="x" data-sessclose="${esc(e.id)}|${e.kind}" aria-label="Close ${esc(e.name)}" title="Close">✕</button>`) + '</div>';
  };
  el.innerHTML = `<div class="h">Open in this tab</div>` + session.map(row).join('');
}

$('session').addEventListener('click', (e) => {
  const o = e.target.closest('[data-sess]'), c = e.target.closest('[data-sessclose]');
  const find = (v) => { const [id, kind] = [v.slice(0, v.lastIndexOf('|')), v.slice(v.lastIndexOf('|') + 1)]; return session.find((x) => x.id === id && x.kind === kind); };
  if (c) { const ent = find(c.dataset.sessclose); if (ent) session.splice(session.indexOf(ent), 1); renderSession(); return; }
  if (!o) return;
  const ent = find(o.dataset.sess);
  if (!ent) return;
  if (ent.kind === 'brd') { if (ent === activeBrd) closeMenu(); else switchBoard(ent); }
  else { closeMenu(); if (ent === activePdf && S.loaded) { if (viewMode === 'board') setView('split'); } else openSchematic(ent.file); }
});
$('menuBack').addEventListener('click', closeMenu);
$('drop').addEventListener('pointerdown', (e) => { if (menuOpen && e.target === $('drop')) closeMenu(); });

function rememberView() {
  if (activeBrd && B) activeBrd.state = { view: { ...view }, side, lay: [...show.lay] };
}

// Switch to a board parsed earlier in this tab, and to its schematic.
function switchBoard(ent) {
  if (ent.pdfBoard) { openPdfBoard(ent.file); return; }
  rememberView();
  activeBrd = ent; parseSecs = ent.secs;
  loadBoard(ent.json, ent.bufs, ent.name);
  if (ent.state) {
    if (ent.state.side !== side) setSide(ent.state.side);
    show.lay = new Set(ent.state.lay); syncLayers();
    Object.assign(view, ent.state.view); draw();
  }
  const pdf = ent.pdfId && session.find((x) => x.kind === 'pdf' && x.id === ent.pdfId);
  if (pdf && pdf !== activePdf) openSchematic(pdf.file);
  else if (pdf && viewMode === 'board') setView('split');
  // This board has no schematic of its own: don't show another board's.
  else if (!pdf && S.loaded && viewMode !== 'board') setView('board');
}

function setStatus(text, value) {
  $('status').textContent = text;
  const p = $('prog');
  if (value == null) p.removeAttribute('value'); else p.value = value;
}

// XZZ .pcb files keep their parts DES-encrypted. The key is not part of this
// app: the user enters it once and it stays in this browser (localStorage).
const XZZ_KEY = 'bv-xzz-key';
const storedXzzKey = () => { try { return localStorage.getItem(XZZ_KEY) || ''; } catch { return ''; } };
function askXzzKey(again) {
  for (;;) {
    const t = prompt((again ? 'That key did not work. ' : '') +
      'The parts in XZZ .pcb files are encrypted. Enter the XZZ key (16 hex digits, the same "XZZ PCB Key" OpenBoardView uses). ' +
      'It is kept in this browser only. Cancel to open just the outline and test pads.', '');
    if (t == null || !t.trim()) return '';
    const k = parseKeyHex(t);
    if (k && xzzKeyLooksValid(k)) { try { localStorage.setItem(XZZ_KEY, t.trim()); } catch { /* private mode */ } return t.trim(); }
    again = true;
  }
}
async function xzzKeyFor(file) {
  if (!looksLikeXZZ(new Uint8Array(await file.slice(0, 32).arrayBuffer()))) return undefined;
  return storedXzzKey() || askXzzKey(false);
}

async function openFile(file, opts = {}) {
  if (!file) return;
  const xzzKey = opts.xzzKey !== undefined ? opts.xzzKey : await xzzKeyFor(file);
  const id = fileId(file);
  const have = session.find((x) => x.kind === 'brd' && x.id === id);
  if (have) { if (pendingPair) { have.pdfId = pendingPair; pendingPair = null; } if (have !== activeBrd) switchBoard(have); else closeMenu(); return; }
  if (worker) worker.terminate();
  $('err').textContent = '';
  setBusy(true, file.name);
  setStatus(`Reading ${(file.size / 1048576).toFixed(1)} MB…`, null);
  const t0 = performance.now();

  worker = new Worker(new URL('worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'progress') {
      if (m.phase === -1) setStatus(`Reading ${(file.size / 1048576).toFixed(1)} MB…`, null);
      else if (m.phase === 0) setStatus(`Parsing objects ${fmt(m.done)} / ${fmt(m.max)}`, Math.min(90, 90 * m.done / Math.max(1, m.max)));
      else setStatus('Extracting parts, nets and copper…', 90 + 8 * m.done / Math.max(1, m.max));
    } else if (m.type === 'done') {
      worker.terminate(); worker = null;
      setStatus('Building view…', 99);
      // Let the status paint before the (short) synchronous build.
      setTimeout(() => {
        try {
          parseSecs = ((performance.now() - t0) / 1000).toFixed(1);
          rememberView();
          const ent = { id, kind: 'brd', name: file.name, size: file.size, file, json: m.json, bufs: m.bufs, secs: parseSecs };
          if (pendingPair) { ent.pdfId = pendingPair; pendingPair = null; }
          session.push(ent); activeBrd = ent;
          loadBoard(m.json, m.bufs, file.name);
          // Opened on its own: show just this board, not the previous one's schematic.
          if (!ent.pdfId && S.loaded && viewMode !== 'board') setView('board');
          if (remember()) saveRecent(file, { pdf: ent.pdfId }).catch(() => {});
        } catch (err) {
          fail(err.message || String(err));
        }
      }, 16);
    } else if (m.type === 'error') {
      worker.terminate(); worker = null;
      if (m.code === 'xzz-key') {
        try { localStorage.removeItem(XZZ_KEY); } catch { /* ignore */ }
        const k = askXzzKey(true);
        setBusy(false);
        openFile(file, { xzzKey: k });
        return;
      }
      fail(m.message);
    }
  };
  worker.onerror = (e) => { worker && worker.terminate(); worker = null; fail(e.message || 'The parser failed to start.'); };
  worker.postMessage({ file, xzzKey });
}

function fail(msg) {
  setBusy(false);
  $('drop').style.display = '';
  $('err').textContent = `Could not open the file: ${msg}`;
}

const isPdf = (f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
// A board, a schematic PDF, or both at once.
const isAsc = (f) => /\.asc$/i.test(f.name);

// Tebo-ICT boardviews come as several .asc files (Pins, Parts, Format,
// Nails, Nets); picked together they become one board file, so the file
// menu, recent files and pairs treat them as one.
async function ascBundle(files) {
  if (files.length === 1 && (await files[0].slice(0, 12).text()).startsWith('\u0001ASC-FILE')) return files[0];
  const texts = await Promise.all(files.map(async (f) => [f.name, await f.text()]));
  const text = bundleASC(texts);
  return new File([text], `${ascBoardName(text)}.asc`, { lastModified: Math.max(...files.map((f) => f.lastModified)) });
}

// Boards (.brd, .cad, a set of .asc, or a boardview PDF) and/or a schematic
// PDF. A PDF is a boardview if it looks like one (a few pages of part names).
async function openAny(files) {
  files = [...files];
  let brd = files.find((f) => !isPdf(f) && !isAsc(f));
  const asc = files.filter(isAsc);
  if (!brd && asc.length) brd = await ascBundle(asc);
  let boardPdf = null, schem = null;
  for (const f of files.filter(isPdf)) {
    const kind = await pdfKind(f).catch(() => 'schematic');
    if (kind === 'board' && !brd && !boardPdf) boardPdf = f; else if (!schem) schem = f;
  }
  if ((brd || boardPdf) && schem) pendingPair = fileId(schem);   // opened together: they belong together
  if (brd) openFile(brd); else if (boardPdf) openPdfBoard(boardPdf);
  if (schem) openSchematic(schem);
}
$('file').addEventListener('change', (e) => { openAny(e.target.files); e.target.value = ''; });
$('openBtn').addEventListener('click', () => (menuOpen ? closeMenu() : showMenu()));

// Drag and drop anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  if (e.dataTransfer.files.length) openAny(e.dataTransfer.files);
});

// ------------------------------------------------------------ board model

function hashString(str) {
  // cyrb53: a stable id for the board content, used to key notes.
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function loadBoard(json, bufs, fileName) {
  const meta = JSON.parse(json);
  B = meta;
  B.vias = bufs[meta.bufs.vias];
  B.tracks = meta.bufs.tracks.map((i) => bufs[i]);
  F = meta.bufs.fills.map((i) => bufs[i]);

  boardTitle = fileName.replace(/\.(brd|cad|asc)$/i, '');
  boardId = hashString(json);
  notes = loadNotes();

  side = 0; sel = { net: 0, part: -1 }; hist = []; updateBack(); netGeom = null; measure = { on: false, a: null, b: null };
  loadGen++; sceneCache.clear(); snap = null;
  show = { pours: true, tracks: true, vias: true, ghost: true, lay: new Set([0]) };
  syncMeasureBtn();
  build();
  buildPours();
  buildSidePaths();
  layerUI();
  $('title').innerHTML = `${esc(boardTitle)} <span>${esc(formatName())}</span>`;
  document.title = `${boardTitle} · Boardview`;
  $('sTop').setAttribute('aria-pressed', 'true'); $('sBot').setAttribute('aria-pressed', 'false');
  pdfBoard = null; document.body.classList.remove('pdfboard');
  document.body.classList.add('loaded');
  setBusy(false);
  $('drop').style.display = 'none';
  schemMatch = null;
  if (viewMode === 'schem') setView('split');
  menuOpen = false; updateDrop();
  resize();
  view.r = 0;
  fit();
  showHome();
  syncSchem(false);
}

function showHome() {
  $('info').innerHTML = homeHTML;
  if (B) $('boardInfo').innerHTML = boardSummary();
  else if (pdfBoard) $('boardInfo').innerHTML = pdfBoardSummary();
}

function pdfBoardSummary() {
  const refs = BP.loaded ? [...BP.words()].filter((w) => REFDES.test(w)).length : 0;
  return `<p><b>${esc(boardTitle)}</b><br>Board view PDF${BP.indexed ? ` · ${fmt(refs)} part names` : ' · reading…'}. ` +
    `This format is a drawing: it has no pins or nets. Click a part name, or search for it, to find it in the schematic; clicking a part in the schematic finds it here.</p>` + schemSummary();
}

// "Allegro 17.2", "GenCAD 1.4", …
const formatName = () => B.source || `Allegro ${B.allegro || '?'}`;

function boardSummary() {
  const s = B.stats, copper = s.vias || s.trackSegments || s.pours;
  return `<p><b>${esc(boardTitle)}</b><br>${esc(formatName())} · ${fmt(s.parts)} parts · ${fmt(s.pins)} pins · ${fmt(s.nets - 1)} nets · ` +
    (s.lockedParts ? `${fmt(s.testPoints)} test pads. `
      : s.testPoints ? `${fmt(s.testPoints)} test points; parts and pins only (no traces or vias in this format). `
      : copper ? `${fmt(s.vias)} vias · ${B.layers.length} copper layers. ` : 'parts and pins only (this file has no traces or vias). ') +
    `Parsed locally in ${parseSecs} s. The bottom view is mirrored, as you'd see it with the board flipped.</p>` +
    (s.lockedParts ? `<p class="sub"><b>This XZZ file's ${fmt(s.lockedParts)} parts are encrypted, so only the outline and test pads are shown.</b> <button class="tb" data-act="xzzkey">Enter XZZ key</button></p>` : '') +
    schemSummary() + notesSummary();
}

function addGrid(x0, y0, x1, y1, item) {
  const a = Math.floor(Math.min(x0, x1) / GC), b = Math.floor(Math.max(x0, x1) / GC), c = Math.floor(Math.min(y0, y1) / GC), d = Math.floor(Math.max(y0, y1) / GC);
  if ((b - a + 1) * (d - c + 1) > 8000) return;
  for (let i = a; i <= b; i++) for (let j = c; j <= d; j++) {
    const k = i * 100000 + j;
    let l = grid.get(k);
    if (!l) grid.set(k, (l = []));
    l.push(item);
  }
}

function build() {
  grid = new Map(); partBox = []; trkPath = [];
  netName = B.nets; netPins = B.nets.map(() => []);
  refIdx = new Map(); B.parts.forEach((p, i) => { if (p.r && !refIdx.has(p.r)) refIdx.set(p.r, i); });
  netIdx = new Map(); B.nets.forEach((n, i) => { if (i && n && !/^UNNAMED_/.test(n)) netIdx.set(n, i); });
  B.parts.forEach((p, pi) => {
    let x0 = 1e12, y0 = 1e12, x1 = -1e12, y1 = -1e12;
    const ext = (x, y) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; };
    p.p.forEach((q, qi) => {
      ext(q[2] - q[4] / 2, q[3] - q[5] / 2); ext(q[2] + q[4] / 2, q[3] + q[5] / 2);
      netPins[q[1]].push([pi, qi]);
      addGrid(q[2] - q[4] / 2, q[3] - q[5] / 2, q[2] + q[4] / 2, q[3] + q[5] / 2, { t: 'pin', pi, qi });
    });
    for (let i = 0; i < p.o.length; i += 2) ext(p.o[i], p.o[i + 1]);
    partBox[pi] = [x0, y0, x1, y1];
    if (x1 > x0) addGrid(x0, y0, x1, y1, { t: 'part', pi });
  });
  const V = B.vias; viaPath = new Path2D();
  for (let i = 0; i < V.length; i += 5) {
    const r = Math.max(V[i + 2], 600) / 2;
    viaPath.moveTo(V[i] + r, V[i + 1]); viaPath.arc(V[i], V[i + 1], r, 0, 6.2832);
    addGrid(V[i] - r, V[i + 1] - r, V[i] + r, V[i + 1] + r, { t: 'via', i });
  }
  B.layers.forEach((n, li) => {
    const T = B.tracks[li] || []; const by = new Map();
    for (let i = 0; i < T.length; i += 6) {
      const w = T[i + 4]; let p = by.get(w); if (!p) by.set(w, (p = new Path2D()));
      p.moveTo(T[i], T[i + 1]); p.lineTo(T[i + 2], T[i + 3]);
      addGrid(T[i], T[i + 1], T[i + 2], T[i + 3], { t: 'trk', li, i });
    }
    trkPath[li] = [...by];
  });
}

// Fill streams: per pour  net, ringCount, then per ring  n, x0,y0 … x(n-1),y(n-1)
function eachPour(Fl, fn) {
  for (let k = 0; k < Fl.length;) {
    const net = Fl[k], rings = Fl[k + 1], start = k + 2;
    k = start;
    for (let r = 0; r < rings; r++) k += 1 + 2 * Fl[k];
    fn(net, start, rings);
  }
}
function addPour(path, Fl, k, rings) {
  for (let r = 0; r < rings; r++) {
    const n = Fl[k++];
    if (n >= 3) {
      path.moveTo(Fl[k], Fl[k + 1]);
      for (let i = 1; i < n; i++) path.lineTo(Fl[k + 2 * i], Fl[k + 2 * i + 1]);
      path.closePath();
    }
    k += 2 * n;
  }
}
function buildPours() {
  pourPath = B.layers.map((n, li) => { const p = new Path2D(); eachPour(F[li] || [], (net, k, rings) => addPour(p, F[li], k, rings)); return p; });
}

// Geometry of one net, built once when it is selected.
function buildNetGeom(n) {
  const g = { n, tracks: [], pours: [], vias: new Path2D() };
  for (let l = 0; l < B.layers.length; l++) {
    const T = B.tracks[l] || [], by = new Map();
    for (let i = 0; i < T.length; i += 6) if (T[i + 5] === n) {
      const w = T[i + 4]; let p = by.get(w); if (!p) by.set(w, (p = new Path2D()));
      p.moveTo(T[i], T[i + 1]); p.lineTo(T[i + 2], T[i + 3]);
    }
    g.tracks[l] = [...by];
    const pp = new Path2D(); let any = false;
    eachPour(F[l] || [], (net, k, rings) => { if (net === n) { addPour(pp, F[l], k, rings); any = true; } });
    g.pours[l] = any ? pp : null;
  }
  const V = B.vias;
  for (let i = 0; i < V.length; i += 5) if (V[i + 4] === n) { const r = Math.max(V[i + 2], 600) / 2; g.vias.moveTo(V[i] + r, V[i + 1]); g.vias.arc(V[i], V[i + 1], r, 0, 6.2832); }
  return g;
}

// ------------------------------------------------------------ layers menu

function layerUI() {
  const el = $('layerPop');
  el.innerHTML = `<label><input type="checkbox" data-k="pours" checked> Copper pours</label><label><input type="checkbox" data-k="tracks" checked> Traces</label><label><input type="checkbox" data-k="vias" checked> Vias</label><label><input type="checkbox" data-k="ghost" checked> Ghost other side</label><hr>` +
    B.layers.map((n, i) => `<label><input type="checkbox" data-l="${i}" ${show.lay.has(i) ? 'checked' : ''}><span class="sw" style="background:${lcol(i)}"></span>${i + 1} · ${esc(n)}</label>`).join('') +
    `<hr><small style="color:var(--mute)">A selected net shows its traces on every layer.</small>`;
  el.onchange = (e) => { const t = e.target; if (t.dataset.k) show[t.dataset.k] = t.checked; else { const l = +t.dataset.l; t.checked ? show.lay.add(l) : show.lay.delete(l); } draw(); };
}
function syncLayers() { document.querySelectorAll('#layerPop [data-l]').forEach((c) => (c.checked = show.lay.has(+c.dataset.l))); }

// ------------------------------------------------------------ view

function resize() { DPR = window.devicePixelRatio || 1; W = stage.clientWidth; H = stage.clientHeight; cv.width = W * DPR; cv.height = H * DPR; draw(); }
const M = () => (side ? -1 : 1);
// Board -> screen is screen = centre + A·(board - view centre), where A
// scales (and mirrors x on the bottom side, flips y), then turns the picture
// view.r quarter turns clockwise.
function viewMatrix() {
  const a = view.s * M(), d = -view.s;   // before rotation: [a 0; 0 d]
  switch (view.r & 3) {
    case 1: return [0, -d, a, 0];         // (u, v) -> (-v, u)
    case 2: return [-a, 0, 0, -d];
    case 3: return [0, d, -a, 0];         // (u, v) -> (v, -u)
    default: return [a, 0, 0, d];
  }
}
function setT() {
  const [a, c, b, d] = viewMatrix(), k = DPR;   // rows: [a c; b d]
  ctx.setTransform(a * k, b * k, c * k, d * k, (W * k) / 2 - k * (a * view.cx + c * view.cy), (H * k) / 2 - k * (b * view.cx + d * view.cy));
}
const toScr = (x, y) => { const [a, c, b, d] = viewMatrix(), dx = x - view.cx, dy = y - view.cy; return [W / 2 + a * dx + c * dy, H / 2 + b * dx + d * dy]; };
const toBrd = (sx, sy) => {
  const [a, c, b, d] = viewMatrix(), u = sx - W / 2, v = sy - H / 2, det = a * d - b * c;
  return [view.cx + (d * u - c * v) / det, view.cy + (a * v - b * u) / det];
};
// Turn the board view a quarter turn clockwise, keeping the centre.
function rotateView() { if (!B) return; view.r = ((view.r || 0) + 1) & 3; draw(); }

function boardBounds() {
  let x0 = 1e12, y0 = 1e12, x1 = -1e12, y1 = -1e12;
  const o = B.outline;
  for (let i = 0; i < o.length; i += 2) { x0 = Math.min(x0, o[i]); x1 = Math.max(x1, o[i]); y0 = Math.min(y0, o[i + 1]); y1 = Math.max(y1, o[i + 1]); }
  if (x1 <= x0) for (const b of partBox) if (b[2] > b[0]) { x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
  if (x1 <= x0) { x0 = -100000; y0 = -100000; x1 = 100000; y1 = 100000; }
  return [x0, y0, x1, y1];
}
function fit() {
  if (!B) return;
  const [x0, y0, x1, y1] = boardBounds();
  const odd = view.r & 1, bw = odd ? y1 - y0 : x1 - x0, bh = odd ? x1 - x0 : y1 - y0;
  view.cx = (x0 + x1) / 2; view.cy = (y0 + y1) / 2; view.s = Math.min(W / bw, H / bh) * 0.94; draw();
}
const WHEEL_ZOOM = Math.log(1.45) / 100;
const clampScale = (s) => Math.min(Math.max(s, 1e-5), 0.6);

// Animated zoom about a screen point (buttons and +/- keys).
let zoomAnim = 0;
function zoomBy(factor, sx = W / 2, sy = H / 2) {
  if (!B) return;
  cancelAnimationFrame(zoomAnim);
  const [bx, by] = toBrd(sx, sy), s0 = view.s, s1 = clampScale(view.s * factor), t0 = performance.now(), dur = 160;
  const step = (now) => {
    const t = Math.min(1, (now - t0) / dur), e = 1 - (1 - t) ** 3;
    view.s = s0 * Math.pow(s1 / s0, e);
    const [ax, ay] = toBrd(sx, sy); view.cx += bx - ax; view.cy += by - ay;
    interacting(); render();
    if (t < 1) zoomAnim = requestAnimationFrame(step);
  };
  zoomAnim = requestAnimationFrame(step);
}
$('zoomIn').onclick = () => zoomBy(2);
$('zoomOut').onclick = () => zoomBy(0.5);
$('zoomFit').onclick = () => fit();
$('rotateBtn').onclick = () => rotateView();

// Light / dark theme: follows the system until the user picks one.
const systemTheme = () => (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
function applyTheme(t) {
  theme = t; C = THEMES[t];
  document.documentElement.dataset.theme = t;
  const btn = $('themeBtn');
  btn.setAttribute('aria-label', t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
  btn.title = btn.getAttribute('aria-label');
  btn.textContent = t === 'dark' ? '☀' : '☾';
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#0e1210' : '#f4f5f2';
  draw();
}
$('themeBtn').onclick = () => { const t = theme === 'dark' ? 'light' : 'dark'; try { localStorage.setItem('bv.theme', t); } catch {} applyTheme(t); };
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (!localStorage.getItem('bv.theme')) applyTheme(systemTheme()); });
function zoomTo(b, pad = 4) {
  const odd = view.r & 1, bw = Math.max(b[2] - b[0], 3000), bh = Math.max(b[3] - b[1], 3000);
  view.cx = (b[0] + b[2]) / 2; view.cy = (b[1] + b[3]) / 2; view.s = Math.min(W / (odd ? bh : bw), H / (odd ? bw : bh)) / pad; draw();
}

function pinPath(q, path) {
  const w = q[4], h = q[5], x = q[2] - w / 2, y = q[3] - h / 2;
  if (q[6][0] === 'c') { path.moveTo(q[2] + w / 2, q[3]); path.arc(q[2], q[3], Math.min(w, h) / 2, 0, 6.2832); }
  else if (q[6][0] === 'o' || q[6][0] === 'u') { const r = Math.min(w, h) * (q[6][0] === 'o' ? 0.5 : 0.25); path.roundRect(x, y, w, h, r); }
  else path.rect(x, y, w, h);
}

// Rendering
//
// A frame is the static scene (outline, pours, traces, vias, ghost side,
// parts of this side) plus a live overlay (selected net/part, labels,
// measure). Three things keep it fast:
//  1. While zooming or panning, the last full frame is stretched/moved as a
//     picture; a sharp redraw follows ~120 ms after the last input.
//  2. When zoomed out, the static scene is drawn from a cached high-res
//     bitmap of the whole board instead of re-rasterising every object.
//  3. Part outline and pin paths are built once per board, not per frame.
let raf = 0, moving = false, settleTimer = 0, loadGen = 0;
let snap = null;            // { canvas, s, cx, cy, key }
const sceneCache = new Map(); // key -> { canvas, c, x0, y0 }   (at most 2: one per side)
let sidePaths = [];         // per side: { ol, pn, pg, pz }
const CACHE_MAX_DIM = 6144, CACHE_MAX_AREA = 20e6;

function draw() { if (!raf) raf = requestAnimationFrame(render); }

// Call on every zoom/pan input: frames use the moving picture until input stops.
function interacting() {
  moving = true;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => { moving = false; draw(); }, 120);
}

function buildSidePaths() {
  sidePaths = [0, 1].map((sd) => {
    const ol = new Path2D(), pn = new Path2D(), pg = new Path2D(), pz = new Path2D();
    B.parts.forEach((p, pi) => {
      if (p.s !== sd) return; const b = partBox[pi];
      if (p.o.length) for (let i = 0; i < p.o.length; i += 4) { ol.moveTo(p.o[i], p.o[i + 1]); ol.lineTo(p.o[i + 2], p.o[i + 3]); }
      else if (b[2] > b[0]) ol.rect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      for (const q of p.p) { const n = netName[q[1]]; pinPath(q, q[1] === 0 ? pz : n === 'GND' ? pg : pn); }
    });
    return { ol, pn, pg, pz };
  });
}

const staticKey = () => `${theme}|${loadGen}|${side}|${[...show.lay].sort().join(',')}|${+show.pours}${+show.tracks}${+show.vias}${+show.ghost}`;
const sceneKey = () => `${staticKey()}|${sel.net}|${sel.part}|${sel.group || ''}|${W}x${H}@${DPR}|r${view.r}`;

// Static scene in board coordinates. g's transform maps board units to
// device pixels; px = board units per CSS pixel; viaScale = CSS px per unit.
function drawStatic(g, px, viaScale) {
  const o = B.outline;
  g.beginPath(); for (let i = 0; i < o.length; i += 4) { g.moveTo(o[i], o[i + 1]); g.lineTo(o[i + 2], o[i + 3]); }
  g.strokeStyle = C.outline; g.lineWidth = 2 * px; g.stroke();
  const lays = [...show.lay].sort((a, b) => (side ? a - b : b - a));
  if (show.pours) for (const l of lays) { g.globalAlpha = C.pourA; g.fillStyle = lcol(l); g.fill(pourPath[l], 'evenodd'); }
  g.globalAlpha = 1; g.lineCap = 'round';
  if (show.tracks) for (const l of lays) { g.strokeStyle = lcol(l); g.globalAlpha = C.trackA; for (const [w, p] of trkPath[l]) { g.lineWidth = Math.max(w, px); g.stroke(p); } }
  g.globalAlpha = 1;
  // Vias below ~half a pixel are invisible noise; skip them.
  if (show.vias && viaScale > 0.0012) { g.fillStyle = C.via; g.globalAlpha = 0.7; g.fill(viaPath); g.globalAlpha = 1; }
  for (const pass of [1, 0]) {
    const sd = pass ? 1 - side : side; if (pass && !show.ghost) continue;
    const P = sidePaths[sd];
    g.globalAlpha = pass ? C.ghostA : 1;
    g.strokeStyle = C.partOl; g.lineWidth = px * 1.2; g.stroke(P.ol);
    g.fillStyle = '#d2a93b'; g.fill(P.pn); g.fillStyle = '#62707a'; g.fill(P.pg); g.fillStyle = '#3d4440'; g.fill(P.pz);
  }
  g.globalAlpha = 1;
}

// Bitmap of the whole static scene for the current side and layer set.
function getSceneCache() {
  const key = staticKey();
  let c = sceneCache.get(key);
  if (c) return c;
  const [bx0, by0, bx1, by1] = sceneBounds();
  const bw = bx1 - bx0, bh = by1 - by0, scale = cacheScale();
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(bw * scale); canvas.height = Math.ceil(bh * scale);
  const g = canvas.getContext('2d');
  // Row 0 = lowest Y, so the bitmap is upright once drawn through setT()'s Y flip.
  g.setTransform(scale, 0, 0, scale, -bx0 * scale, -by0 * scale);
  drawStatic(g, DPR / scale, scale / DPR);
  // Half-size copies (mipmaps) so zoomed-out frames don't downscale a huge bitmap.
  const levels = [{ canvas, c: scale }];
  while (Math.max(levels.at(-1).canvas.width, levels.at(-1).canvas.height) > 1024) {
    const prev = levels.at(-1), m = document.createElement('canvas');
    m.width = Math.ceil(prev.canvas.width / 2); m.height = Math.ceil(prev.canvas.height / 2);
    const mg = m.getContext('2d'); mg.imageSmoothingQuality = 'high';
    mg.drawImage(prev.canvas, 0, 0, m.width, m.height);
    levels.push({ canvas: m, c: prev.c * (m.width / prev.canvas.width) });
  }
  c = { levels, x0: bx0, y0: by0 };
  if (sceneCache.size >= 2) sceneCache.delete(sceneCache.keys().next().value);
  sceneCache.set(key, c);
  return c;
}

let sceneBoundsCache = null;
function sceneBounds() {
  if (sceneBoundsCache && sceneBoundsCache.gen === loadGen) return sceneBoundsCache.b;
  let [x0, y0, x1, y1] = boardBounds();
  for (const b of partBox) if (b[2] > b[0]) { x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
  const m = 0.01 * Math.max(x1 - x0, y1 - y0);
  const b = [x0 - m, y0 - m, x1 + m, y1 + m];
  sceneBoundsCache = { gen: loadGen, b };
  return b;
}

// Pixels per board unit the scene bitmap gets (bounded by size and area).
function cacheScale() {
  const [x0, y0, x1, y1] = sceneBounds(), bw = x1 - x0, bh = y1 - y0;
  return Math.min(CACHE_MAX_DIM / bw, CACHE_MAX_DIM / bh, Math.sqrt(CACHE_MAX_AREA / (bw * bh)));
}
// The bitmap is good enough while it has about as many pixels per board
// unit as the screen (slight upscaling is not noticeable).
const cacheUsable = () => view.s * DPR <= cacheScale() * 1.15;

function clearCanvas() { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = C.bg; ctx.fillRect(0, 0, cv.width, cv.height); }

// Draw the last full frame moved/scaled to the current view.
function drawSnapshot() {
  const k = view.s / snap.s, [a, c, b, d] = viewMatrix(), ex = snap.cx - view.cx, ey = snap.cy - view.cy;
  const tx = (W / 2) * (1 - k) + a * ex + c * ey;
  const ty = (H / 2) * (1 - k) + b * ex + d * ey;
  clearCanvas();
  ctx.setTransform(k, 0, 0, k, tx * DPR, ty * DPR);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'low';
  ctx.drawImage(snap.canvas, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

function takeSnapshot(key) {
  if (!snap || snap.canvas.width !== cv.width || snap.canvas.height !== cv.height) {
    const c = snap?.canvas || document.createElement('canvas');
    c.width = cv.width; c.height = cv.height;
    snap = { canvas: c };
  }
  const g = snap.canvas.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(cv, 0, 0);
  Object.assign(snap, { s: view.s, cx: view.cx, cy: view.cy, key });
}

function render() {
  raf = 0;
  if (!W || !H || !cv.width || !cv.height) return;   // board pane hidden
  if (!B) { clearCanvas(); return; }
  const key = sceneKey();
  const same = snap && snap.key === key;

  // Nothing but the overlay changed (e.g. measure hover): reuse the last frame.
  if (same && snap.s === view.s && snap.cx === view.cx && snap.cy === view.cy) {
    clearCanvas(); ctx.drawImage(snap.canvas, 0, 0); drawMeasure(); drawPulse(); return;
  }
  // Mid-gesture and a full frame would be expensive: move the picture.
  if (moving && same && !cacheUsable()) { drawSnapshot(); drawMeasure(); drawPulse(); return; }

  clearCanvas();
  setT();
  const px = 1 / view.s;
  if (cacheUsable()) {
    const c = getSceneCache(), need = view.s * DPR;
    // Smallest level that still has about as many pixels as the screen.
    let lv = c.levels[0];
    for (let i = c.levels.length - 1; i >= 0; i--) if (c.levels[i].c * 1.15 >= need) { lv = c.levels[i]; break; }
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = moving ? 'low' : 'high';
    ctx.drawImage(lv.canvas, c.x0, c.y0, lv.canvas.width / lv.c, lv.canvas.height / lv.c);
  } else {
    drawStatic(ctx, px, view.s);
  }
  // selected net
  if (sel.net) {
    const n = sel.net;
    if (!netGeom || netGeom.n !== n) netGeom = buildNetGeom(n);
    ctx.strokeStyle = '#14c8e6'; ctx.lineCap = 'round';
    for (let l = 0; l < B.layers.length; l++) {
      ctx.globalAlpha = show.lay.has(l) ? 1 : 0.55;
      for (const [w, p] of netGeom.tracks[l]) { ctx.lineWidth = Math.max(w, 1.5 * px); ctx.stroke(p); }
    }
    ctx.fillStyle = '#14c8e6'; ctx.globalAlpha = 0.35;
    for (const p of netGeom.pours) if (p) ctx.fill(p, 'evenodd');
    ctx.globalAlpha = 1; ctx.fillStyle = C.netVia; ctx.fill(netGeom.vias);
    if (!netGeom.pins || netGeom.side !== side) {
      const here = new Path2D(), there = new Path2D();
      for (const [pi, qi] of netPins[n]) { const p = B.parts[pi], q = p.p[qi]; pinPath(q, p.s === side || q[6][1] === 't' ? here : there); }
      netGeom.pins = { here, there }; netGeom.side = side;
    }
    const { here, there } = netGeom.pins;
    ctx.fillStyle = '#14c8e6'; ctx.fill(here); ctx.globalAlpha = 0.6; ctx.fill(there); ctx.globalAlpha = 1;
    ctx.strokeStyle = C.netEdge; ctx.lineWidth = 1.5 * px; ctx.stroke(here);
  }
  if (sel.group) {
    ctx.strokeStyle = '#ffb020'; ctx.lineWidth = 2 * px; const m = 4 * px;
    for (const pi of partValues().groups.get(sel.group) || []) {
      const b = partBox[pi]; ctx.globalAlpha = B.parts[pi].s === side ? 1 : 0.35;
      ctx.strokeRect(b[0] - m, b[1] - m, b[2] - b[0] + 2 * m, b[3] - b[1] + 2 * m);
    }
    ctx.globalAlpha = 1;
  }
  if (sel.part >= 0) { const b = partBox[sel.part], m = 8 * px; ctx.strokeStyle = '#ff4f8f'; ctx.lineWidth = 2 * px; ctx.strokeRect(b[0] - m, b[1] - m, b[2] - b[0] + 2 * m, b[3] - b[1] + 2 * m); }
  labels();
  takeSnapshot(key);
  drawMeasure();
  drawPulse();
  const legend = `${side ? 'Bottom (mirrored)' : 'Top'} · ${[...show.lay].map((l) => B.layers[l]).join(', ') || 'no copper layers'}`;
  if ($('legend').textContent !== legend) $('legend').textContent = legend;
}
// Screen rectangles of the part names drawn in the last full frame. A click
// on a name selects that part, even over a large pad, via or pour under it.
let labelHits = { key: '', rects: [] };
const labelKey = () => `${view.s}|${view.cx}|${view.cy}|${side}|${view.r}|${W}x${H}`;
function labelAt(sx, sy) {
  if (labelHits.key !== labelKey()) return -1;
  let best = -1, area = Infinity;
  for (const r of labelHits.rects) {
    if (sx >= r.x0 && sx <= r.x1 && sy >= r.y0 && sy <= r.y1) {
      const a = (r.x1 - r.x0) * (r.y1 - r.y0);
      if (a < area) { area = a; best = r.pi; }   // smallest label wins where they overlap
    }
  }
  return best;
}

function labels() {
  const rects = [];
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const [ax, ay] = toBrd(0, 0), [bx, by] = toBrd(W, H), X0 = Math.min(ax, bx), X1 = Math.max(ax, bx), Y0 = Math.min(ay, by), Y1 = Math.max(ay, by);
  let n = 0;
  B.parts.forEach((p, pi) => {
    if (p.s !== side || n > 700) return; const b = partBox[pi]; if (b[2] < X0 || b[0] > X1 || b[3] < Y0 || b[1] > Y1) return;
    const bw = (b[2] - b[0]) * view.s, bh = (b[3] - b[1]) * view.s, w = view.r & 1 ? bh : bw, h = view.r & 1 ? bw : bh; if (w < 22 && h < 22) return;
    const [sx, sy] = toScr((b[0] + b[2]) / 2, (b[1] + b[3]) / 2), fs = Math.max(9, Math.min(22, (Math.min(w, h * 2.2) / Math.max(3, p.r.length)) * 1.5));
    ctx.font = `600 ${fs}px "IBM Plex Mono",monospace`; ctx.fillStyle = pi === sel.part ? C.labelSel : C.label; ctx.globalAlpha = 0.85; ctx.fillText(p.r, sx, sy); n++;
    const tw = ctx.measureText(p.r).width / 2 + 4, th = fs / 2 + 3;
    rects.push({ pi, x0: sx - tw, y0: sy - th, x1: sx + tw, y1: sy + th });
    if (view.s > 0.02) {
      ctx.font = '10px "IBM Plex Mono",monospace'; ctx.fillStyle = '#0b0d0c'; ctx.globalAlpha = 1;
      for (const q of p.p) { const qs = Math.min(q[4], q[5]) * view.s; if (qs < 14) continue; const [qx, qy] = toScr(q[2], q[3]); ctx.fillText(q[0], qx, qy); }
    }
  });
  ctx.globalAlpha = 1;
  labelHits = { key: labelKey(), rects };
}

// ------------------------------------------------------------ measure tool

const mmOf = (d) => d * UNIT_MM;
function drawMeasure() {
  if (!measure.a) return;
  const [ax, ay] = toScr(...measure.a), b = measure.b || measure.hover;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.strokeStyle = C.measure; ctx.fillStyle = C.measure; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(ax, ay, 4, 0, 6.2832); ctx.fill();
  if (!b) return;
  const [bx, by] = toScr(...b);
  ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); ctx.setLineDash([]);
  ctx.beginPath(); ctx.arc(bx, by, 4, 0, 6.2832); ctx.fill();
  const dx = b[0] - measure.a[0], dy = b[1] - measure.a[1], d = Math.hypot(dx, dy);
  const txt = `${mmOf(d).toFixed(3)} mm · ${(d / 100).toFixed(1)} mil  (Δx ${mmOf(Math.abs(dx)).toFixed(2)}, Δy ${mmOf(Math.abs(dy)).toFixed(2)} mm)`;
  ctx.font = '600 12px "IBM Plex Mono",monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
  const tw = ctx.measureText(txt).width, tx = Math.min((ax + bx) / 2 + 8, W - tw - 8), ty = Math.max((ay + by) / 2 - 6, 18);
  ctx.fillStyle = C.measureBg; ctx.fillRect(tx - 4, ty - 16, tw + 8, 20); ctx.fillStyle = C.measure; ctx.fillText(txt, tx, ty);
}
function snapPoint(sx, sy) {
  const it = hit(sx, sy);
  if (it && it.t === 'pin') { const q = B.parts[it.pi].p[it.qi]; return [q[2], q[3]]; }
  if (it && it.t === 'via') return [B.vias[it.i], B.vias[it.i + 1]];
  return toBrd(sx, sy);
}
function syncMeasureBtn() { $('measure').setAttribute('aria-pressed', measure.on); stage.classList.toggle('measuring', measure.on); }
function toggleMeasure(on = !measure.on) { measure = { on, a: null, b: null }; syncMeasureBtn(); draw(); }
$('measure').onclick = () => toggleMeasure();

// ------------------------------------------------------------ hit testing / selection

function hit(sx, sy) {
  const lp = labelAt(sx, sy);
  if (lp >= 0) return { t: 'part', pi: lp };
  const [x, y] = toBrd(sx, sy), l = grid.get(Math.floor(x / GC) * 100000 + Math.floor(y / GC)) || [];
  let best = null, bs = 1e18; const tol = 4 / view.s;
  for (const it of l) {
    let s = 1e18;
    if (it.t === 'pin') { const p = B.parts[it.pi], q = p.p[it.qi]; if (p.s !== side && q[6][1] !== 't') continue; if (Math.abs(x - q[2]) <= q[4] / 2 + tol && Math.abs(y - q[3]) <= q[5] / 2 + tol) s = 0; }
    else if (it.t === 'via' && show.vias) { const V = B.vias, i = it.i, r = Math.max(V[i + 2], 600) / 2 + tol; if (Math.hypot(x - V[i], y - V[i + 1]) <= r) s = 1; }
    else if (it.t === 'trk' && show.tracks && show.lay.has(it.li)) {
      const T = B.tracks[it.li], i = it.i, dx = T[i + 2] - T[i], dy = T[i + 3] - T[i + 1], L = dx * dx + dy * dy;
      let u = L ? ((x - T[i]) * dx + (y - T[i + 1]) * dy) / L : 0; u = Math.max(0, Math.min(1, u));
      if (Math.hypot(x - T[i] - u * dx, y - T[i + 1] - u * dy) <= T[i + 4] / 2 + tol) s = 2;
    }
    else if (it.t === 'part') { if (B.parts[it.pi].s !== side) continue; const b = partBox[it.pi]; if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) s = 3 + (b[2] - b[0]) * (b[3] - b[1]) * 1e-12; }
    if (s < bs) { bs = s; best = it; }
  }
  return best;
}
const netOf = (it) => (it.t === 'pin' ? B.parts[it.pi].p[it.qi][1] : it.t === 'via' ? B.vias[it.i + 4] : it.t === 'trk' ? B.tracks[it.li][it.i + 5] : 0);

// Back: the parts and nets selected before this one (newest last).
let hist = [], restoring = false;
const selKey = (x) => (x.part >= 0 ? `p${x.part}` : x.net ? `n${x.net}` : x.group ? `g${x.group}` : '');
function pushHistory(next) {
  if (restoring || !selKey(sel) || selKey(sel) === selKey(next)) return;
  if (hist.length && selKey(hist[hist.length - 1]) === selKey(sel)) return;
  hist.push({ ...sel });
  if (hist.length > 100) hist.shift();
  updateBack();
}
function updateBack() {
  const b = $('backBtn'); if (!b) return;
  const prev = hist[hist.length - 1];
  b.disabled = !prev;
  const what = !prev ? '' : prev.part >= 0 ? B.parts[prev.part].r : prev.net ? netName[prev.net] : `all ${groupLabel(prev.group)}`;
  b.title = prev ? `Back to ${what} (Backspace)` : 'Back to the previous part or net (Backspace)';
}
function goBack() {
  if (!B) return;
  let prev;
  while ((prev = hist.pop()) && selKey(prev) === selKey(sel));
  if (!prev) { updateBack(); return; }
  restoring = true;
  try { if (prev.part >= 0) selectPart(prev.part, true); else if (prev.net) selectNet(prev.net, true); else if (prev.group) selectGroup(prev.group); }
  finally { restoring = false; }
  updateBack();
}

function clearSel() {
  pushHistory({ net: 0, part: -1 });
  const had = sel.net || sel.part >= 0 || sel.group;
  sel = { net: 0, part: -1 };
  if (had) showHome();
  syncSchem(false);
  draw();
}

function selectNet(n, focus, from) {
  pushHistory({ net: n, part: -1 });
  sel.net = n; sel.part = -1; sel.group = ''; showNet(n); syncSchem(from !== 'schem');
  if (focus) {
    const L = netPins[n];
    if (L.length) {
      let b = [1e12, 1e12, -1e12, -1e12];
      for (const [pi, qi] of L) { const q = B.parts[pi].p[qi]; b = [Math.min(b[0], q[2]), Math.min(b[1], q[3]), Math.max(b[2], q[2]), Math.max(b[3], q[3])]; }
      const sides = new Set(L.map(([pi]) => B.parts[pi].s)); if (!sides.has(side)) setSide([...sides][0]);
      zoomTo(b, 1.25);
    }
  }
  draw();
}
function selectPart(pi, focus, from) {
  pushHistory({ net: 0, part: pi });
  sel.part = pi; sel.net = 0; sel.group = ''; showPart(pi); syncSchem(from !== 'schem');
  if (focus) { if (B.parts[pi].s !== side) setSide(B.parts[pi].s); zoomTo(partBox[pi], 5); pulseAt(partBox[pi]); }
  draw();
}

// ------------------------------------------------------------ same-value parts
// A part's value: from the board file when it carries one (Dell/Compal
// GenCAD and Allegro files hold e.g. "0_0402_5%" or "0.22U_0201_6.3V6M"),
// else read off the schematic next to the part's name. Parts with no value
// anywhere are grouped by footprint instead.
const VALUE_LIKE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[A-Za-z]*_\d{4}_|[kKmMR]?(?:ohms?|Ω)|[kKmMR](?:$|[_ /])|[pnuµμ][fFhH]?(?:$|[_ /])|[fF](?:$|[_ /]))/i;
let valCache = null;
function partValues() {
  const key = `${S.gen}|${S.indexed}`;
  if (valCache && valCache.B === B && valCache.key === key) return valCache;
  // Only two-pin parts (resistors, capacitors, inductors…) take a value from
  // the schematic; next to a transistor or IC the nearest "value" is too
  // often a neighbour's.
  const fromSchem = S.indexed ? S.valuesFor(new Set(B.parts.filter((p) => p.p.length === 2).map((p) => p.r))) : new Map();
  const val = B.parts.map((p) => (p.d && VALUE_LIKE.test(p.d) ? { v: p.d, src: 'board' } : fromSchem.has(p.r) ? { v: fromSchem.get(p.r), src: 'schem' } : null));
  const keyOf = (pi) => { const x = val[pi]; return x ? 'v:' + normValue(x.v) : 'f:' + (B.parts[pi].f || B.parts[pi].d || '?').replace(/_B$/, ''); };
  const groups = new Map();
  B.parts.forEach((p, pi) => { if (!p.p.length) return; const k = keyOf(pi); let g = groups.get(k); if (!g) groups.set(k, (g = [])); g.push(pi); });
  valCache = { B, key, val, keyOf, groups };
  return valCache;
}
// "0ohm", "0 Ohm", "0Ω" and "0R" are the same value; so are "0.1UF" and "0.1uF".
const normValue = (v) => v.trim().toLowerCase().replace(/\s+/g, '').replace(/(ohms?|ω)(?=$|[_/])/, '').replace(/^(\d+(?:\.\d+)?)r(?=$|[_/])/, '$1').replace(/^(\.\d)/, '0$1');
function groupLabel(k) {
  if (!k) return '';
  if (k.startsWith('f:')) return `${k.slice(2)} parts`;
  const pv = partValues(); const pi = (pv.groups.get(k) || [])[0];
  return pi >= 0 && pv.val[pi] ? pv.val[pi].v : k.slice(2);
}
function groupRow(pi) {
  if (!B.parts[pi].p.length) return '';
  const pv = partValues(), x = pv.val[pi], k = pv.keyOf(pi), n = (pv.groups.get(k) || []).length;
  const link = `<a data-group="${esc(k)}" title="Highlight them all on the board">${n} on this board</a>`;
  if (x) return `<b>Value</b><span class="mono">${esc(x.v)}${x.src === 'schem' ? ' <span class="gnd" title="Read next to the part on the schematic: right for about 98% of parts, so check it there before relying on it">(from schematic)</span>' : ''}</span><b>Same value</b><span>${link}</span>`;
  return `<b>Same footprint</b><span>${link}${S.loaded && !S.indexed ? ' <span class="gnd">(value: schematic still indexing)</span>' : ''}</span>`;
}
function selectGroup(k) {
  const L = partValues().groups.get(k);
  if (!L) return;
  pushHistory({ net: 0, part: -1, group: k });
  sel = { net: 0, part: -1, group: k };
  showGroup(k); syncSchem(false);
  if (!L.some((pi) => B.parts[pi].s === side)) setSide(B.parts[L[0]].s);
  draw();
}
function showGroup(k) {
  const L = partValues().groups.get(k).slice().sort((a, b) => B.parts[a].r.localeCompare(B.parts[b].r, undefined, { numeric: true }));
  const top = L.filter((pi) => !B.parts[pi].s).length;
  const what = k.startsWith('f:') ? 'with this footprint' : 'with this value';
  $('info').innerHTML = `<h2>${esc(groupLabel(k))}</h2><div class="sub">${L.length} parts ${what} · ${top} top · ${L.length - top} bottom. Outlined in amber on the board; dimmer ones are on the other side.</div>
  <table>${L.map((pi) => { const p = B.parts[pi]; return `<tr><td>${p.s ? 'Bot' : 'Top'}</td><td><a data-part="${pi}">${esc(p.r)}</a> <span class="gnd">${esc(p.f || p.d)}</span></td></tr>`; }).join('')}</table>`;
}

// Brief ring that closes in on a part after jumping to it.
let pulse = null;
function pulseAt(box) { pulse = { box, t0: performance.now() }; draw(); }
function drawPulse() {
  if (!pulse) return;
  const t = (performance.now() - pulse.t0) / 700;
  if (t >= 1) { pulse = null; return; }
  const b = pulse.box, [x0, y0] = toScr(b[0], b[1]), [x1, y1] = toScr(b[2], b[3]);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, r0 = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / 2 + 6;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.strokeStyle = '#ff4f8f'; ctx.lineWidth = 3; ctx.globalAlpha = 1 - t;
  ctx.beginPath(); ctx.arc(cx, cy, r0 + 120 * (1 - t) ** 2, 0, 6.2832); ctx.stroke();
  ctx.globalAlpha = 1;
  draw();
}
const nl = (n) => (n ? `<a data-net="${n}" class="${netName[n] === 'GND' ? 'gnd' : ''}">${esc(netName[n])}</a>${notes[netName[n]] ? ' <span class="note-flag" title="Has a note">●</span>' : ''}` : '<span class="gnd">—</span>');

function showPart(pi) {
  const p = B.parts[pi];
  const sorted = p.p.map((q, i) => i).sort((a, b) => String(p.p[a][0]).localeCompare(String(p.p[b][0]), undefined, { numeric: true }));
  $('info').innerHTML = `<h2><a class="locate" data-part="${pi}" title="Show ${esc(p.r)} on the board">${esc(p.r)}<span aria-hidden="true"> ⌖</span></a></h2><div class="sub">${esc(p.d)}</div><div class="kv"><b>Footprint</b><span class="mono">${esc(p.f)}</span><b>Side</b><span>${p.s ? 'Bottom' : 'Top'}</span><b>Rotation</b><span>${p.a}°</span><b>Pins</b><span>${p.p.length}</span>${groupRow(pi)}${schemRow(p.r)}</div>
  <table>${sorted.map((i) => { const q = p.p[i]; return `<tr><td>${esc(q[0] || '·')}</td><td>${nl(q[1])}</td></tr>`; }).join('')}</table>`;
}
function showNet(n) {
  const L = netPins[n].slice().sort((a, b) => B.parts[a[0]].r.localeCompare(B.parts[b[0]].r, undefined, { numeric: true }));
  const big = L.length > 400;
  let vias = 0; const V = B.vias; for (let i = 4; i < V.length; i += 5) if (V[i] === n) vias++;
  let tl = 0; const lay = new Set();
  for (let l = 0; l < B.layers.length; l++) { const T = B.tracks[l] || []; for (let i = 0; i < T.length; i += 6) if (T[i + 5] === n) { tl += Math.hypot(T[i + 2] - T[i], T[i + 3] - T[i + 1]); lay.add(B.layers[l]); } }
  const name = netName[n], note = notes[name]?.text || '';
  $('info').innerHTML = `<h2><a class="locate" data-net="${n}" title="Show this net on the board">${esc(name)}<span aria-hidden="true"> ⌖</span></a></h2><div class="sub">${L.length} pins${B.stats.vias || B.stats.trackSegments ? ` · ${vias} vias · ${mmOf(tl).toFixed(1)} mm of trace${lay.size ? ' on ' + esc([...lay].join(', ')) : ''}` : ''}</div>
  ${schemRow(name) ? `<div class="kv">${schemRow(name)}</div>` : ''}
  <label class="sub" for="noteText">Notes (diode mode, voltage, resistance…) — kept in this browser only</label>
  <textarea id="noteText" data-net="${esc(name)}" placeholder="e.g. 0.452 V diode · 3.3 V in S0 · 0 V in S5">${esc(note)}</textarea>
  <p class="sub">Cyan pins are on this side; dimmer cyan are on the other side.</p>
  <table>${(big ? L.slice(0, 400) : L).map(([pi, qi]) => { const p = B.parts[pi]; return `<tr><td>${p.s ? 'Bot' : 'Top'}</td><td><a data-part="${pi}">${esc(p.r)}</a>.${esc(p.p[qi][0])} <span class="gnd">${esc(p.d)}</span></td></tr>`; }).join('')}</table>${big ? `<p class="sub">Showing 400 of ${L.length}.</p>` : ''}`;
}
$('info').addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (a && a.dataset.sw) { showInSchem(a.dataset.sw, +a.dataset.sp); return; }
  if (a) { if (a.dataset.net) selectNet(+a.dataset.net, true); else if (a.dataset.part) selectPart(+a.dataset.part, true); else if (a.dataset.group) selectGroup(a.dataset.group); return; }
  const btn = e.target.closest('button[data-act]');
  if (btn && btn.dataset.act === 'xzzkey') { reopenWithXzzKey(); return; }
  if (btn) noteAction(btn.dataset.act);
});

function reopenWithXzzKey() {
  const ent = activeBrd;
  const k = askXzzKey(false);
  if (!k || !ent) return;
  session.splice(session.indexOf(ent), 1);
  if (activeBrd === ent) activeBrd = null;
  openFile(ent.file, { xzzKey: k });
}

function setSide(s) {
  side = s; $('sTop').setAttribute('aria-pressed', !s); $('sBot').setAttribute('aria-pressed', !!s);
  const outer = s ? B.layers.length - 1 : 0;
  if (show.lay.size <= 1) { show.lay = new Set([outer]); syncLayers(); }
  draw();
}
$('sTop').onclick = () => setSide(0); $('sBot').onclick = () => setSide(1); $('fit').onclick = () => fit();

// ------------------------------------------------------------ pointer

const pts = new Map(); let drag = null, moved = false;
stage.addEventListener('pointerdown', (e) => {
  if (!B || e.target !== cv) return;
  stage.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.offsetX, e.offsetY]); moved = false; drag = { x: e.offsetX, y: e.offsetY, cx: view.cx, cy: view.cy };
  if (pts.size === 2) { const [a, b] = [...pts.values()]; drag.pd = Math.hypot(a[0] - b[0], a[1] - b[1]); drag.ps = view.s; drag.mid = toBrd((a[0] + b[0]) / 2, (a[1] + b[1]) / 2); }
});
stage.addEventListener('pointermove', (e) => {
  if (!B) return;
  const [x, y] = toBrd(e.offsetX, e.offsetY); $('coord').textContent = `${mmOf(x).toFixed(2)}, ${mmOf(y).toFixed(2)} mm`;
  if (pts.has(e.pointerId)) pts.set(e.pointerId, [e.offsetX, e.offsetY]);
  if (drag && pts.size === 2 && drag.pd) { const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); view.s = (drag.ps * d) / drag.pd; const [mx, my] = toBrd((a[0] + b[0]) / 2, (a[1] + b[1]) / 2); view.cx += drag.mid[0] - mx; view.cy += drag.mid[1] - my; moved = true; interacting(); draw(); return; }
  if (drag && pts.size === 1) { const dx = e.offsetX - drag.x, dy = e.offsetY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 3) moved = true; if (moved) { const [ax, ay] = toBrd(W / 2, H / 2), [bx, by] = toBrd(W / 2 + dx, H / 2 + dy); view.cx = drag.cx - (bx - ax); view.cy = drag.cy - (by - ay); interacting(); draw(); } return; }
  if (measure.on && measure.a && !measure.b) { measure.hover = snapPoint(e.offsetX, e.offsetY); draw(); }
  const it = hit(e.offsetX, e.offsetY), tip = $('tip');
  if (!it) { tip.style.display = 'none'; return; }
  let t = '';
  if (it.t === 'pin') { const p = B.parts[it.pi], q = p.p[it.qi]; t = `${p.r}.${q[0]}  ${netName[q[1]] || '(no net)'}`; }
  else if (it.t === 'part') { const p = B.parts[it.pi]; t = `${p.r}  ${p.d}`; }
  else t = `${it.t === 'via' ? 'via' : 'trace ' + B.layers[it.li]}  ${netName[netOf(it)]}`;
  tip.textContent = t; tip.style.display = 'block'; tip.style.left = Math.min(e.offsetX + 14, W - tip.offsetWidth - 4) + 'px'; tip.style.top = e.offsetY + 16 + 'px';
});
const up = (e) => {
  pts.delete(e.pointerId);
  if (pts.size === 0) {
    if (drag && !moved && B) {
      if (measure.on) {
        const p = snapPoint(e.offsetX, e.offsetY);
        if (!measure.a || measure.b) measure = { on: true, a: p, b: null }; else measure.b = p;
        draw();
      } else {
        const it = hit(e.offsetX, e.offsetY);
        if (!it) { clearSel(); } else if (it.t === 'part') selectPart(it.pi, false); else selectNet(netOf(it), false);
      }
    }
    drag = null;
  } else if (pts.size === 1) { const [p] = [...pts.values()]; drag = { x: p[0], y: p[1], cx: view.cx, cy: view.cy }; }
};
stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
stage.addEventListener('pointerleave', () => ($('tip').style.display = 'none'));
stage.addEventListener('wheel', (e) => {
  if (!B) return;
  e.preventDefault(); const [bx, by] = toBrd(e.offsetX, e.offsetY);
  // deltaY is pixels (Chrome/Edge/Safari), lines (Firefox) or pages. One mouse
  // notch (~100 px) zooms about 1.45x; trackpad pinches send small deltas.
  let dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? H : 1);
  dy = Math.max(-300, Math.min(300, dy));
  view.s *= Math.exp(-dy * WHEEL_ZOOM); view.s = clampScale(view.s);
  const [ax, ay] = toBrd(e.offsetX, e.offsetY); view.cx += bx - ax; view.cy += by - ay; interacting(); draw();
}, { passive: false });

// ------------------------------------------------------------ search

let hits = [], hi = 0; const q = $('q'), sg = $('sugg');
function doSearch() {
  if (!B && pdfBoard) return pdfSearch();
  if (!B) return;
  const s = q.value.trim().toUpperCase(); if (!s) { sg.style.display = 'none'; return; } hits = [];
  B.parts.forEach((p, i) => { const r = p.r.toUpperCase(); if (r === s) hits.unshift({ t: 'part', i, sc: 0 }); else if (r.startsWith(s)) hits.push({ t: 'part', i, sc: 1 + r.length }); });
  netName.forEach((n, i) => { if (!i) return; const u = n.toUpperCase(); if (u === s) hits.unshift({ t: 'net', i, sc: 0 }); else if (u.includes(s)) hits.push({ t: 'net', i, sc: (u.startsWith(s) ? 2 : 5) + u.length * 0.01 }); });
  hits.sort((a, b) => a.sc - b.sc); hits = hits.slice(0, 40); hi = 0;
  sg.innerHTML = hits.map((h, k) => h.t === 'part'
    ? `<div data-k="${k}"><span class="mono">${esc(B.parts[h.i].r)}</span><small>${esc(B.parts[h.i].d)}</small></div>`
    : `<div data-k="${k}"><span class="mono">${esc(netName[h.i])}${notes[netName[h.i]] ? ' <span class="note-flag">●</span>' : ''}</span><small>net · ${netPins[h.i].length} pins</small></div>`).join('') || '<div><small>No match</small></div>';
  sg.style.display = 'block'; mark();
}
function mark() { [...sg.children].forEach((c, k) => c.classList.toggle('on', k === hi)); }
function pick(k) {
  const h = hits[k]; if (!h) return; sg.style.display = 'none'; q.blur();
  if (h.t === 'pdfpart') pickPdfPart(h.w, 'search'); else if (h.t === 'part') selectPart(h.i, true); else selectNet(h.i, true);
}
q.addEventListener('input', doSearch); q.addEventListener('focus', doSearch);
q.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { hi = Math.min(hi + 1, hits.length - 1); mark(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { hi = Math.max(hi - 1, 0); mark(); e.preventDefault(); }
  else if (e.key === 'Enter') pick(hi);
  else if (e.key === 'Escape') { sg.style.display = 'none'; q.blur(); }
});
sg.addEventListener('pointerdown', (e) => { const d = e.target.closest('[data-k]'); if (d) { e.preventDefault(); pick(+d.dataset.k); } });
q.addEventListener('blur', () => setTimeout(() => (sg.style.display = 'none'), 150));

document.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'TEXTAREA' && e.key === 'Escape') { e.target.blur(); return; }
  if (menuOpen && e.key === 'Escape' && (B || pdfBoard || S.loaded)) { closeMenu(); return; }
  if (e.target === q || tag === 'TEXTAREA' || tag === 'INPUT') return;
  if (B && ((e.altKey && e.key === 'ArrowLeft') || (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey))) { e.preventDefault(); goBack(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) { if ((e.ctrlKey || e.metaKey) && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); $('file').click(); } return; }
  if (e.key === 'o' || e.key === 'O') { menuOpen ? closeMenu() : showMenu(); return; }
  if ((e.key === 's' || e.key === 'S') && S.loaded) { setView({ board: 'split', split: 'schem', schem: 'board' }[viewMode]); return; }
  if ((e.key === 'PageDown' || e.key === 'PageUp') && S.loaded && viewMode !== 'board') { S.gotoPage(S.page + (e.key === 'PageDown' ? 1 : -1)); e.preventDefault(); return; }
  if (!B && pdfBoard) {
    if (e.key === '/') { e.preventDefault(); q.focus(); }
    else if (e.key === 'Escape') pickPdfPart('', 'clear');
    return;
  }
  if (!B) return;
  if (e.key === '/') { e.preventDefault(); q.focus(); }
  else if (e.key === 'f' || e.key === 'F') fit();
  else if (e.key === 'r' || e.key === 'R') rotateView();
  else if (e.key === 'b' || e.key === 'B') setSide(1 - side);
  else if (e.key === 'm' || e.key === 'M') toggleMeasure();
  else if (e.key === '+' || e.key === '=') zoomBy(2);
  else if (e.key === '-' || e.key === '_') zoomBy(0.5);
  else if (e.key === 'Escape') { if (measure.on) toggleMeasure(false); clearSel(); }
});

// The mouse's back button goes back a selection rather than leaving the page.
document.addEventListener('mouseup', (e) => { if (e.button === 3 && B) { e.preventDefault(); goBack(); } });
$('backBtn').onclick = goBack;

new ResizeObserver(resize).observe(stage);

// ------------------------------------------------------------ net notes (localStorage, per board)

const notesKey = () => `bv.notes.${boardId}`;
function loadNotes() { try { return JSON.parse(localStorage.getItem(notesKey()) || '{}'); } catch { return {}; } }
function saveNotes() { try { if (Object.keys(notes).length) localStorage.setItem(notesKey(), JSON.stringify(notes)); else localStorage.removeItem(notesKey()); } catch {} }
let noteTimer = 0;
$('info').addEventListener('input', (e) => {
  if (e.target.id !== 'noteText') return;
  const name = e.target.dataset.net, text = e.target.value;
  if (text.trim()) notes[name] = { text, updated: new Date().toISOString() }; else delete notes[name];
  clearTimeout(noteTimer); noteTimer = setTimeout(saveNotes, 300);
});
function notesSummary() {
  const names = Object.keys(notes).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const idx = new Map(netName.map((n, i) => [n, i]));
  const list = names.map((n) => idx.has(n) ? `<tr><td></td><td><a data-net="${idx.get(n)}">${esc(n)}</a> <span class="gnd">${esc(notes[n].text.split('\n')[0].slice(0, 60))}</span></td></tr>` : '').join('');
  return `<h2 style="font-size:16px;margin-top:18px">Net notes</h2>
    <p>${names.length ? `${names.length} note${names.length > 1 ? 's' : ''} on this board.` : 'Select a net to add diode-mode readings or voltages. Notes stay in this browser.'}</p>
    ${list ? `<table>${list}</table>` : ''}
    <div class="row"><button class="tb" data-act="export" ${names.length ? '' : 'disabled'}>Export notes</button><button class="tb" data-act="import">Import notes</button></div>`;
}
function noteAction(act) {
  if (act === 'export') {
    const blob = new Blob([JSON.stringify({ app: 'brd-viewer', board: boardTitle, boardId, exported: new Date().toISOString(), notes }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${boardTitle}-net-notes.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } else if (act === 'import') {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json';
    inp.onchange = async () => {
      try {
        const d = JSON.parse(await inp.files[0].text());
        let n = 0; for (const [k, v] of Object.entries(d.notes || {})) if (v && typeof v.text === 'string') { notes[k] = { text: v.text, updated: v.updated || new Date().toISOString() }; n++; }
        saveNotes(); toast(`Imported ${n} note${n === 1 ? '' : 's'}${d.boardId && d.boardId !== boardId ? ' (from a different board file)' : ''}.`);
        if ($('boardInfo')) $('boardInfo').innerHTML = boardSummary();
      } catch { toast('That file is not a notes export.'); }
    };
    inp.click();
  }
}

// ------------------------------------------------------------ recent files (IndexedDB, opt-in)

const remember = () => localStorage.getItem('bv.remember') === '1';
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('brd-viewer', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('recent', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('recent', mode), st = t.objectStore('recent'); let out;
    Promise.resolve(fn(st)).then((v) => (out = v));
    t.oncomplete = () => { db.close(); res(out); }; t.onerror = () => { db.close(); rej(t.error); };
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function listRecent() { if (!('indexedDB' in self)) return []; const all = await tx('readonly', (st) => req(st.getAll())); return (all || []).sort((a, b) => b.opened - a.opened); }
// Each record is one file. A board record may name its schematic (pdf: id);
// the list shows such a pair as one entry and opens both files together.
const RECENT_GROUPS = 6;
async function saveRecent(file, { pdf, kind } = {}) {
  const id = fileId(file);
  const old = await tx('readonly', (st) => req(st.get(id))).catch(() => null);
  const rec = { id, name: file.name, size: file.size, opened: Date.now(), blob: file, kind: kind || (isPdf(file) ? 'pdf' : 'brd') };
  // Keep an existing pairing unless a new one is given.
  if (rec.kind === 'brd') rec.pdf = pdf || old?.pdf || null;
  await tx('readwrite', (st) => st.put(rec));
  await pruneRecent();
  renderRecent();
}
async function pairRecent(brdId, pdfId) {
  const b = await tx('readonly', (st) => req(st.get(brdId))).catch(() => null);
  if (!b || b.pdf === pdfId) return;
  b.pdf = pdfId; b.opened = Date.now();
  await tx('readwrite', (st) => st.put(b));
  renderRecent();
}
// Board + its schematic count as one entry; schematics not paired with any
// listed board stand alone. Newest first.
function recentGroups(all) {
  const byId = new Map(all.map((r) => [r.id, r]));
  const used = new Set(), groups = [];
  for (const r of all) if ((r.kind || 'brd') === 'brd') {
    const pdf = r.pdf && byId.get(r.pdf);
    if (pdf) used.add(pdf.id);
    groups.push({ brd: r, pdf: pdf || null, opened: Math.max(r.opened, pdf?.opened || 0) });
  }
  for (const r of all) if (r.kind === 'pdf' && !used.has(r.id)) groups.push({ brd: null, pdf: r, opened: r.opened });
  return groups.sort((a, b) => b.opened - a.opened);
}
async function pruneRecent() {
  const groups = recentGroups(await listRecent());
  const keep = new Set();
  for (const g of groups.slice(0, RECENT_GROUPS)) { if (g.brd) keep.add(g.brd.id); if (g.pdf) keep.add(g.pdf.id); }
  for (const g of groups.slice(RECENT_GROUPS)) for (const r of [g.brd, g.pdf]) if (r && !keep.has(r.id)) await tx('readwrite', (st) => st.delete(r.id));
}
async function renderRecent() {
  const el = $('recent');
  if (!remember()) { el.innerHTML = ''; return; }
  const groups = recentGroups(await listRecent().catch(() => []));
  const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;
  el.innerHTML = groups.map((g) => {
    const ids = [g.brd?.id, g.pdf?.id].filter(Boolean).map(esc).join('\n');
    const label = g.brd && g.pdf
      ? `${esc(g.brd.name)} <span class="x">+ ${esc(g.pdf.name)} · ${mb(g.brd.size + g.pdf.size)}</span>`
      : `${esc((g.brd || g.pdf).name)} <span class="x">${mb((g.brd || g.pdf).size)}</span>`;
    const title = g.brd && g.pdf ? `Open ${esc(g.brd.name)} with its schematic` : `Open ${esc((g.brd || g.pdf).name)}`;
    return `<div><button data-open="${ids}" title="${title}">${label}</button><button class="x" data-del="${ids}" aria-label="Forget">✕</button></div>`;
  }).join('');
}
$('recent').addEventListener('click', async (e) => {
  const o = e.target.closest('[data-open]'), d = e.target.closest('[data-del]');
  if (d) {
    for (const id of d.dataset.del.split('\n')) await tx('readwrite', (st) => st.delete(id));
    renderRecent();
  } else if (o) {
    const files = [];
    for (const id of o.dataset.open.split('\n')) {
      const r = await tx('readonly', (st) => req(st.get(id)));
      if (r) files.push(new File([r.blob], r.name, { lastModified: Number(r.id.split('|').at(-1)) || Date.now() }));
    }
    if (files.length) openAny(files);
  }
});
$('remember').checked = remember();
$('remember').addEventListener('change', async (e) => {
  localStorage.setItem('bv.remember', e.target.checked ? '1' : '0');
  if (!e.target.checked) {
    await tx('readwrite', (st) => st.clear()).catch(() => {});
    toast('Recent files removed from this device.');
  }
  renderRecent();
});
renderRecent();

// ------------------------------------------------------------ schematic

let viewMode = 'board', schemName = '', schemMatch = null;
const S = createSchematic($('schem'), {
  // Which schematic words are clickable: refdes and named nets on the board.
  link(word) {
    if (!B && pdfBoard) { const w = pdfBoardWord(word); return w ? { label: `${w} — click to show on the board view` } : null; }
    if (!B) return null;
    const pi = partOfWord(word);
    if (pi >= 0) { const p = B.parts[pi]; return { label: `${p.r} · ${p.d || p.f} — click to show on the board` }; }
    if (netIdx.has(word)) { const n = netIdx.get(word); return { label: `${word} · net, ${netPins[n].length} pins — click to show on the board` }; }
    return null;
  },
  pick(word) {
    if (!B && pdfBoard) { const w = pdfBoardWord(word); if (w) pickPdfPart(w, 'schem'); return; }
    const pi = partOfWord(word);
    if (pi >= 0) selectPart(pi, viewMode !== 'schem', 'schem');
    else if (netIdx.has(word)) selectNet(netIdx.get(word), viewMode !== 'schem', 'schem');
  },
  status: (t) => S.setMessage(t),
  copied: (t) => toast(`Copied ${t.length > 60 ? t.slice(0, 57) + '…' : t}`),
  indexed() {
    updateSchemMatch();
    if (sel.part >= 0) showPart(sel.part); else if (sel.net) showNet(sel.net); else if (sel.group && partValues().groups.has(sel.group)) showGroup(sel.group); else if (pdfSel) showPdfPart(pdfSel); else if (B || pdfBoard) showHome();
    syncSchem(true);
  },
});

// Schematic words for a part: its refdes plus section names of multi-part
// symbols (UH2A, UH2B, …). A word that is itself a refdes is never a section.
function partOfWord(word) {
  if (refIdx.has(word)) return refIdx.get(word);
  const m = /^(.*\d)([A-Z])$/.exec(word);
  return m && refIdx.has(m[1]) && !netIdx.has(word) ? refIdx.get(m[1]) : -1;
}
function partWords(ref) {
  const w = [ref];
  for (let c = 65; c <= 90; c++) { const v = ref + String.fromCharCode(c); if (S.has(v) && !refIdx.has(v) && !netIdx.has(v)) w.push(v); }
  return w;
}
const selWords = () => (sel.part >= 0 ? partWords(B.parts[sel.part].r) : sel.net ? [netName[sel.net]] : []);

async function openSchematic(file) {
  const id = fileId(file);
  closeMenu();
  if (activePdf?.id === id && S.loaded) { if (viewMode === 'board') setView('split'); return; }
  let ent = session.find((x) => x.kind === 'pdf' && x.id === id);
  if (!ent) { ent = { id, kind: 'pdf', name: file.name, size: file.size, file }; session.push(ent); }
  activePdf = ent;
  // A schematic opened while a board is shown belongs to that board (unless
  // it came together with a board that is still loading).
  if (activeBrd && pendingPair !== id) activeBrd.pdfId = id;
  updateDrop();
  schemName = file.name.replace(/\.pdf$/i, ''); schemMatch = null;
  document.body.classList.add('has-schem');
  if (viewMode === 'board') setView(B || worker || pdfBoard ? 'split' : 'schem');
  try {
    await S.open(file);
    if (remember()) {
      await saveRecent(file).catch(() => {});
      if (activeBrd?.pdfId === id) pairRecent(activeBrd.id, id).catch(() => {});
    }
  } catch (err) {
    S.setMessage('');
    toast(`Could not open the schematic: ${err.message || err}`);
    if (!S.loaded) { document.body.classList.remove('has-schem'); setView('board'); }
  }
}

function setView(m) {
  viewMode = m;
  document.body.dataset.view = m;
  for (const [id, v] of [['vBoard', 'board'], ['vSplit', 'split'], ['vSchem', 'schem']]) $(id).setAttribute('aria-pressed', m === v);
  requestAnimationFrame(() => { if (m !== 'board') S.relayout(); });
}
$('vBoard').onclick = () => setView('board');
$('vSplit').onclick = () => setView('split');
$('vSchem').onclick = () => setView('schem');

// Selection changed: mark it in the schematic and, if the schematic is
// visible, bring an occurrence into view (unless the click came from there).
async function syncSchem(follow) {
  if (!S.loaded) return;
  const words = selWords();
  const color = sel.part >= 0 ? '#ff4f8f' : '#14c8e6';
  const label = sel.part >= 0 ? B.parts[sel.part].r : sel.net ? netName[sel.net] : '';
  S.setMarks(words.map((word) => ({ word, color })));
  // The selection also goes into the schematic's find box, so its arrows /
  // Enter step through every place it appears.
  S.setFind(label, words);
  if (words.length && follow && viewMode !== 'board') {
    const at = await S.focus(words, { color });
    if (at) S.setFind(label, words, at);
  }
}

function showInSchem(word, page) {
  if (viewMode === 'board') setView('split');
  const words = sel.part >= 0 && B.parts[sel.part].r === word ? partWords(word) : [word];
  requestAnimationFrame(() => S.focus(words, { page, color: sel.part >= 0 ? '#ff4f8f' : '#14c8e6' }));
}

function schemRow(word) {
  if (!S.loaded || !word) return '';
  const pages = S.pagesFor(refIdx.has(word) || (pdfBoard && !B) ? partWords(word) : [word]);
  if (!pages.size) return `<b>Schematic</b><span class="gnd">${S.indexed ? 'not found' : 'indexing…'}</span>`;
  const chips = [...pages].sort((a, b) => a[0] - b[0]).map(([p, n]) => `<a class="chip" data-sw="${esc(word)}" data-sp="${p}" title="Show on schematic page ${p}">p.${p}${n > 1 ? ` ×${n}` : ''}</a>`).join('');
  return `<b>Schematic</b><span class="chips">${chips}</span>`;
}

function updateSchemMatch() {
  if (!B && pdfBoard && S.indexed && BP.indexed) {
    const refs = [...BP.words()].filter((w) => REFDES.test(w));
    schemMatch = { parts: refs.filter((r) => S.has(r) || partWords(r).length > 1).length, total: refs.length };
    return;
  }
  if (!B || !S.indexed) { schemMatch = null; return; }
  let parts = 0; for (const r of refIdx.keys()) if (S.has(r)) parts++;
  schemMatch = { parts, total: refIdx.size };
}
function schemSummary() {
  if (!S.loaded) return '';
  updateSchemMatch();   // cheap; always current (both PDFs may still be indexing)
  const m = schemMatch;
  const warn = m && m.total && m.parts / m.total < 0.5 ? ' <b>Few parts match: is this the schematic for this board?</b>' : '';
  return `<p><b>Schematic:</b> ${esc(schemName)}${m ? `${m.total ? ` — ${fmt(m.parts)} of ${fmt(m.total)} parts found in it.` : '.'}${warn} Click a part or net name in the schematic to find it on the board; selecting on the board finds it in the schematic. <kbd>S</kbd> switches views.` : ' — indexing text…'}</p>`;
}

// ------------------------------------------------------------ boardview PDFs

// A boardview supplied as a PDF (a drawing of each side with part names)
// opens in a second PDF viewer in the board pane. It has no nets, so it is
// linked to the schematic by part name only.
let pdfBoard = null, pdfSel = '';
const pboardEl = document.createElement('section');
pboardEl.id = 'pboard'; pboardEl.setAttribute('aria-label', 'Board view (PDF)');
pboardEl.innerHTML = $('schem').innerHTML;
pboardEl.querySelector('.sfind').placeholder = 'Find on board view';
$('stage').append(pboardEl);

// "C5001C5036" -> C5001, C5036
const splitRefs = (t) => {
  if (REFDES.test(t) || !/^(?:[A-Z]{1,6}\d{1,6}){2,}$/.test(t)) return null;
  const out = []; const re = /[A-Z]{1,6}\d{1,6}/g; let m;
  while ((m = re.exec(t))) out.push([m[0], m.index]);
  return out;
};
const BP = createSchematic(pboardEl, {
  noun: 'board view',
  split: splitRefs,
  link: (word) => (REFDES.test(word) ? { label: `${word} — click to find it in the schematic` } : null),
  pick: (word) => pickPdfPart(word, 'board'),
  status: (t) => BP.setMessage(t),
  copied: (t) => toast(`Copied ${t.length > 60 ? t.slice(0, 57) + '…' : t}`),
  indexed() { schemMatch = null; if (pdfSel) showPdfPart(pdfSel); else showHome(); },
});

// A schematic word that names a part on the board view (sections too: UH2A -> UH2).
function pdfBoardWord(word) {
  if (BP.has(word)) return word;
  const m = /^(.*\d)([A-Z])$/.exec(word);
  return m && BP.has(m[1]) ? m[1] : '';
}

async function openPdfBoard(file) {
  const id = fileId(file);
  closeMenu();
  rememberView();
  let ent = session.find((x) => x.kind === 'brd' && x.id === id);
  if (!ent) { ent = { id, kind: 'brd', pdfBoard: true, name: file.name, size: file.size, file }; session.push(ent); }
  if (pendingPair) { ent.pdfId = pendingPair; pendingPair = null; }
  activeBrd = ent;
  B = null; sel = { net: 0, part: -1 }; pdfSel = '';
  pdfBoard = { name: file.name };
  document.body.classList.remove('loaded'); document.body.classList.add('pdfboard');
  boardTitle = file.name.replace(/\.pdf$/i, '');
  $('title').innerHTML = `${esc(boardTitle)} <span>Board view PDF</span>`;
  document.title = `${boardTitle} · Boardview`;
  if (viewMode === 'schem') setView('split');
  const pdf = ent.pdfId && session.find((x) => x.kind === 'pdf' && x.id === ent.pdfId);
  if (pdf && pdf !== activePdf) openSchematic(pdf.file);
  else if (!ent.pdfId && S.loaded && viewMode !== 'board') setView('board');   // shown on its own
  updateDrop();
  showHome();
  try {
    await BP.open(file);
    requestAnimationFrame(() => BP.relayout());
    if (remember()) saveRecent(file, { pdf: ent.pdfId, kind: 'brd' }).catch(() => {});
  } catch (err) {
    toast(`Could not open the board view: ${err.message || err}`);
  }
}

// Select a part by name on a PDF board: mark it in both PDFs, bring it into
// view where the click did not come from, and show it in the inspector.
async function pickPdfPart(word, from) {
  pdfSel = word;
  if (!word) { BP.setMarks([]); S.loaded && (S.setMarks([]), S.setFind('')); showHome(); return; }
  const color = '#ff4f8f';
  BP.setMarks([{ word, color }]);
  if (from !== 'board') BP.focus([word], { color });
  showPdfPart(word);
  if (S.loaded) {
    const words = partWords(word);
    S.setMarks(words.map((w) => ({ word: w, color })));
    S.setFind(word, words);
    if (from !== 'schem' && viewMode !== 'board') { const at = await S.focus(words, { color }); if (at) S.setFind(word, words, at); }
  }
}

function showPdfPart(word) {
  const pages = BP.pagesFor([word]);
  const chips = [...pages].sort((a, b) => a[0] - b[0]).map(([p, n]) => `<a class="chip" data-bw="${esc(word)}" data-bp="${p}" title="Show on board view page ${p}">p.${p}${n > 1 ? ` ×${n}` : ''}</a>`).join('');
  $('info').innerHTML = `<h2><a class="locate" data-bw="${esc(word)}" title="Show ${esc(word)} on the board view">${esc(word)}<span aria-hidden="true"> ⌖</span></a></h2>
    <div class="sub">Part on a board view PDF (no pins or nets in this format)</div>
    <div class="kv"><b>Board view</b><span class="chips">${chips || '<span class="gnd">not found</span>'}</span>${schemRow(word)}</div>`;
}
$('info').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-bw]');
  if (!a) return;
  e.stopPropagation();
  BP.focus([a.dataset.bw], { page: +a.dataset.bp || 0, color: '#ff4f8f' });
}, true);

function pdfSearch() {
  const s = q.value.trim().toUpperCase(); if (!s) { sg.style.display = 'none'; return; }
  hits = [];
  for (const w of BP.words()) {
    if (!REFDES.test(w)) continue;
    const u = w.toUpperCase();
    if (u === s) hits.unshift({ t: 'pdfpart', w, sc: 0 }); else if (u.startsWith(s)) hits.push({ t: 'pdfpart', w, sc: 1 + u.length });
  }
  hits.sort((a, b) => a.sc - b.sc); hits = hits.slice(0, 40); hi = 0;
  sg.innerHTML = hits.map((h, k) => `<div data-k="${k}"><span class="mono">${esc(h.w)}</span><small>board view p.${[...BP.pagesFor([h.w]).keys()].join(', ')}</small></div>`).join('') || '<div><small>No match</small></div>';
  sg.style.display = 'block'; mark();
}

// ------------------------------------------------------------ misc

function toast(msg, action) {
  const t = $('toast');
  t.innerHTML = esc(msg) + (action ? ` <button>${esc(action.label)}</button>` : '');
  if (action) t.querySelector('button').onclick = action.fn;
  t.style.display = 'block'; clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.style.display = 'none'), action ? 15000 : 4000);
}

// Offline support: cache the app's own files after the first visit.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) toast('A new version is ready.', { label: 'Reload', fn: () => location.reload() });
  });
}

applyTheme(localStorage.getItem('bv.theme') || systemTheme());

window.__bv = { schem: () => S, bp: () => BP, openFile, get board() { return B; }, selectNet, selectPart };
