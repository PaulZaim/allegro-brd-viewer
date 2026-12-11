// SPDX-License-Identifier: GPL-3.0-or-later
//
// OpenBoardView "BVRAW_FORMAT_3" text boardview (.bvr).
//
//   PART_NAME ref / PART_SIDE T|B|O / PART_ORIGIN x y / PART_MOUNT SMD|… /
//   PART_VALUE v / PIN_ID … PIN_END blocks / PART_END
//   PIN_NUMBER, PIN_NAME, PIN_SIDE, PIN_ORIGIN x y (added to the part
//   origin), PIN_RADIUS r, PIN_NET, PIN_OUTLINE_RELATIVE x y x y … (pad
//   polygon around the pin)
//   OUTLINE_POINTS x y x y … (board edge polygon) or OUTLINE_SEGMENTED
//   x1 y1 x2 y2 …
//
// Units are mils. Part blocks with no pins (OpenBoardView writes XZZ test
// pads as "...-n") become test points. Output: the same format as the other
// readers (see gencad.mjs).

export const looksLikeBVR = (text) => /^\s*BVRAW_FORMAT_3\b/.test(text.slice(0, 64));

export function parseBVR(text) {
  const U = 100;   // mils -> 1/100 mil
  const S = (v) => Math.round(v * U);
  const nets = [''], netIdx = new Map();
  const net = (n) => {
    if (!n || n === 'NC' || n === 'UNCONNECTED') return 0;
    let i = netIdx.get(n);
    if (i === undefined) { i = nets.length; nets.push(n); netIdx.set(n, i); }
    return i;
  };

  const parts = [], vias = [], outline = [];
  let part = null, pin = null, nPins = 0;
  const nums = (s) => s.trim().split(/\s+/).map(Number).filter((v) => Number.isFinite(v));
  const closePart = () => {
    if (!part) return;
    if (part.p.length) {
      let cx = 0, cy = 0;
      for (const q of part.p) { cx += q[2]; cy += q[3]; }
      part.x = Math.round(cx / part.p.length); part.y = Math.round(cy / part.p.length);
      nPins += part.p.length;
      parts.push(part);
    } else if (part.r.startsWith('...')) {
      vias.push(S(part.ox), S(part.oy), S(20), 0, 0);   // test pad
    }
    part = null;
  };
  const closePin = () => {
    if (!pin || !part) { pin = null; return; }
    const x = part.ox + pin.x, y = part.oy + pin.y;
    let w = 2 * pin.r, h = 2 * pin.r, shape = 'c';
    if (pin.poly && pin.poly.length >= 6) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i + 1 < pin.poly.length; i += 2) {
        x0 = Math.min(x0, pin.poly[i]); x1 = Math.max(x1, pin.poly[i]);
        y0 = Math.min(y0, pin.poly[i + 1]); y1 = Math.max(y1, pin.poly[i + 1]);
      }
      // The polygon is often one half of the pad, on the side away from the
      // other pin; the pin origin is the pad centre. Size the pad by the
      // polygon's largest reach from the origin, centred on the origin.
      w = 2 * Math.max(Math.abs(x0), Math.abs(x1)); h = 2 * Math.max(Math.abs(y0), Math.abs(y1));
      shape = 'r';
    }
    if (!(w > 0)) w = h = 10;
    if (part.th || pin.side === 'O') shape += 't';
    part.p.push([pin.name || pin.num || '', net(pin.net), S(x), S(y), S(w), S(h), shape]);
    if (pin.side === 'B') part.bottomPins++; else if (pin.side === 'T') part.topPins++;
    pin = null;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sp = line.indexOf(' '), key = sp < 0 ? line : line.slice(0, sp), val = sp < 0 ? '' : line.slice(sp + 1).trim();
    switch (key) {
      case 'PART_NAME':
        closePin(); closePart();
        part = { r: val, d: '', f: '', s: 0, x: 0, y: 0, a: 0, o: [], p: [], ox: 0, oy: 0, th: false, side: 'T', topPins: 0, bottomPins: 0 };
        break;
      case 'PART_SIDE': if (part) part.side = val; break;
      case 'PART_ORIGIN': if (part) [part.ox = 0, part.oy = 0] = nums(val); break;
      case 'PART_MOUNT': if (part) part.th = val !== 'SMD'; break;
      case 'PART_VALUE': if (part) part.d = val; break;
      case 'PIN_ID': closePin(); pin = { name: '', num: '', side: '', x: 0, y: 0, r: 5, net: '', poly: null }; break;
      case 'PIN_NUMBER': if (pin) pin.num = val; break;
      case 'PIN_NAME': if (pin) pin.name = val; break;
      case 'PIN_SIDE': if (pin) pin.side = val; break;
      case 'PIN_ORIGIN': if (pin) [pin.x = 0, pin.y = 0] = nums(val); break;
      case 'PIN_RADIUS': if (pin) pin.r = nums(val)[0] || 5; break;
      case 'PIN_NET': if (pin) pin.net = val; break;
      case 'PIN_OUTLINE_RELATIVE': if (pin) pin.poly = nums(val); break;
      case 'PIN_END': closePin(); break;
      case 'PART_END': closePin(); closePart(); break;
      case 'OUTLINE_POINTS': {
        closePin(); closePart();
        const v = nums(val);
        for (let i = 0; i + 3 < v.length; i += 2) outline.push(S(v[i]), S(v[i + 1]), S(v[i + 2]), S(v[i + 3]));
        break;
      }
      case 'OUTLINE_SEGMENTED': {
        closePin(); closePart();
        const v = nums(val);
        for (let i = 0; i + 3 < v.length; i += 4) outline.push(S(v[i]), S(v[i + 1]), S(v[i + 2]), S(v[i + 3]));
        break;
      }
      default: break;   // PIN_TYPE, PIN_COMMENT, PART_MUTE, …
    }
  }
  closePin(); closePart();

  // Side: PART_SIDE, or where most of the pins are for "O" (both) parts.
  const out = parts.map((p) => {
    const s = p.side === 'B' || (p.side !== 'T' && p.bottomPins > p.topPins) ? 1 : 0;
    return { r: p.r, d: p.d && p.d !== p.r ? p.d : '', f: '', s, x: p.x, y: p.y, a: 0, o: [], p: p.p };
  });

  const layers = ['TOP', 'BOTTOM'];
  const meta = {
    format: 1, unit: 0.01, source: 'OpenBoardView BVR3', allegro: '', layers, nets, outline, parts: out,
    bufs: { vias: 0, tracks: [1, 2], fills: [3, 4] },
    stats: { objects: parts.length + vias.length / 5, parts: out.length, pins: nPins, nets: nets.length, vias: vias.length / 5, trackSegments: 0, pours: 0, droppedItems: 0, testPoints: vias.length / 5 },
  };
  const bufs = [Int32Array.from(vias), new Int32Array(0), new Int32Array(0), new Int32Array(0), new Int32Array(0)];
  return { json: JSON.stringify(meta), bufs };
}

