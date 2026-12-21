// SPDX-License-Identifier: GPL-3.0-or-later
//
// Schematic pane: shows a PDF with pdf.js (loaded on first use, from this
// site only), indexes every word with its position, highlights words, and
// reports clicks on words. app.js decides what a word means (part, net).
//
//   const S = createSchematic(rootElement, hooks)
//   await S.open(file)                     load a PDF
//   S.pagesFor(word)  -> Map(page -> count)
//   S.focus(word, { page, color, pulse })  jump to an occurrence and highlight
//   S.setMarks([{ word, color }])          persistent highlights (selection)
//   S.relayout()                           after the pane was resized/shown
//
// hooks: link(word) -> { label } | null   (is this word clickable?)
//        pick(word)                         (a linked word was clicked)
//        status(text)                       (load / index progress)
//        copied(text)                       (text was copied to the clipboard)
//
// Copying text: double-click (or long-press) a word, or Shift+drag a box
// around several; the selection is copied at once and again with Ctrl/Cmd+C.

const PDFJS = new URL('./vendor/pdfjs/', import.meta.url).href;
let pdfjsLib = null;

async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import('./vendor/pdfjs/pdf.min.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
  return pdfjsLib;
}

const WHEEL_ZOOM = Math.log(1.45) / 100;

// Reference designators: C5001, UH2, MTP76101, PR6601, RN7704 …
export const REFDES = /^[A-Z]{1,6}\d{1,6}[A-Z]?$/;

// Is this PDF a boardview (a drawing of the board with part names) rather
// than a schematic? Boardview PDFs have a few pages made mostly of part names.
export async function pdfKind(file) {
  if (/board[ _-]?view|[_ -]bv[_ .-]/i.test(file.name)) return 'board';
  const lib = await loadPdfJs();
  const task = lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), useWorkerFetch: true, standardFontDataUrl: PDFJS + 'standard_fonts/', cMapUrl: PDFJS + 'cmaps/', cMapPacked: true });
  try {
    const doc = await task.promise;
    if (doc.numPages > 6) return 'schematic';
    const page = await doc.getPage(1);
    const words = (await page.getTextContent()).items.flatMap((it) => it.str.split(/\s+/)).filter(Boolean);
    const ref = words.filter((w) => REFDES.test(w) || /^(?:[A-Z]{1,6}\d{1,6}){2,}$/.test(w)).length;
    return words.length >= 150 && ref / words.length > 0.5 ? 'board' : 'schematic';
  } finally { destroyPdf(task); }
}

// pdf.js frees a document through its loading task (newer builds have no
// PDFDocumentProxy.destroy); never let freeing it throw.
function destroyPdf(task) {
  try { task?.destroy?.()?.catch?.(() => {}); } catch { /* already gone */ }
}

