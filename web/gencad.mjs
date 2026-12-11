// SPDX-License-Identifier: GPL-3.0-or-later
//
// GenCAD 1.4 (.cad) reader. Produces the same result as the Allegro
// exporter (src/brd_export.cpp): { json, bufs } with parts, pins, nets,
// outline, and Int32 buffers for vias, traces and pours per layer.
//
// Handles $HEADER units, $BOARD outline, $PADS / $PADSTACKS sizes and
// shapes, $SHAPES pins and outline graphics, $COMPONENTS placement
// (position, side, rotation, mirror), $DEVICES values, $SIGNALS nets,
// and, when present, $TRACKS / $ROUTES traces and vias.
//
// Many boardview .cad files are pin-only (no outlines, traces or vias);
// pins with no size get one from their spacing so they stay visible.

const OUT_PER_INCH = 100000;   // output unit: 0.01 mil

export function looksLikeGenCAD(text) {
  return /^\s*\$HEADER\b/.test(text.slice(0, 2000)) && /\bGENCAD\b/i.test(text.slice(0, 2000));
}

// Split a line into words; "quoted strings" stay whole.
function words(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

function unitScale(w) {
  // How many file units make one inch.
  const kind = (w[1] || 'INCH').toUpperCase(), n = parseFloat(w[2]) || 1;
  const perInch = { INCH: 1, THOU: 1000, MIL: 1000, MM: 25.4, MM100: 2540, USER: n, USERCM: n * 2.54, USERMM: n * 25.4, USERM: n * 0.0254 }[kind] || 1;
  return OUT_PER_INCH / perInch;
}

// Geometry lines (LINE / ARC / CIRCLE / RECTANGLE) as segments, file units.
function geomSegs(w, out) {
  const k = w[0].toUpperCase(), f = w.slice(1).map(Number);
  if (k === 'LINE') out.push([f[0], f[1], f[2], f[3]]);
  else if (k === 'RECTANGLE') {
    const [x, y, ww, hh] = f;
    out.push([x, y, x + ww, y], [x + ww, y, x + ww, y + hh], [x + ww, y + hh, x, y + hh], [x, y + hh, x, y]);
  } else if (k === 'CIRCLE') arcSegs(f[0], f[1], f[2], 0, 2 * Math.PI, out);
  else if (k === 'ARC') {
    // ARC x1 y1 x2 y2 xc yc, counter-clockwise from start to end.
    const [x1, y1, x2, y2, xc, yc] = f, r = Math.hypot(x1 - xc, y1 - yc);
    const a0 = Math.atan2(y1 - yc, x1 - xc);
    let a1 = Math.atan2(y2 - yc, x2 - xc);
    if (a1 <= a0) a1 += 2 * Math.PI;
    arcSegs(xc, yc, r, a0, a1, out);
  }
}
function arcSegs(cx, cy, r, a0, a1, out) {
  if (!(r > 0)) return;
  const n = Math.max(8, Math.min(48, Math.ceil((a1 - a0) * 8)));
  let px = cx + r * Math.cos(a0), py = cy + r * Math.sin(a0);
  for (let i = 1; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n, x = cx + r * Math.cos(a), y = cy + r * Math.sin(a);
    out.push([px, py, x, y]); px = x; py = y;
  }
}

function bbox(segs) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of segs) {
    x0 = Math.min(x0, s[0], s[2]); x1 = Math.max(x1, s[0], s[2]);
    y0 = Math.min(y0, s[1], s[3]); y1 = Math.max(y1, s[1], s[3]);
  }
  return x1 >= x0 ? [x0, y0, x1, y1] : null;
}

