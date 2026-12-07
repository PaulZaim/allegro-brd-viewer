// SPDX-License-Identifier: GPL-3.0-or-later
//
// XZZPCB boardview reader (.pcb files made for the XZZ app).
//
// Layout (as documented by OpenBoardView's XZZPCBFile, MIT):
//   - The file up to the text marker "v6v6555v6v6" is XORed with the byte at
//     0x10 (when that byte is not 0); "XZZPCB V1.0" then reads at 0.
//   - u32 @0x20: offset (from 0x20) of the main block list; u32 @0x28: of the
//     net list. Both start with a u32 byte size.
//   - Net list: records [u32 size][u32 index][name (size - 8 bytes)].
//   - Main list: records [u8 type][u32 size][body]:
//       0x01 arc       layer, x, y, r, start, end (1/10000 mil, angles x10000)
//       0x05 segment   layer, x1, y1, x2, y2, width, net
//       0x07 part      DES-encrypted (ECB); pins inside (sub-blocks 0x09)
//       0x09 test pad  id, x, y, ?, ?, name, sizes…, net (last u32)
//     Layer 28 is the board edge; 1-16 are copper.
//
// The part records are DES-encrypted. The key is not part of this app; the
// user supplies it (as with OpenBoardView's "XZZ PCB Key" setting). Without
// it the board opens with its outline, copper and test pads only.
//
// Output: the same format as the other readers (see gencad.mjs).
import { desDecryptECB } from './des.mjs';

const MARK = 'v6v6555v6v6';
const RAW_PER_OUT = 100;   // file units are 1/10000 mil; ours are 1/100 mil

export function looksLikeXZZ(bytes) {
  if (bytes.length < 0x11) return false;
  const want = 'XZZPCB', k = bytes[0x10];
  const plain = [...want].every((c, i) => bytes[i] === c.charCodeAt(0));
  const xored = k !== 0 && [...want].every((c, i) => (bytes[i] ^ k) === c.charCodeAt(0));
  return plain || xored;
}

// OpenBoardView's key check: per byte (least significant first) the parity
// pattern 1,1,1,1,1,1,1,0, where 1 means an even number of set bits.
export function xzzKeyLooksValid(key) {
  if (!key || key.length !== 8) return false;
  const want = [1, 1, 1, 1, 1, 1, 1, 0];
  for (let i = 0; i < 8; i++) {
    let t = key[7 - i];
    t ^= t >> 4; t ^= t >> 2; t ^= t >> 1;
    if (((~t) & 1) !== want[i]) return false;
  }
  return true;
}

class KeyError extends Error { constructor(m) { super(m); this.code = 'xzz-key'; } }

