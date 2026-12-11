// SPDX-License-Identifier: GPL-3.0-or-later
//
// Tebo-ICT and VayoPro-Test Expert ASC boardview reader (Pins.asc, Parts.asc,
// Format.asc, Nets.asc, Nails.asc). The two exporters write the same columns;
// VayoPro leaves out the section titles, so its files are told apart by
// their column headers. Produces the same { json, bufs } as the other readers.
//
// The set comes as separate text files; the app joins the ones picked
// together into one "bundle" (see bundleASC) so it behaves like a single
// board file in the file menu, recent files and pairs. Pins.asc alone is
// enough: it has every pin's absolute position, side and net.
//   Pins.asc    parts, pins (x, y, layer 0 = through-hole / 1 top / 2 bottom), nets
//   Parts.asc   rotation and footprint/device names
//   Format.asc  board outline
//   Nails.asc   test fixture nails (shown as test points on their nets)
//   Nets.asc    not needed (Pins.asc has the nets)

const OUT_PER_INCH = 100000;   // output unit: 0.01 mil
const SEP = '\n\u0001ASC-FILE ';

export function looksLikeASC(text) {
  const head = text.slice(0, 600);
  return head.startsWith(SEP.slice(1)) || /Tebo-ICT/.test(head) && /(Part Pins List|Parts List|Board Outline|Net Listing|Test Fixture Nails)/.test(head)
    || /VayoPro/.test(head) && !!sectionOf(head);
}

// Join the texts of several .asc files into one bundle text.
export function bundleASC(files) {
  return files.map(([name, text]) => `${SEP.slice(1)}${name}\n${text}`).join('\n');
}

// A name for the bundle: the job name in the files' first line.
export function ascBoardName(text) {
  const m = /^\s*(\S+)\s+Tebo-ICT/m.exec(text) || /^\s*JOBNAME:\s*(\S+)/m.exec(text);
  return m ? m[1] : 'ASC boardview';
}

function sections(text) {
  // Split a bundle (or a single file) into its files, keyed by their title.
  const chunks = text.includes('\u0001ASC-FILE ') ? text.split('\u0001ASC-FILE ').filter(Boolean) : [text];
  const out = {};
  for (const c of chunks) {
    const title = sectionOf(c);
    if (title) out[title] = c;
  }
  return out;
}

// Which file of the set a text is: by its title (Tebo-ICT), or else by its
// column header (VayoPro writes no titles).
function sectionOf(c) {
  const head = c.slice(0, 1500);
  const title = (/^[ \t]*(Part Pins List|Parts List|Board Outline Contour|Net Listing|Test Fixture Nails)/m.exec(head) || [])[1];
  if (title) return title;
  if (/^\s*Pin\s+Name\s+X\s+Y\s+Layer\s+Net/m.test(head)) return 'Part Pins List';
  if (/^\s*Part\s+X\s+Y\s+Rot\b/m.test(head)) return 'Parts List';
  if (/^\s*Nail\s+X\s+Y\s+Type/m.test(head)) return 'Test Fixture Nails';
  if (/^\s*X\s+Y\s+R(adius)?\s*$/m.test(head)) return 'Board Outline Contour';
  return '';
}

function unitScale(text) {
  if (/\bMM units\b/i.test(text)) return OUT_PER_INCH / 25.4;
  if (/\bMILS? units\b/i.test(text)) return OUT_PER_INCH / 1000;
  return OUT_PER_INCH;   // INCH units
}