export function parseGenCAD(text, onProgress = () => {}) {
  const lines = text.split(/\r?\n/);
  let scale = 1, sec = '', version = '';
  const outline = [];
  const pads = new Map();        // name -> { shape, w, h, drill }
  const stacks = new Map();      // name -> { pad, drill }
  const shapes = new Map();      // name -> { pins: [{ name, pad, x, y, rot, mir }], segs, th }
  const devices = new Map();     // name -> value
  const comps = [];              // { ref, x, y, bottom, rot, shape, mirX, mirY, device }
  const signals = [];            // [name, [[ref, pin], ...]]
  const trackW = new Map();      // track name -> width
  const layerIdx = new Map(), layerNames = [];
  const routeSegs = [], vias = [];

  let cur = null, curSig = null, route = null;
  const layerOf = (name) => {
    name = (name || 'TOP').toUpperCase();
    if (!layerIdx.has(name)) { layerIdx.set(name, layerNames.length); layerNames.push(name); }
    return layerIdx.get(name);
  };

  for (let li = 0; li < lines.length; li++) {
    if ((li & 0xffff) === 0) onProgress(li, lines.length);
    const line = lines[li].trim();
    if (!line) continue;
    if (line[0] === '$') { sec = line.toUpperCase(); cur = null; curSig = null; route = null; continue; }
    const w = words(line), k = w[0].toUpperCase();

    switch (sec) {
      case '$HEADER':
        if (k === 'UNITS') scale = unitScale(w);
        else if (k === 'GENCAD') version = w[1] || '';
        break;
      case '$BOARD':
        if (k === 'LINE' || k === 'ARC' || k === 'CIRCLE' || k === 'RECTANGLE') geomSegs(w, outline);
        break;
      case '$PADS':
        if (k === 'PAD') { cur = { shape: (w[2] || '').toUpperCase(), segs: [], drill: parseFloat(w[3]) || 0 }; pads.set(w[1], cur); }
        else if (cur && (k === 'LINE' || k === 'ARC' || k === 'CIRCLE' || k === 'RECTANGLE')) geomSegs(w, cur.segs);
        break;
      case '$PADSTACKS':
        if (k === 'PADSTACK') { cur = { pad: null, drill: parseFloat(w[2]) || 0, layer: '' }; stacks.set(w[1], cur); }
        else if (cur && k === 'PAD') {
          // Prefer the pad on TOP / ALL; otherwise the first one listed.
          const layer = (w[2] || '').toUpperCase();
          if (!cur.pad || ((layer === 'TOP' || layer === 'ALL') && cur.layer !== 'TOP' && cur.layer !== 'ALL')) { cur.pad = w[1]; cur.layer = layer; }
        }
        break;
      case '$SHAPES':
        if (k === 'SHAPE') { cur = { pins: [], segs: [], th: false }; shapes.set(w[1], cur); }
        else if (!cur) break;
        else if (k === 'PIN') cur.pins.push({ name: w[1], pad: w[2], x: +w[3], y: +w[4], rot: +w[6] || 0, mir: w[7] && w[7] !== '0' });
        else if (k === 'INSERT') cur.th = /^TH$/i.test(w[1] || '');
        else if (k === 'LINE' || k === 'ARC' || k === 'CIRCLE' || k === 'RECTANGLE') geomSegs(w, cur.segs);
        break;
      case '$COMPONENTS':
        if (k === 'COMPONENT') { cur = { ref: w[1], x: 0, y: 0, bottom: false, rot: 0, shape: '', mirX: false, mirY: false, device: '' }; comps.push(cur); }
        else if (!cur) break;
        else if (k === 'PLACE') { cur.x = +w[1]; cur.y = +w[2]; }
        else if (k === 'LAYER') cur.bottom = /^BOTTOM$/i.test(w[1]);
        else if (k === 'ROTATION') cur.rot = +w[1] || 0;
        else if (k === 'SHAPE') { cur.shape = w[1]; const m = (w[2] || '').toUpperCase(); cur.mirX = m === 'MIRRORX'; cur.mirY = m === 'MIRRORY'; }
        else if (k === 'DEVICE') cur.device = w[1];
        break;
      case '$DEVICES':
        if (k === 'DEVICE') { cur = { name: w[1], part: '', value: '' }; devices.set(w[1], cur); }
        else if (!cur) break;
        else if (k === 'PART') cur.part = w[1];
        else if (k === 'VALUE') cur.value = w.slice(1).join(' ');
        break;
      case '$SIGNALS':
        if (k === 'SIGNAL') { curSig = [w[1], []]; signals.push(curSig); }
        else if (curSig && k === 'NODE') curSig[1].push([w[1], w[2]]);
        break;
      case '$TRACKS':
        if (k === 'TRACK') trackW.set(w[1], parseFloat(w[2]) || 0);
        break;
      case '$ROUTES':
        if (k === 'ROUTE') route = { net: w[1], width: 0, layer: layerOf('TOP') };
        else if (!route) break;
        else if (k === 'TRACK') route.width = trackW.get(w[1]) || 0;
        else if (k === 'LAYER') route.layer = layerOf(w[1]);
        else if (k === 'LINE' || k === 'ARC') { const segs = []; geomSegs(w, segs); for (const s of segs) routeSegs.push([route.layer, s, route.width, route.net]); }
        else if (k === 'VIA') {
          // VIA padstack x y layer drill
          const st = stacks.get(w[1]), pad = st && pads.get(st.pad), bb = pad && bbox(pad.segs);
          // VIA padstack x y layer drill [id]; a negative drill means "use the padstack's".
          const drill = parseFloat(w[5]);
          vias.push([+w[2], +w[3], bb ? Math.max(bb[2] - bb[0], bb[3] - bb[1]) : 0, drill > 0 ? drill : st?.drill || 0, route.net]);
        }
        break;
    }
  }

  // ------------------------------------------------------------ nets
  const nets = [''], netOf = new Map(), pinNet = new Map();
  for (const [name, nodes] of signals) {
    let i = netOf.get(name);
    if (i === undefined) { i = nets.length; nets.push(name); netOf.set(name, i); }
    for (const [ref, pin] of nodes) pinNet.set(`${ref}\u0000${pin}`, i);
  }

  // ------------------------------------------------------------ parts
  const S = (v) => Math.round(v * scale);
  const padInfo = (name) => {
    const st = stacks.get(name), pad = pads.get(st ? st.pad : name);
    const bb = pad && bbox(pad.segs);
    const shape = !pad ? 'r' : /ROUND/.test(pad.shape) ? 'c' : /FINGER|BULLET|OBLONG|OVAL/.test(pad.shape) ? 'o' : 'r';
    return { w: bb ? bb[2] - bb[0] : 0, h: bb ? bb[3] - bb[1] : 0, shape, drill: (st && st.drill) || (pad && pad.drill) || 0 };
  };

  const parts = [];
  let nPins = 0;
  for (const c of comps) {
    const sh = shapes.get(c.shape);
    if (!sh) continue;
    const dev = devices.get(c.device) || devices.get(c.ref);
    const value = dev ? dev.value || dev.part || '' : '';
    const rad = (c.rot * Math.PI) / 180, cs = Math.cos(rad), sn = Math.sin(rad);
    // MIRRORY mirrors the shape across its Y axis (x -> -x), MIRRORX across
    // its X axis (y -> -y); then rotate counter-clockwise, then move. Checked
    // against via and test-point positions on a CAMCAD export (LA-J143P):
    // bottom pins land a median 29 mil from a via on their own net this way,
    // ~200 mil the other way round.
    const xf = (x, y) => {
      if (c.mirY) x = -x;
      if (c.mirX) y = -y;
      return [c.x + x * cs - y * sn, c.y + x * sn + y * cs];
    };
    const pins = sh.pins.map((p) => {
      const [x, y] = xf(p.x, p.y);
      const info = padInfo(p.pad);
      const quarter = Math.round((((c.rot + p.rot) % 180) + 180) % 180 / 90) % 2 === 1;
      return { name: p.name, x, y, w: quarter ? info.h : info.w, h: quarter ? info.w : info.h, shape: info.shape, th: sh.th || info.drill > 0, net: pinNet.get(`${c.ref}\u0000${p.name}`) || 0 };
    });
    // Pins without a pad size: half the distance to the nearest pin of the
    // same part (6-60 mil), so connectors and the like are still visible.
    const unsized = pins.filter((p) => !(p.w > 0 && p.h > 0));
    if (unsized.length) {
      const mil = 100 / scale;   // file units per mil (1 mil = 100 output units)
      for (const p of unsized) {
        let d = Infinity;
        for (const q of pins) if (q !== p) d = Math.min(d, Math.hypot(q.x - p.x, q.y - p.y));
        const size = Math.max(6 * mil, Math.min(60 * mil, Number.isFinite(d) ? d * 0.55 : 20 * mil));
        p.w = p.h = size;
        if (p.shape === 'r') p.shape = 'c';
      }
    }
    const o = [];
    for (const s of sh.segs) { const [a, b] = xf(s[0], s[1]), [cc, d] = xf(s[2], s[3]); o.push(S(a), S(b), S(cc), S(d)); }
    parts.push({
      r: c.ref, d: value, f: c.shape, s: c.bottom ? 1 : 0, x: S(c.x), y: S(c.y), a: c.rot, o,
      p: pins.map((p) => [p.name, p.net, S(p.x), S(p.y), S(p.w), S(p.h), p.shape + (p.th ? 't' : '')]),
    });
    nPins += pins.length;
  }

  // Some converted files (e.g. "Convert PCB ACE ASC HTML FZ TO CAD") keep
  // the y-down coordinates of the format they came from, so the whole board
  // comes out mirrored. Seen from above, a top-side IC numbers its pins
  // counter-clockwise; if most top-side ICs run clockwise (and bottom-side
  // ones counter-clockwise), flip y throughout.
  const flipY = looksMirrored(parts);
  if (flipY) {
    for (const p of parts) {
      p.y = -p.y; p.a = (360 - p.a) % 360;
      for (let i = 1; i < p.o.length; i += 2) p.o[i] = -p.o[i];
      for (const q of p.p) q[3] = -q[3];
    }
    for (const s of outline) { s[1] = -s[1]; s[3] = -s[3]; }
    for (const [, s] of routeSegs) { s[1] = -s[1]; s[3] = -s[3]; }
    for (const v of vias) v[1] = -v[1];
  }

  // ------------------------------------------------------------ copper
  // Layers: TOP first, BOTTOM last, inner layers in between in file order.
  if (!layerIdx.has('TOP')) layerOf('TOP');
  if (!layerIdx.has('BOTTOM')) layerOf('BOTTOM');
  const order = [...layerNames].sort((a, b) => (a === 'TOP' ? -1 : b === 'TOP' ? 1 : a === 'BOTTOM' ? 1 : b === 'BOTTOM' ? -1 : layerIdx.get(a) - layerIdx.get(b)));
  const remap = layerNames.map((n) => order.indexOf(n));
  const tracks = order.map(() => []);
  for (const [l, s, wd, net] of routeSegs) tracks[remap[l]].push(S(s[0]), S(s[1]), S(s[2]), S(s[3]), S(wd), netOf.get(net) || 0);
  const viaBuf = [];
  for (const [x, y, dia, drill, net] of vias) viaBuf.push(S(x), S(y), S(dia), S(drill), netOf.get(net) || 0);

  const L = order.length;
  const meta = {
    format: 1, unit: 0.01, source: `GenCAD ${version}`.trim(), allegro: '', sourceUnitMm: (25.4 * scale) / OUT_PER_INCH,
    layers: order,
    nets,
    outline: outline.flatMap((s) => [S(s[0]), S(s[1]), S(s[2]), S(s[3])]),
    parts,
    bufs: { vias: 0, tracks: order.map((_, i) => 1 + i), fills: order.map((_, i) => 1 + L + i) },
    stats: { objects: lines.length, parts: parts.length, pins: nPins, nets: nets.length, vias: vias.length, trackSegments: routeSegs.length, pours: 0, droppedItems: 0, ...(flipY ? { mirrorFixed: true } : {}) },
  };
  const bufs = [Int32Array.from(viaBuf), ...tracks.map((t) => Int32Array.from(t)), ...order.map(() => new Int32Array(0))];
  return { json: JSON.stringify(meta), bufs };
}

// Pin-numbering direction of ring-shaped ICs (pins 1..n going round the
// part): +1 counter-clockwise, -1 clockwise, 0 not a ring.
function ringTurn(p) {
  const pins = p.p.filter((q) => /^\d+$/.test(q[0])).sort((a, b) => a[0] - b[0]);
  if (pins.length < 8 || pins.length > 200) return 0;
  let cx = 0, cy = 0;
  for (const q of pins) { cx += q[2]; cy += q[3]; }
  cx /= pins.length; cy /= pins.length;
  let turn = 0;
  for (let i = 0; i + 1 < pins.length; i++) {
    let d = Math.atan2(pins[i + 1][3] - cy, pins[i + 1][2] - cx) - Math.atan2(pins[i][3] - cy, pins[i][2] - cx);
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    turn += d;
  }
  return turn > 5 ? 1 : turn < -5 ? -1 : 0;
}

function looksMirrored(parts) {
  let right = 0, wrong = 0;
  for (const p of parts) {
    if (!/^P?U/i.test(p.r)) continue;
    const t = ringTurn(p);
    if (!t) continue;
    if ((t > 0) === !p.s) right++; else wrong++;
  }
  return wrong >= 6 && wrong >= 4 * right;
}