export function parseXZZ(src, key = null) {
  const b = new Uint8Array(src);   // copy: the XOR is done in place
  let end = b.length;
  for (let i = 0, m0 = MARK.charCodeAt(0); i + MARK.length <= b.length; i++) {
    if (b[i] !== m0) continue;
    let ok = true;
    for (let j = 1; j < MARK.length && ok; j++) ok = b[i + j] === MARK.charCodeAt(j);
    if (ok) { end = i; break; }
  }
  const x = b[0x10];
  if (x) for (let i = 0; i < end; i++) b[i] ^= x;

  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u32 = (o) => { if (o + 4 > b.length) throw new Error('This XZZ file is truncated.'); return dv.getUint32(o, true); };
  const i32 = (o) => dv.getInt32(o, true);
  const str = (o, n) => new TextDecoder('latin1').decode(b.subarray(o, o + n));

  const mainAt = u32(0x20) + 0x20, netAt = u32(0x28) + 0x20;
  const mainSize = u32(mainAt), netSize = u32(netAt);

  // Nets. Our net 0 is "no net"; XZZ index 0 is also unconnected in practice.
  const nets = [''], netOf = new Map();
  for (let p = netAt + 4, e = netAt + 4 + netSize; p + 8 <= e;) {
    const sz = u32(p), idx = u32(p + 4);
    if (sz < 8) break;
    const name = str(p + 8, sz - 8);
    if (name && name !== 'NC' && name !== 'UNCONNECTED' && !netOf.has(idx)) { netOf.set(idx, nets.length); nets.push(name); }
    p += sz;
  }
  const net = (idx) => netOf.get(idx) || 0;

  const edge = [], copper = new Map(), pads = [], encParts = [];
  const arcSegs = arcSegments;
  const addCopper = (layer, s, w, n) => { if (!copper.has(layer)) copper.set(layer, []); copper.get(layer).push([...s, w, n]); };

  for (let p = mainAt + 4, e = mainAt + 4 + mainSize; p + 5 <= e;) {
    const type = b[p], sz = u32(p + 1), o = p + 5;
    if (o + sz > b.length) throw new Error('This XZZ file is truncated.');
    if (type === 0x05 && sz >= 24) {
      const layer = u32(o), s = [i32(o + 4), i32(o + 8), i32(o + 12), i32(o + 16)], w = i32(o + 20);
      if (layer === 28) edge.push(s);
      else if (layer >= 1 && layer <= 16) addCopper(layer, s, w, sz >= 28 ? net(u32(o + 24)) : 0);
    } else if (type === 0x01 && sz >= 24) {
      const layer = u32(o), segs = arcSegs(i32(o + 4), i32(o + 8), i32(o + 12), i32(o + 16) / 10000, i32(o + 20) / 10000);
      if (layer === 28) edge.push(...segs);
      else if (layer >= 1 && layer <= 16) for (const s of segs) addCopper(layer, s, sz >= 28 ? i32(o + 24) : 0, sz >= 32 ? net(u32(o + 28)) : 0);
    } else if (type === 0x09 && sz >= 28) {
      const nl = u32(o + 20), name = str(o + 24, nl), size = o + 24 + nl + 4 <= o + sz ? i32(o + 24 + nl) : 0;
      // Net: 32 bytes after the name, as in pin records (older files: the last u32).
      const at = o + 24 + nl + 32, n = at + 4 <= o + sz ? u32(at) : u32(o + sz - 4);
      pads.push({ name, x: i32(o + 4), y: i32(o + 8), size, net: net(n) });
    } else if (type === 0x07) {
      encParts.push(b.subarray(o, o + sz));
    }
    p = o + sz;
  }

  // Parts (need the key).
  const parts = [];
  if (key && encParts.length) {
    if (!xzzKeyLooksValid(key)) throw new KeyError('That XZZ key is not valid (it fails the key check).');
    let bad = 0;
    for (const enc of encParts) {
      const part = readPart(desDecryptECB(enc, key), net);
      if (part) parts.push(part); else bad++;
    }
    if (bad > encParts.length / 2) throw new KeyError('That XZZ key does not decrypt this file.');
  }

  // XZZ files usually draw the board twice: the top side, and next to it the
  // bottom side as seen from below (mirrored across the line between the
  // two copies). Each part says which side it is on; fold the bottom copy
  // back onto the top so both sides share one set of coordinates.
  const fold = dualFold(edge, parts);
  const at = (x, y, bottom) => (fold && bottom ? fold.map(x, y) : [x, y]);
  const outlineSegs = fold ? fold.topEdge : edge;
  const S = (v) => Math.round(v / RAW_PER_OUT);
  const mil = 10000;   // raw units per mil
  let nPins = 0;
  const out = parts.map((p) => {
    const pins = p.pins.map((q) => { const [x, y] = at(q.x, q.y, p.bottom); return { ...q, x, y }; });
    let cx = 0, cy = 0;
    for (const q of pins) { cx += q.x; cy += q.y; }
    cx /= pins.length; cy /= pins.length;
    const P = pins.map((q) => {
      let d = Infinity;
      for (const o of pins) if (o !== q) d = Math.min(d, Math.hypot(o.x - q.x, o.y - q.y));
      const size = Math.max(6 * mil, Math.min(60 * mil, Number.isFinite(d) ? d * 0.6 : 24 * mil));
      return [q.name, q.net, S(q.x), S(q.y), S(size), S(size), pins.length <= 3 ? 'r' : 'c'];
    });
    nPins += P.length;
    const o = [];
    for (const [x1, y1, x2, y2] of p.outline) { const a = at(x1, y1, p.bottom), b = at(x2, y2, p.bottom); o.push(S(a[0]), S(a[1]), S(b[0]), S(b[1])); }
    const rot = ((fold && p.bottom ? fold.angle(p.rot) : p.rot) % 360 + 360) % 360;
    return { r: p.ref, d: p.device && p.device !== p.ref ? p.device : '', f: '', s: p.bottom ? 1 : 0, x: S(cx), y: S(cy), a: rot, o, p: P };
  });

  const vias = [];
  for (const t of pads) {
    const [x, y] = fold && fold.inBottom(t.x, t.y) ? fold.map(t.x, t.y) : [t.x, t.y];
    vias.push(S(x), S(y), S(t.size > 0 && t.size < 200 * mil ? t.size : 40 * mil), 0, t.net);
  }

  const layerIds = [...copper.keys()].sort((a, b) => a - b);
  const layers = layerIds.length ? layerIds.map((l, i) => (i === 0 ? 'TOP' : i === layerIds.length - 1 ? 'BOTTOM' : `L${l}`)) : ['TOP', 'BOTTOM'];
  const tracks = layerIds.map((l) => {
    const t = [];
    for (const [x1, y1, x2, y2, w, n] of copper.get(l)) t.push(S(x1), S(y1), S(x2), S(y2), S(w), n);
    return Int32Array.from(t);
  });
  while (tracks.length < layers.length) tracks.push(new Int32Array(0));

  const outline = [];
  for (const s of outlineSegs) outline.push(S(s[0]), S(s[1]), S(s[2]), S(s[3]));

  const L = layers.length;
  const meta = {
    format: 1, unit: 0.01, source: 'XZZPCB', allegro: '', layers, nets, outline, parts: out,
    bufs: { vias: 0, tracks: layers.map((_, i) => 1 + i), fills: layers.map((_, i) => 1 + L + i) },
    stats: {
      objects: encParts.length + pads.length, parts: out.length, pins: nPins, nets: nets.length,
      vias: pads.length, trackSegments: tracks.reduce((n, t) => n + t.length / 6, 0), pours: 0, droppedItems: 0,
      testPoints: pads.length, lockedParts: key ? 0 : encParts.length,
    },
  };
  const bufs = [Int32Array.from(vias), ...tracks, ...layers.map(() => new Int32Array(0))];
  return { json: JSON.stringify(meta), bufs };
}