// ---------------------------------------------------------------------------
// The older "BVRAW_FORMAT_1": inches, one line per pin.
//   <<Layout>>  outline points "x y z"
//   <<Pin>>     part (T|B) id pin x y layer net
//   <<Nail>>    … x y type grid (T|B) netid net
export const looksLikeBVR1 = (text) => /^\s*BVRAW_FORMAT_1\b/.test(text.slice(0, 64));

export function parseBVR1(text) {
  const U = 100000;   // inches -> 1/100 mil
  const S = (v) => Math.round(v * U);
  const nets = [''], netIdx = new Map();
  const net = (n) => {
    if (!n) return 0;
    let i = netIdx.get(n);
    if (i === undefined) { i = nets.length; nets.push(n); netIdx.set(n, i); }
    return i;
  };
  const pts = [], byName = new Map(), order = [], nails = [];
  let block = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('<<')) { block = line; continue; }
    if (block === '<<Layout>>') {
      const m = /^(-?[\d.]+)[\s,]+(-?[\d.]+)/.exec(line);
      if (m) pts.push([+m[1], +m[2]]);
    } else if (block === '<<Pin>>') {
      const m = /^(\S+)\s+\((T|B)\)\s+\S+\s+(\S+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+\S+\s*(.*)$/.exec(line);
      if (!m) continue;
      let p = byName.get(m[1]);
      if (!p) { p = { r: m[1], bottom: m[2] === 'B', pins: [] }; byName.set(m[1], p); order.push(p); }
      p.pins.push({ name: m[3], x: +m[4], y: +m[5], net: net(m[6].trim()) });
    } else if (block === '<<Nail>>') {
      const m = /(-?\d+\.\d+)\s+(-?\d+\.\d+)\s+\S+\s+\S+\s+\((T|B)\)\s+\S+\s+(\S+)/.exec(line);
      if (m) nails.push([+m[1], +m[2], m[4]]);
    }
  }
  if (!order.length) throw new Error('This BVRAW_FORMAT_1 file has no pins.');

  let nPins = 0;
  const parts = order.map((p) => {
    const P = p.pins.map((q) => {
      let d = Infinity;
      for (const o of p.pins) if (o !== q) d = Math.min(d, Math.hypot(o.x - q.x, o.y - q.y));
      const size = Math.max(0.006, Math.min(0.06, Number.isFinite(d) ? d * 0.6 : 0.024));
      return [q.name, q.net, S(q.x), S(q.y), S(size), S(size), p.pins.length <= 3 ? 'r' : 'c'];
    });
    let cx = 0, cy = 0;
    for (const q of p.pins) { cx += q.x; cy += q.y; }
    nPins += P.length;
    return { r: p.r, d: '', f: '', s: p.bottom ? 1 : 0, x: S(cx / p.pins.length), y: S(cy / p.pins.length), a: 0, o: [], p: P };
  });

  const outline = [];
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = pts[i - 1], [c, d] = pts[i];
    if (a !== c || b !== d) outline.push(S(a), S(b), S(c), S(d));
  }
  const vias = [];
  for (const [x, y, n] of nails) vias.push(S(x), S(y), S(0.02), 0, netIdx.get(n) || 0);

  const meta = {
    format: 1, unit: 0.01, source: 'OpenBoardView BVR1', allegro: '', layers: ['TOP', 'BOTTOM'], nets, outline, parts,
    bufs: { vias: 0, tracks: [1, 2], fills: [3, 4] },
    stats: { objects: nPins + nails.length, parts: parts.length, pins: nPins, nets: nets.length, vias: nails.length, trackSegments: 0, pours: 0, droppedItems: 0, testPoints: nails.length },
  };
  const bufs = [Int32Array.from(vias), new Int32Array(0), new Int32Array(0), new Int32Array(0), new Int32Array(0)];
  return { json: JSON.stringify(meta), bufs };
}