export function createSchematic(root, hooks) {
  const $ = (sel) => root.querySelector(sel);
  const view = $('.sview'), cv = $('.scv'), ov = $('.sov'), msg = $('.smsg');
  const pageSel = $('.spage'), findIn = $('.sfind'), findN = $('.sfindn');
  const octx = ov.getContext('2d');

  let doc = null, docTask = null, pages = [], index = new Map(), cur = 1;
  let vs = { s: 1, x: 0, y: 0 };       // CSS px per page unit, page origin on screen
  let rendered = null;                  // view the canvas currently shows
  let renderTask = null, renderTimer = 0, W = 0, H = 0, DPR = 1, gen = 0;
  let marks = [], hits = [], hitAt = -1, hover = null, pulse = null;
  let picked = [], band = null;         // words selected for copying, Shift+drag box
  const buf = document.createElement('canvas');

  // ------------------------------------------------------------ loading

  // A newer open() (or close) frees this document mid-load: pdf.js then throws
  // ("Transport destroyed"); that is expected, not an error to report.
  async function open(file) {
    const myGen = gen + 1;   // close() below bumps gen; anything later bumps it again
    try { return await openInner(file); } catch (e) { if (myGen !== gen) return; throw e; }
  }

  async function openInner(file) {
    // Drop the previous document (and its word index) right away, so nothing
    // reads a stale index while the new one loads.
    close();
    const myGen = gen;
    const lib = await loadPdfJs();
    if (myGen !== gen) return;
    hooks.status?.(`Opening ${hooks.noun || 'schematic'}…`);
    const data = new Uint8Array(await file.arrayBuffer());
    const task = lib.getDocument({
      data,
      wasmUrl: PDFJS + 'wasm/',
      standardFontDataUrl: PDFJS + 'standard_fonts/',
      cMapUrl: PDFJS + 'cmaps/',
      cMapPacked: true,
      iccUrl: PDFJS + 'iccs/',
      useWorkerFetch: true,
    });
    docTask = task;
    let d;
    try { d = await task.promise; } catch (e) { if (myGen !== gen) return; throw e; }   // replaced by a newer open
    if (myGen !== gen) { destroyPdf(task); return; }
    doc = d;
    pages = [];
    for (let p = 1; p <= doc.numPages; p++) pages[p] = { w: 0, h: 0, words: null };
    pageSel.innerHTML = Array.from({ length: doc.numPages }, (_, i) => `<option value="${i + 1}">${i + 1} / ${doc.numPages}</option>`).join('');
    root.classList.add('has-doc');
    await gotoPage(1, { fit: true });
    await buildIndex(myGen);
    return { pages: doc.numPages };
  }

  function close() {
    gen++;   // abandons any open() still loading
    if (renderTask) renderTask.cancel();
    destroyPdf(docTask);
    doc = null; docTask = null; pages = []; index = new Map(); marks = []; hits = []; hitAt = -1; rendered = null; picked = []; band = null;
    root.classList.remove('has-doc');
    findN.textContent = '';
  }

  // Every word on every page, with a box in page units (rotation applied).
  async function buildIndex(myGen) {
    for (let p = 1; p <= doc.numPages; p++) {
      if (myGen !== gen) return;
      if (p % 5 === 1) hooks.status?.(`Indexing ${hooks.noun || 'schematic'} text… ${p}/${doc.numPages}`);
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      pages[p].w = vp.width; pages[p].h = vp.height;
      const tc = await page.getTextContent();
      const words = [];
      for (const it of tc.items) {
        const str = it.str;
        if (!str || !str.trim()) continue;
        const [a, b, c, d, e, f] = it.transform;
        const ul = Math.hypot(a, b) || 1, vl = Math.hypot(c, d) || 1;
        const ux = a / ul, uy = b / ul, vx = c / vl, vy = d / vl;
        const width = it.width || ul * str.length * 0.5, height = it.height || vl;
        const re = /\S+/g; let m;
        while ((m = re.exec(str))) {
          // Trim punctuation that is not part of names ("UH8," "(RH12)").
          let t = m[0], start = m.index;
          const lead = t.match(/^[(\[{"',;:]+/); if (lead) { t = t.slice(lead[0].length); start += lead[0].length; }
          const tail = t.match(/[)\]}"',;:.]+$/); if (tail && !/\[\d+\]$/.test(t)) t = t.slice(0, -tail[0].length);
          if (!t) continue;
          // A word can hold several names run together ("C5001C5036" in
          // boardview PDFs); the hook says how to split it.
          for (const [sub, off] of hooks.split?.(t) || [[t, 0]]) {
            const t0 = (start + off) / str.length, t1 = (start + off + sub.length) / str.length;
            let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
            for (const [tt, hh] of [[t0, -0.15], [t1, -0.15], [t0, 0.95], [t1, 0.95]]) {
              const px = e + ux * width * tt + vx * height * hh, py = f + uy * width * tt + vy * height * hh;
              const [qx, qy] = vp.convertToViewportPoint(px, py);
              x0 = Math.min(x0, qx); y0 = Math.min(y0, qy); x1 = Math.max(x1, qx); y1 = Math.max(y1, qy);
            }
            const k = words.length;
            words.push({ t: sub, x0, y0, x1, y1 });
            let l = index.get(sub); if (!l) index.set(sub, (l = [])); l.push([p, k]);
          }
        }
      }
      pages[p].words = words;
      page.cleanup();
    }
    hooks.status?.('');
    hooks.indexed?.();
    drawOverlay();
  }

  // ------------------------------------------------------------ view

  function relayout() {
    DPR = window.devicePixelRatio || 1;
    W = view.clientWidth; H = view.clientHeight;
    for (const c of [cv, ov]) { c.width = Math.max(1, W * DPR); c.height = Math.max(1, H * DPR); }
    rendered = null;
    scheduleRender(0);
  }
  new ResizeObserver(() => { if (root.offsetParent !== null) relayout(); }).observe(view);

  function fitPage() {
    const P = pages[cur]; if (!P || !P.w) return;
    vs.s = Math.min(W / P.w, H / P.h) * 0.96;
    vs.x = (W - P.w * vs.s) / 2; vs.y = (H - P.h * vs.s) / 2;
  }

  async function gotoPage(p, { fit = false } = {}) {
    if (!doc) return;
    p = Math.max(1, Math.min(doc.numPages, p));
    const changed = p !== cur;
    cur = p; pageSel.value = String(p);
    if (changed) picked = [];
    if (changed) { const c = cv.getContext('2d'); c.setTransform(1, 0, 0, 1, 0, 0); c.fillStyle = '#ffffff'; c.fillRect(0, 0, cv.width, cv.height); cv.style.transform = ''; }
    if (!pages[p].w) { const page = await doc.getPage(p); const vp = page.getViewport({ scale: 1 }); pages[p].w = vp.width; pages[p].h = vp.height; }
    if (fit || changed && !rendered) fitPage();
    rendered = null;
    scheduleRender(0);
  }

  function scheduleRender(delay = 140) {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderNow, delay);
    applyCssTransform();
    drawOverlay();
  }

  // While a render is pending, move/scale the old picture with CSS.
  function applyCssTransform() {
    if (!rendered || rendered.page !== cur) { cv.style.transform = ''; return; }
    const k = vs.s / rendered.s;
    cv.style.transform = `translate(${vs.x - k * rendered.x}px, ${vs.y - k * rendered.y}px) scale(${k})`;
  }

  async function renderNow() {
    if (!doc || !W || !H) return;
    if (renderTask) { renderTask.cancel(); renderTask = null; }
    const want = { page: cur, s: vs.s, x: vs.x, y: vs.y };
    const page = await doc.getPage(cur);
    buf.width = W * DPR; buf.height = H * DPR;
    const g = buf.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, buf.width, buf.height);
    const viewport = page.getViewport({ scale: want.s * DPR });
    renderTask = page.render({ canvas: buf, viewport, transform: [1, 0, 0, 1, want.x * DPR, want.y * DPR], background: '#ffffff' });
    try { await renderTask.promise; } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.warn('schematic render failed:', err);
      return;
    }
    renderTask = null;
    const c = cv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(buf, 0, 0);
    rendered = want;
    applyCssTransform();
  }

  // ------------------------------------------------------------ overlay

  const toScr = (w) => [vs.x + w.x0 * vs.s, vs.y + w.y0 * vs.s, (w.x1 - w.x0) * vs.s, (w.y1 - w.y0) * vs.s];

  function drawOverlay() {
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, ov.width, ov.height);
    const P = pages[cur];
    if (!P || !P.words) return;
    octx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const box = (w, fill, stroke, pad = 2) => {
      const [x, y, ww, hh] = toScr(w);
      if (fill) { octx.fillStyle = fill; octx.fillRect(x - pad, y - pad, ww + 2 * pad, hh + 2 * pad); }
      if (stroke) { octx.strokeStyle = stroke; octx.lineWidth = 1.5; octx.strokeRect(x - pad, y - pad, ww + 2 * pad, hh + 2 * pad); }
    };
    for (const m of marks) for (const [p, k] of index.get(m.word) || []) if (p === cur) box(P.words[k], m.color + '55', m.color);
    for (let i = 0; i < hits.length; i++) {
      const [p, k] = hits[i];
      if (p !== cur || (hits.fromSel && i !== hitAt)) continue;
      box(P.words[k], i === hitAt ? '#ffd34f88' : '#ffd34f44', i === hitAt ? '#c99700' : null, i === hitAt ? 4 : 2);
    }
    for (const w of picked) box(w, '#3d8bfd55', '#3d8bfd', 2);
    if (band) {
      octx.fillStyle = '#3d8bfd22'; octx.strokeStyle = '#3d8bfd'; octx.lineWidth = 1;
      const x = Math.min(band.x0, band.x1), y = Math.min(band.y0, band.y1), w = Math.abs(band.x1 - band.x0), h = Math.abs(band.y1 - band.y0);
      octx.fillRect(x, y, w, h); octx.strokeRect(x + 0.5, y + 0.5, w, h);
    }
    if (hover) box(hover, null, '#14c8e6', 3);
    if (pulse) {
      const t = (performance.now() - pulse.t0) / 700;
      if (t >= 1 || pulse.page !== cur) pulse = null;
      else {
        const [x, y, ww, hh] = toScr(pulse.w);
        octx.strokeStyle = pulse.color; octx.lineWidth = 3; octx.globalAlpha = 1 - t;
        octx.beginPath(); octx.arc(x + ww / 2, y + hh / 2, Math.max(ww, hh) / 2 + 6 + 90 * (1 - t) ** 2, 0, 6.2832); octx.stroke();
        octx.globalAlpha = 1;
        requestAnimationFrame(drawOverlay);
      }
    }
  }

  // ------------------------------------------------------------ queries

  // words: one word or a list (e.g. a part's refdes and its section names).
  const occurrences = (words) => (Array.isArray(words) ? words : [words]).flatMap((w) => index.get(w) || []).sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  function pagesFor(words) {
    const m = new Map();
    for (const [p] of occurrences(words)) m.set(p, (m.get(p) || 0) + 1);
    return m;
  }

  // Show an occurrence of word: stay on this page if it has one, else go to
  // the given/first page. Zoom in far enough to read it, keep it in view.
  async function focus(words, { page = 0, color = '#14c8e6', pulse: doPulse = true } = {}) {
    const occ = occurrences(words);
    if (!doc || !occ || !occ.length) return false;
    // Default: the page where it appears most (its symbol sheet rather than a
    // cover page that merely lists it; ties go to pages after the first two).
    // Stay on the current page if it is as good as that.
    let target = page ? occ.find(([p]) => p === page) : null;
    if (!target) {
      const counts = pagesFor(words);
      let best = 0, bestN = -1;
      for (const [p, n] of counts) { const score = n * 2 + (p > 2 ? 1 : 0); if (score > bestN) { bestN = score; best = p; } }
      if (!page && (counts.get(cur) || 0) >= (counts.get(best) || 0)) best = cur;
      target = occ.find(([p]) => p === best) || occ[0];
    }
    const [p, k] = target;
    if (p !== cur) await gotoPage(p);
    const w = pages[p].words[k];
    const textH = (w.y1 - w.y0) * vs.s;
    // Zoom in (never out) until the text is about 14 px tall.
    if (textH < 9) vs.s = Math.max(vs.s, Math.min(14 / Math.max(1e-3, w.y1 - w.y0), 40));
    const [x, y, ww, hh] = toScr(w);
    if (textH < 9 || x < 20 || y < 20 || x + ww > W - 20 || y + hh > H - 20) {
      vs.x = W / 2 - ((w.x0 + w.x1) / 2) * vs.s; vs.y = H / 2 - ((w.y0 + w.y1) / 2) * vs.s;
    }
    if (doPulse) pulse = { page: p, w, color, t0: performance.now() };
    scheduleRender(0);
    return target;
  }

  function setMarks(m) { marks = m.filter((x) => x.word); drawOverlay(); }

  function wordAt(sx, sy) {
    const P = pages[cur]; if (!P || !P.words) return null;
    const x = (sx - vs.x) / vs.s, y = (sy - vs.y) / vs.s, tol = 3 / vs.s;
    // A word under the pointer wins (the smallest, if they overlap); else the
    // nearest one within a few pixels.
    let best = null, score = 1e18;
    for (const w of P.words) {
      if (x < w.x0 - tol || x > w.x1 + tol || y < w.y0 - tol || y > w.y1 + tol) continue;
      const dx = Math.max(w.x0 - x, 0, x - w.x1), dy = Math.max(w.y0 - y, 0, y - w.y1);
      const sc = dx || dy ? 1e12 + Math.hypot(dx, dy) : (w.x1 - w.x0) * (w.y1 - w.y0);
      if (sc < score) { score = sc; best = w; }
    }
    return best;
  }

  // ------------------------------------------------------------ find

  function find(q, step = 1) {
    q = q.trim().toUpperCase();
    if (!q) { hits = []; hitAt = -1; findN.textContent = ''; drawOverlay(); return; }
    if (!hits.q || hits.q !== q) {   // a typed search: every word containing q
      hits = [];
      for (let p = 1; p < pages.length; p++) (pages[p].words || []).forEach((w, k) => { if (w.t.toUpperCase().includes(q)) hits.push([p, k]); });
      hits.q = q; hitAt = -1;
    }
    if (!hits.length) { findN.textContent = '0'; drawOverlay(); return; }
    hitAt = (hitAt + step + hits.length) % hits.length;
    findN.textContent = `${hitAt + 1}/${hits.length}`;
    const [p, k] = hits[hitAt];
    focus([pages[p].words[k].t], { page: p, color: '#c99700' }).then(() => {
      // focus() goes to the first occurrence of that word on the page; centre on this hit instead.
      const w = pages[p].words[k];
      vs.x = W / 2 - ((w.x0 + w.x1) / 2) * vs.s; vs.y = H / 2 - ((w.y0 + w.y1) / 2) * vs.s;
      pulse = { page: p, w, color: '#c99700', t0: performance.now() };
      scheduleRender(0);
    });
  }
  findIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { find(findIn.value, e.shiftKey ? -1 : 1); e.preventDefault(); }
    else if (e.key === 'Escape') { findIn.value = ''; find(''); findIn.blur(); }
  });
  findIn.addEventListener('input', () => { hits = []; hitAt = -1; findN.textContent = ''; drawOverlay(); });
  $('.sfprev').onclick = () => find(findIn.value, -1);
  $('.sfnext').onclick = () => find(findIn.value, 1);

  // Put a board selection into the find box: its exact occurrences (for a
  // part also its sections, UH2A…), so Enter / the arrows step through them.
  // `at` is the occurrence on screen, if any. text '' clears it.
  function setFind(text, words = [], at = null) {
    if (!text) {
      if (hits.fromSel) { findIn.value = ''; hits = []; hitAt = -1; findN.textContent = ''; drawOverlay(); }
      return;
    }
    findIn.value = text;
    hits = occurrences(words);
    hits.q = text.trim().toUpperCase(); hits.fromSel = true;
    hitAt = at ? hits.findIndex(([p, k]) => p === at[0] && k === at[1]) : -1;
    findN.textContent = hits.length ? `${hitAt >= 0 ? hitAt + 1 : '–'}/${hits.length}` : '0';
    drawOverlay();
  }

  // ------------------------------------------------------------ copying text

  // Selected words as text: reading order, a line per row of text.
  function pickedText() {
    if (!picked.length) return '';
    const ws = picked.slice().sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
    const lines = [];
    for (const w of ws) {
      const cy = (w.y0 + w.y1) / 2, h = w.y1 - w.y0;
      const line = lines.find((l) => Math.abs(l.cy - cy) < Math.max(h, l.h) * 0.5);
      if (line) line.w.push(w); else lines.push({ cy, h, w: [w] });
    }
    return lines.map((l) => l.w.sort((a, b) => a.x0 - b.x0).map((w) => w.t).join(' ')).join('\n');
  }
  async function copyPicked() {
    const text = pickedText();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); hooks.copied?.(text); }
    catch {
      // No clipboard permission: fall back to a hidden textarea and execCommand.
      const ta = document.createElement('textarea'); ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
      document.body.append(ta); ta.select();
      try { document.execCommand('copy'); hooks.copied?.(text); } catch { /* nothing more to try */ }
      ta.remove();
    }
  }
  function pickWords(list) { picked = list; drawOverlay(); copyPicked(); }
  function wordsInBand(b) {
    const P = pages[cur]; if (!P || !P.words) return [];
    const x0 = (Math.min(b.x0, b.x1) - vs.x) / vs.s, x1 = (Math.max(b.x0, b.x1) - vs.x) / vs.s;
    const y0 = (Math.min(b.y0, b.y1) - vs.y) / vs.s, y1 = (Math.max(b.y0, b.y1) - vs.y) / vs.s;
    return P.words.filter((w) => w.x1 >= x0 && w.x0 <= x1 && w.y1 >= y0 && w.y0 <= y1);
  }
  view.addEventListener('dblclick', (e) => {
    if (!doc) return;
    const w = wordAt(e.offsetX, e.offsetY);
    if (w) { e.preventDefault(); pickWords([w]); }
  });
  // Ctrl/Cmd+C copies the selection while the pointer is over the schematic
  // (or it was just made), unless a text field or page text is selected.
  document.addEventListener('keydown', (e) => {
    if (!picked.length || !(e.ctrlKey || e.metaKey) || (e.key !== 'c' && e.key !== 'C')) return;
    const t = e.target.tagName;
    if (t === 'INPUT' || t === 'TEXTAREA' || String(window.getSelection?.() || '')) return;
    if (root.offsetParent === null) return;
    e.preventDefault(); copyPicked();
  });

  // ------------------------------------------------------------ input

  const zoomAt = (k, sx, sy) => {
    const s1 = Math.min(Math.max(vs.s * k, 0.05), 40);
    vs.x = sx - (sx - vs.x) * (s1 / vs.s); vs.y = sy - (sy - vs.y) * (s1 / vs.s); vs.s = s1;
    scheduleRender();
  };
  // Wheel / two-finger scroll moves through the page like a document;
  // scrolling past the top or bottom edge turns to the previous / next page.
  // Ctrl/Cmd + wheel and trackpad pinch (which arrives as ctrl+wheel) zoom.
  const MARGIN = 16, TURN = 140;
  let over = 0, overTimer = 0, turning = false;
  view.addEventListener('wheel', (e) => {
    if (!doc) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? H : 1;
    let dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.ctrlKey || e.metaKey) {
      const r = view.getBoundingClientRect();
      // Mouse notches are ~100 px; pinch gestures send small deltas.
      const k = Math.abs(dy) >= 50 ? Math.exp(-Math.max(-300, Math.min(300, dy)) * WHEEL_ZOOM) : Math.exp(-dy * 0.012);
      zoomAt(k, e.clientX - r.left, e.clientY - r.top);
      return;
    }
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    scrollBy(dx, dy);
  }, { passive: false });

  function scrollBy(dx, dy) {
    const P = pages[cur]; if (!P || !P.w || turning) return;
    const pw = P.w * vs.s, ph = P.h * vs.s;
    // Horizontal: centred if the page fits, otherwise keep its edges reachable.
    if (pw <= W) vs.x = (W - pw) / 2;
    else vs.x = Math.min(MARGIN, Math.max(W - pw - MARGIN, vs.x - dx));
    // Vertical: same, plus page turns on continued scrolling past an edge.
    const top = ph <= H ? (H - ph) / 2 : MARGIN, bottom = ph <= H ? (H - ph) / 2 : H - ph - MARGIN;
    let y = vs.y - dy;
    clearTimeout(overTimer); overTimer = setTimeout(() => (over = 0), 250);
    if (y > top) {            // past the top
      if (dy < 0) over = Math.min(0, over) + dy; y = top;
      if (over <= -TURN && cur > 1) { over = 0; turnPage(-1); return; }
    } else if (y < bottom) {  // past the bottom
      if (dy > 0) over = Math.max(0, over) + dy; y = bottom;
      if (over >= TURN && cur < doc.numPages) { over = 0; turnPage(1); return; }
    } else over = 0;
    vs.y = y;
    scheduleRender();
  }

  // Next page starts at its top, previous page at its bottom (same zoom).
  async function turnPage(dir) {
    turning = true;
    try {
      await gotoPage(cur + dir);
      const P = pages[cur], pw = P.w * vs.s, ph = P.h * vs.s;
      if (pw <= W) vs.x = (W - pw) / 2;
      vs.y = ph <= H ? (H - ph) / 2 : dir > 0 ? MARGIN : H - ph - MARGIN;
      scheduleRender(0);
    } finally {
      setTimeout(() => (turning = false), 200);
    }
  }

  const pts = new Map(); let drag = null, moved = false, pressTimer = 0, pressed = false;
  view.addEventListener('pointerdown', (e) => {
    if (!doc) return;
    view.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.offsetX, e.offsetY]); moved = false;
    if (e.shiftKey && e.button === 0 && pts.size === 1) { band = { x0: e.offsetX, y0: e.offsetY, x1: e.offsetX, y1: e.offsetY }; drag = null; return; }
    drag = { x: e.offsetX, y: e.offsetY, vx: vs.x, vy: vs.y };
    clearTimeout(pressTimer);
    if (e.pointerType !== 'mouse' && pts.size === 1) {
      // Long-press on a touch screen selects (and copies) the word.
      const x = e.offsetX, y = e.offsetY;
      pressTimer = setTimeout(() => { if (!moved && pts.size === 1) { const w = wordAt(x, y); if (w) { pickWords([w]); drag = null; pressed = true; } } }, 550);
    }
    if (pts.size === 2) { const [a, b] = [...pts.values()]; drag.pd = Math.hypot(a[0] - b[0], a[1] - b[1]); drag.ps = vs.s; drag.mx = (a[0] + b[0]) / 2; drag.my = (a[1] + b[1]) / 2; drag.vx = vs.x; drag.vy = vs.y; }
  });
  view.addEventListener('pointermove', (e) => {
    if (!doc) return;
    if (pts.has(e.pointerId)) pts.set(e.pointerId, [e.offsetX, e.offsetY]);
    if (band && pts.has(e.pointerId)) { band.x1 = e.offsetX; band.y1 = e.offsetY; drawOverlay(); return; }
    if (drag && pts.size === 2 && drag.pd) {
      const [a, b] = [...pts.values()], k = Math.hypot(a[0] - b[0], a[1] - b[1]) / drag.pd;
      const s1 = Math.min(Math.max(drag.ps * k, 0.05), 40), mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      vs.s = s1; vs.x = mx - (drag.mx - drag.vx) * (s1 / drag.ps); vs.y = my - (drag.my - drag.vy) * (s1 / drag.ps);
      moved = true; scheduleRender(); return;
    }
    if (drag && pts.size === 1) {
      const dx = e.offsetX - drag.x, dy = e.offsetY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) { moved = true; clearTimeout(pressTimer); }
      if (moved) { vs.x = drag.vx + dx; vs.y = drag.vy + dy; scheduleRender(); }
      return;
    }
    const w = wordAt(e.offsetX, e.offsetY);
    const link = w && hooks.link(w.t);
    const h = link ? w : null;
    if (h !== hover) { hover = h; drawOverlay(); }
    view.style.cursor = link ? 'pointer' : w ? 'text' : '';
    view.title = link ? `${link.label} · double-click to copy` : w ? 'Double-click to copy · Shift+drag to copy an area' : '';
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    clearTimeout(pressTimer);
    if (band) {
      const b = band; band = null;
      if (Math.abs(b.x1 - b.x0) + Math.abs(b.y1 - b.y0) > 4) pickWords(wordsInBand(b));
      else { const w = wordAt(b.x0, b.y0); pickWords(w ? [w] : []); }
      drag = null; return;
    }
    if (pts.size === 0) {
      if (pressed) pressed = false;
      else if (drag && !moved) {
        const w = wordAt(e.offsetX, e.offsetY);
        if (picked.length && !(w && picked.includes(w))) { picked = []; drawOverlay(); }
        if (w && hooks.link(w.t)) hooks.pick(w.t);
      }
      drag = null;
    } else if (pts.size === 1) { const [p] = [...pts.values()]; drag = { x: p[0], y: p[1], vx: vs.x, vy: vs.y }; }
  };
  view.addEventListener('pointerup', up); view.addEventListener('pointercancel', up);
  view.addEventListener('pointerleave', () => { if (hover) { hover = null; drawOverlay(); } });

  $('.sprev').onclick = () => gotoPage(cur - 1, { fit: true });
  $('.snext').onclick = () => gotoPage(cur + 1, { fit: true });
  pageSel.onchange = () => gotoPage(+pageSel.value, { fit: true });
  $('.szin').onclick = () => zoomAt(2, W / 2, H / 2);
  $('.szout').onclick = () => zoomAt(0.5, W / 2, H / 2);
  $('.sfit').onclick = () => { fitPage(); scheduleRender(0); };

  // ------------------------------------------------------------ part values
  // Values printed next to part names (0ohm, 100Kohm, 0.1UF/6.3V, 10pF/50V,
  // 0_0402_5%…). A value is given to a part only when each is the other's
  // nearest within a few text heights, so a value between two parts is left
  // unassigned rather than guessed. Bare numbers are skipped: they can't be
  // told from pin numbers.
  const VALUE_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[kKmMR]?(?:ohms?|OHMS?|Ohms?|Ω)|[kKmMR](?:\/\S+)?|[pnuPNUµμ][fFhH]?(?:\/\d+(?:\.\d+)?[vV]\S*)?|[fF](?:\/\d+(?:\.\d+)?[vV]\S*)?)$|^(?:\d+(?:\.\d+)?|\.\d+)[A-Za-z]*_\d{4}_\S+$/;
  function valuesFor(refs) {
    const found = new Map();
        for (let p = 1; p < pages.length; p++) {
      const W = pages[p].words || [];
      const R = [], V = [];
      for (const w of W) { if (refs.has(w.t)) R.push(w); else if (VALUE_RE.test(w.t)) V.push(w); }
      if (!R.length || !V.length) continue;
      // Distance favours the same line of text: across the text's direction
      // counts three times as much as along it (schematics stack parts in
      // tight columns, with each value on its part's line or just below).
      const cost = (r, v) => {
        const gx = Math.max(r.x0 - v.x1, 0, v.x0 - r.x1), gy = Math.max(r.y0 - v.y1, 0, v.y0 - r.y1);
        const along = r.x1 - r.x0 >= r.y1 - r.y0;
        const off = along ? Math.abs((r.y0 + r.y1) - (v.y0 + v.y1)) / 2 : Math.abs((r.x0 + r.x1) - (v.x0 + v.x1)) / 2;
        return along ? gx + 3 * gy + 0.5 * off : gy + 3 * gx + 0.5 * off;
      };
      const lim = (w) => 8 * Math.max(1, Math.min(w.x1 - w.x0, w.y1 - w.y0));
      const nearR = new Map(), nearV = new Map();
      for (const v of V) { let best = null, bd = Infinity; for (const r of R) { const d = cost(r, v); if (d < bd) { bd = d; best = r; } } if (best && bd <= lim(best)) nearV.set(v, best); }
      for (const r of R) { let best = null, bd = Infinity; for (const v of V) { const d = cost(r, v); if (d < bd) { bd = d; best = v; } } if (best && bd <= lim(r)) nearR.set(r, best); }
      for (const [r, v] of nearR) if (nearV.get(v) === r && !found.has(r.t)) found.set(r.t, v.t);
    }
    return found;
  }

  return {
    open, close, relayout, pagesFor, focus, setMarks, setFind, valuesFor,
    get gen() { return gen; },
    get selectedText() { return pickedText(); },
    get loaded() { return !!doc; },
    get indexed() { return pages.length > 1 && pages.every((p, i) => i === 0 || p.words); },
    get page() { return cur; },
    gotoPage: (p) => gotoPage(p, { fit: true }),
    has: (word) => index.has(word),
    words: () => index.keys(),
    setMessage: (t) => { msg.textContent = t; msg.hidden = !t; },
    // Screen position (relative to the pane) of a word on the current page; for tests.
    debug: () => ({ vs: { ...vs }, W, H, cur, rendered, page: pages[cur] && { w: pages[cur].w, h: pages[cur].h, n: pages[cur].words?.length } }),
    wordBox: (word) => pages[cur]?.words?.find((x) => x.t === word),
    wordPos(word) { const P = pages[cur]; const w = P?.words?.find((x) => x.t === word); return w ? [vs.x + (w.x0 + w.x1) / 2 * vs.s, vs.y + (w.y0 + w.y1) / 2 * vs.s] : null; },
  };
}