function arcSegments(cx, cy, r, a0, a1) {
  if (a0 > a1) [a0, a1] = [a1, a0];
  if (a1 - a0 > 180) a0 += 360;   // as OpenBoardView: take the short way round
  const out = [], n = 10, d = Math.PI / 180;
  let px = cx + r * Math.cos(a0 * d), py = cy + r * Math.sin(a0 * d);
  for (let i = 1; i < n; i++) {
    const a = (a0 + (a1 - a0) * i / (n - 1)) * d, qx = cx + r * Math.cos(a), qy = cy + r * Math.sin(a);
    out.push([px, py, qx, qy]); px = qx; py = qy;
  }
  return out;
}

// One decrypted part record -> { ref, device, pins: [{name, x, y, net}] }, or
// null if it does not have the expected layout (wrong key).
function readPart(buf, net) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ok = (o, n = 4) => o >= 0 && o + n <= buf.length;
  const u32 = (o) => dv.getUint32(o, true), i32 = (o) => dv.getInt32(o, true);
  const str = (o, n) => new TextDecoder('latin1').decode(buf.subarray(o, o + n));
  const sane = (n) => n >= 0 && n < 4096;
  if (!ok(0)) return null;
  const size = u32(0);
  if (size + 4 > buf.length || size + 4 < buf.length - 8) return null;   // DES pads to 8 bytes
  // Header: copper layer (1 top, 16 bottom), x, y, rotation x10000, 2 bytes.
  const layer = u32(4), rot = i32(16) / 10000;
  let p = 4 + 18;
  if (!ok(p)) return null;
  const gl = u32(p); p += 4;
  if (!sane(gl) || !ok(p, gl)) return null;
  const device = str(p, gl); p += gl;
  if (buf[p] !== 0x06) return null;
  p += 31;
  if (!ok(p)) return null;
  const nl = u32(p); p += 4;
  if (!sane(nl) || !ok(p, nl)) return null;
  const ref = str(p, nl); p += nl;
  const pins = [], outline = [];
  while (p < size + 4) {
    const t = buf[p]; p += 1;
    if (t === 0x05 && ok(p, 24)) {   // silkscreen line: size, layer, x1, y1, x2, y2, width
      outline.push([i32(p + 8), i32(p + 12), i32(p + 16), i32(p + 20)]);
      p += u32(p) + 4;
    } else if (t === 0x01 && ok(p, 28)) {   // silkscreen arc: size, layer, x, y, r, start, end
      outline.push(...arcSegments(i32(p + 8), i32(p + 12), i32(p + 16), i32(p + 20) / 10000, i32(p + 24) / 10000));
      p += u32(p) + 4;
    } else if (t === 0x01 || t === 0x05 || t === 0x06) {
      if (!ok(p)) return null;
      p += u32(p) + 4;
    } else if (t === 0x09) {
      if (!ok(p)) return null;
      const bsz = u32(p), endp = p + bsz + 4;
      let q = p + 8;
      if (!ok(q, 20)) return null;
      const x = i32(q), y = i32(q + 4); q += 16;
      const pl = u32(q); q += 4;
      if (!sane(pl) || !ok(q, pl)) return null;
      const name = str(q, pl); q += pl + 32;
      const n = ok(q) ? net(u32(q)) : 0;
      pins.push({ name, x, y, net: n });
      p = endp;
    } else if (t !== 0x00) {
      break;   // unknown sub-block: keep what we have, as OpenBoardView does
    }
  }
  return pins.length ? { ref: ref.trim(), device: device.trim(), bottom: layer === 16, rot, outline, pins } : null;
}