export function parseASC(text) {
  const sec = sections(text);
  const pinsText = sec['Part Pins List'];
  if (!pinsText) throw new Error('This ASC set has no Pins.asc ("Part Pins List"). Open Pins.asc together with the other .asc files.');
  const unit = unitScale(pinsText.slice(0, 600));   // units are stated in the header
  const S = (v) => Math.round(v * unit);

  // Parts.asc: rotation and names
  const info = new Map();
  if (sec['Parts List']) {
    for (const line of sec['Parts List'].split(/\r?\n/)) {
      const m = /^(\S+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+\S+\s+\((T|B)\)\s+'([^']*)'\s*,\s*'([^']*)'/.exec(line);
      if (m) info.set(m[1], { rot: +m[4], device: m[6], outline: m[7] });
    }
  }

  // Pins.asc
  const nets = [''], netOf = new Map();
  const net = (name) => {
    if (!name) return 0;
    let i = netOf.get(name);
    if (i === undefined) { i = nets.length; nets.push(name); netOf.set(name, i); }
    return i;
  };
  const parts = [];
  let cur = null;
  for (const line of pinsText.split(/\r?\n/)) {
    const ph = /^Part\s+(\S+)\s+\((T|B)\)/.exec(line);
    if (ph) { cur = { r: ph[1], bottom: ph[2] === 'B', pins: [] }; parts.push(cur); continue; }
    if (!cur) continue;
    const m = /^\s*\d+\s+(\S+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(\d+)\s*(\S*)/.exec(line);
    if (m) cur.pins.push({ name: m[1], x: +m[2], y: +m[3], th: m[4] === '0', net: net(m[5]) });
  }

  // No pad sizes in ASC: size each pin from its spacing to the part's other
  // pins (6-60 mil), so pins are visible and don't overlap.
  const mil = OUT_PER_INCH / 1000 / unit;   // file units per mil
  let nPins = 0;
  const out = parts.map((p) => {
    const pins = p.pins;
    const P = pins.map((q) => {
      let d = Infinity;
      for (const o of pins) if (o !== q) d = Math.min(d, Math.hypot(o.x - q.x, o.y - q.y));
      const size = Math.max(6 * mil, Math.min(60 * mil, Number.isFinite(d) ? d * 0.6 : 24 * mil));
      // Small parts (resistors, caps) get square pads, others round (BGA balls, pins).
      return [q.name, q.net, S(q.x), S(q.y), S(size), S(size), (pins.length <= 3 ? 'r' : 'c') + (q.th ? 't' : '')];
    });
    nPins += P.length;
    const i = info.get(p.r) || {};
    let cx = 0, cy = 0;
    for (const q of pins) { cx += q.x; cy += q.y; }
    return { r: p.r, d: i.device && i.device !== i.outline ? i.device : '', f: i.outline || '', s: p.bottom ? 1 : 0,
      x: S(pins.length ? cx / pins.length : 0), y: S(pins.length ? cy / pins.length : 0), a: i.rot || 0, o: [], p: P };
  }).filter((p) => p.p.length);

  // Format.asc: outline contour (X Y Radius per point)
  const outline = [];
  if (sec['Board Outline Contour']) {
    const pts = [];
    for (const line of sec['Board Outline Contour'].split(/\r?\n/)) {
      const m = /^\s*(-?\d+\.\d+)\s+(-?\d+\.\d+)\s+(-?\d+\.\d+)\s*$/.exec(line);
      if (m) pts.push([+m[1], +m[2]]);
    }
    for (let k = 1; k < pts.length; k++) outline.push(S(pts[k - 1][0]), S(pts[k - 1][1]), S(pts[k][0]), S(pts[k][1]));
  }

  // Nails.asc: test points, drawn like vias on their nets.
  const vias = [];
  if (sec['Test Fixture Nails']) {
    for (const line of sec['Test Fixture Nails'].split(/\r?\n/)) {
      const m = /^\$\S+\s+(-?[\d.]+)\s+(-?[\d.]+)\s+\S+\s+\S+\s+\((T|B)\)\s+#\d+\s+(\S+)/.exec(line);
      if (m) vias.push(S(+m[1]), S(+m[2]), S(40 * mil), 0, netOf.get(m[4]) || 0);
    }
  }

  const layers = ['TOP', 'BOTTOM'];
  const meta = {
    format: 1, unit: 0.01, source: /VayoPro/.test(pinsText.slice(0, 300)) ? 'VayoPro ASC' : 'Tebo-ICT ASC', allegro: '', sourceUnitMm: 25.4 / (OUT_PER_INCH / unit),
    layers, nets, outline, parts: out,
    bufs: { vias: 0, tracks: [1, 2], fills: [3, 4] },
    stats: { objects: parts.length, parts: out.length, pins: nPins, nets: nets.length, vias: vias.length / 5, trackSegments: 0, pours: 0, droppedItems: 0, testPoints: vias.length / 5 },
  };
  const bufs = [Int32Array.from(vias), new Int32Array(0), new Int32Array(0), new Int32Array(0), new Int32Array(0)];
  return { json: JSON.stringify(meta), bufs };
}
