// SPDX-License-Identifier: GPL-3.0-or-later
//
// Test-Link / BRDOUT text boardview (.brd), as used for many Apple and
// Lenovo boards. Often stored "encoded": every byte except CR, LF and NUL is
// rotated left by two bits and inverted; such files start with 23 E2 63 28.
//
//   str_length: / var_data:  counts (outline points, parts, pins, nails)
//   Format:  board outline points (x y), mils
//   Parts:   name, type/side code, index of the part's last pin (cumulative)
//   Pins:    x y probe part# net   (net empty -> take it from the nail with
//            that probe number)
//   Nails:   probe x y side(1 = top) net
//
// No pin names or pad sizes: pins are numbered in order within their part
// and sized from their spacing. Output: the same format as the other
// readers (see gencad.mjs).

const MAGIC = [0x23, 0xe2, 0x63, 0x28];

export function looksLikeTestLink(bytes) {
  if (bytes.length > 4 && MAGIC.every((b, i) => bytes[i] === b)) return true;
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  return /^\s*str_length:/m.test(head) && /^\s*var_data:/m.test(head);
}

function decode(bytes) {
  if (!MAGIC.every((b, i) => bytes[i] === b)) return new TextDecoder('latin1').decode(bytes);
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    out[i] = c === 13 || c === 10 || c === 0 ? c : ~((c >> 6) | (c << 2)) & 0xff;
  }
  return new TextDecoder('latin1').decode(out);
}

export function parseTestLink(bytes) {
  const text = decode(bytes);
  const U = 100;   // mils -> 1/100 mil
  const nets = [''], netIdx = new Map();
  const net = (n) => {
    if (!n) return 0;
    let i = netIdx.get(n);
    if (i === undefined) { i = nets.length; nets.push(n); netIdx.set(n, i); }
    return i;
  };

  const fmt = [], partRows = [], pinRows = [], nails = [];
  let block = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const k = line.toLowerCase();
    if (k === 'str_length:' || k === 'var_data:') { block = k; continue; }
    if (k === 'format:') { block = 'format'; continue; }
    if (k === 'parts:' || k === 'pins1:') { block = 'parts'; continue; }
    if (k === 'pins:' || k === 'pins2:') { block = 'pins'; continue; }
    if (k === 'nails:') { block = 'nails'; continue; }
    const w = line.split(/\s+/);
    if (block === 'format' && w.length >= 2) fmt.push([+w[0], +w[1]]);
    else if (block === 'parts' && w.length >= 3) partRows.push({ name: w[0], type: +w[1], end: +w[2] });
    else if (block === 'pins' && w.length >= 4) pinRows.push({ x: +w[0], y: +w[1], probe: +w[2], part: +w[3], net: w.slice(4).join(' ') });
    else if (block === 'nails' && w.length >= 4) nails.push({ probe: +w[0], x: +w[1], y: +w[2], top: +w[3] === 1, net: w.slice(4).join(' ') });
  }
  if (!partRows.length || !pinRows.length) throw new Error('This Test-Link .brd file has no parts or pins.');

  const nailNet = new Map();
  for (const n of nails) if (n.net && !nailNet.has(n.probe)) nailNet.set(n.probe, n.net);

  // Pins by part (part numbers are 1-based).
  const byPart = partRows.map(() => []);
  for (const p of pinRows) {
    const q = byPart[p.part - 1];
    if (q) q.push(p);
  }

  let nPins = 0;
  const parts = [];
  partRows.forEach((r, i) => {
    const pins = byPart[i];
    if (!pins.length) return;
    // Type/side code: 1 or 4-7 top, 2 or 8+ bottom; bit 0xC set = SMD.
    const bottom = r.type === 2 || r.type >= 8;
    const th = !(r.type & 0xc);
    const P = pins.map((q, j) => {
      let d = Infinity;
      for (const o of pins) if (o !== q) d = Math.min(d, Math.hypot(o.x - q.x, o.y - q.y));
      const size = Math.max(6, Math.min(60, Number.isFinite(d) ? d * 0.6 : 24));
      return [String(j + 1), net(q.net || nailNet.get(q.probe) || ''), Math.round(q.x * U), Math.round(q.y * U),
        Math.round(size * U), Math.round(size * U), (pins.length <= 3 ? 'r' : 'c') + (th ? 't' : '')];
    });
    let cx = 0, cy = 0;
    for (const q of pins) { cx += q.x; cy += q.y; }
    nPins += P.length;
    parts.push({ r: r.name, d: '', f: '', s: bottom ? 1 : 0, x: Math.round((cx / pins.length) * U), y: Math.round((cy / pins.length) * U), a: 0, o: [], p: P });
  });

  const outline = [];
  for (let i = 1; i < fmt.length; i++) {
    const [a, b] = fmt[i - 1], [c, d] = fmt[i];
    if (a !== c || b !== d) outline.push(a * U, b * U, c * U, d * U);
  }
  if (fmt.length > 2) { const [a, b] = fmt[fmt.length - 1], [c, d] = fmt[0]; if (a !== c || b !== d) outline.push(a * U, b * U, c * U, d * U); }

  const vias = [];
  for (const n of nails) vias.push(Math.round(n.x * U), Math.round(n.y * U), 20 * U, 0, netIdx.get(n.net) || 0);

  const meta = {
    format: 1, unit: 0.01, source: 'Test-Link BRD', allegro: '', layers: ['TOP', 'BOTTOM'], nets, outline, parts,
    bufs: { vias: 0, tracks: [1, 2], fills: [3, 4] },
    stats: { objects: partRows.length + pinRows.length + nails.length, parts: parts.length, pins: nPins, nets: nets.length, vias: nails.length, trackSegments: 0, pours: 0, droppedItems: 0, testPoints: nails.length },
  };
  const bufs = [Int32Array.from(vias), new Int32Array(0), new Int32Array(0), new Int32Array(0), new Int32Array(0)];
  return { json: JSON.stringify(meta), bufs };
}