// If the edge is two equal boxes side by side or stacked (top copy and the
// mirrored bottom copy), return how to map bottom-copy points onto the top
// copy. Which box is the top is decided by where the top-side parts are.
function dualFold(segs, parts) {
  if (segs.length < 8) return null;
  for (const axis of [0, 1]) {
    const iv = segs.map((s) => [Math.min(s[axis], s[axis + 2]), Math.max(s[axis], s[axis + 2])]).sort((a, b) => a[0] - b[0]);
    const g = [];
    for (const [a, c] of iv) { const l = g[g.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], c); else g.push([a, c]); }
    if (g.length !== 2) continue;
    const w0 = g[0][1] - g[0][0], w1 = g[1][1] - g[1][0];
    if (!(w0 > 0 && Math.abs(w0 - w1) / w0 < 0.02)) continue;
    const mid = (g[0][1] + g[1][0]) / 2;
    let lo = 0, hi = 0;
    for (const p of parts) if (!p.bottom) { const v = p.pins[0][axis === 0 ? 'x' : 'y']; if (v < mid) lo++; else hi++; }
    const top = hi > lo ? g[1] : g[0], bot = hi > lo ? g[0] : g[1];
    const inBottom = (x, y) => ((axis === 0 ? x : y) < mid) === (bot === g[0]);
    const flip = (v) => top[0] + (bot[1] - v);   // mirror across the gap between the copies
    return {
      inBottom,
      map: (x, y) => (axis === 0 ? [flip(x), y] : [x, flip(y)]),
      angle: (a) => (axis === 0 ? 180 - a : -a),
      topEdge: segs.filter((s) => !inBottom((s[0] + s[2]) / 2, (s[1] + s[3]) / 2)),
    };
  }
  return null;
}
