// SPDX-License-Identifier: GPL-3.0-or-later
//
// Runs the wasm parser in Node on a local .brd and checks the result.
//
//   node test/sanity.mjs path/to/board.brd|board.cad [expect.json ...]
//
// With no expect files, every test/expect-*.json whose "detect" part is on
// the board is applied. Prints stats either way. Nothing is written to disk.
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseBrd } from '../web/parse-core.mjs';
import { looksLikeGenCAD, parseGenCAD } from '../web/gencad.mjs';
import { bundleASC, parseASC } from '../web/asc.mjs';
import { looksLikeXZZ, parseXZZ } from '../web/xzz.mjs';
import { looksLikeBVR, parseBVR, looksLikeBVR1, parseBVR1 } from '../web/bvr.mjs';
import { looksLikeTestLink, parseTestLink } from '../web/testlink.mjs';
import { parseKeyHex } from '../web/des.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// An ASC set is several .asc files: take them all, as the app does.
const args = process.argv.slice(2);
const ascPaths = args.filter((a) => /\.asc$/i.test(a));
const [brdPath, ...expectArgs] = ascPaths.length ? [ascPaths[0], ...args.filter((a) => !/\.asc$/i.test(a))] : args;
if (!brdPath) {
  console.error('usage: node test/sanity.mjs board.brd|board.cad|*.asc [expect.json ...]');
  process.exit(2);
}

// Load the exact browser build; hand it the .wasm bytes since there is no
// fetch() of local files in Node.
const buildDir = path.join(here, '../build/web');
const { default: createBrdParser } = await import(path.join(buildDir, 'brdparse.mjs'));
const wasmBinary = await readFile(path.join(buildDir, 'brdparse.wasm'));
const bytes = await readFile(brdPath);

let lastPct = -1;
const t0 = performance.now();
const text = bytes.subarray(0, 2000).toString('latin1');
const { json, bufs, heapBytes = 0 } = ascPaths.length
  ? parseASC(bundleASC(await Promise.all(ascPaths.map(async (p) => [path.basename(p), await readFile(p, 'latin1')]))))
  : looksLikeXZZ(bytes) ? parseXZZ(bytes, parseKeyHex(process.env.XZZ_KEY))   // key from the environment, never stored
  : looksLikeTestLink(bytes) ? parseTestLink(bytes)
  : looksLikeBVR1(text) ? parseBVR1(bytes.toString('latin1'))
  : looksLikeBVR(text) ? parseBVR(bytes.toString('latin1'))
  : looksLikeGenCAD(text)
  ? parseGenCAD(bytes.toString('utf8'))
  : await parseBrd(createBrdParser, bytes, (phase, done, max) => {
    if (phase === 0) {
      const pct = Math.floor((100 * done) / Math.max(max, 1));
      if (pct >= lastPct + 10) { process.stderr.write(`parsing ${pct}%\n`); lastPct = pct; }
    } else if (done === 0) process.stderr.write('extracting\n');
  }, { wasmBinary });
const ms = performance.now() - t0;
const B = JSON.parse(json);

console.log(`parsed ${(bytes.length / 1048576).toFixed(1)} MB in ${(ms / 1000).toFixed(2)} s, wasm heap ${(heapBytes / 1048576).toFixed(0)} MB`);
console.log(`${B.source || 'Allegro ' + B.allegro}, ${B.layers.length} copper layers: ${B.layers.join(', ')}`);
console.log('stats', B.stats);

// Cross-check the buffers against the stats.
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failures++; };
const trackSegs = B.bufs.tracks.reduce((n, i) => n + bufs[i].length / 6, 0);
check(bufs[B.bufs.vias].length / 5 === B.stats.vias, `via buffer holds ${B.stats.vias} vias`);
check(trackSegs === B.stats.trackSegments, `track buffers hold ${B.stats.trackSegments} segments`);
let pours = 0;
for (const i of B.bufs.fills) {
  const F = bufs[i];
  for (let k = 0; k < F.length;) { const rings = F[k + 1]; k += 2; for (let r = 0; r < rings; r++) k += 1 + 2 * F[k]; pours++; if (k > F.length) { check(false, 'fill stream overruns'); break; } }
}
check(pours === B.stats.pours, `fill streams hold ${B.stats.pours} pours`);

// Placement: on boards with vias, pins should sit close to a via of their
// own net. A wrong rotation/mirror convention pushes this far up.
// ASC, Test-Link: the "vias" are test-fixture nails, each placed on a pin of its net.
if (B.stats.testPoints && / ASC$|^Test-Link/.test(B.source)) {
  const V = bufs[B.bufs.vias], pinsByNet = new Map(), ds = [];
  for (const p of B.parts) for (const q of p.p) { if (!pinsByNet.has(q[1])) pinsByNet.set(q[1], []); pinsByNet.get(q[1]).push(q[2], q[3]); }
  for (let i = 0; i < V.length; i += 5) {
    const ps = pinsByNet.get(V[i + 4]); if (!V[i + 4] || !ps) continue;
    let d = Infinity; for (let j = 0; j < ps.length; j += 2) d = Math.min(d, Math.hypot(ps[j] - V[i], ps[j + 1] - V[i + 1]));
    ds.push(d / 100);
  }
  ds.sort((a, b) => a - b);
  check(ds.length > 0 && ds[ds.length >> 1] < 5, `test points sit on pins of their nets (median ${ds[ds.length >> 1]?.toFixed(1)} mil, ${ds.length} nails)`);
} else if (B.stats.vias) {
  const V = bufs[B.bufs.vias], byNet = new Map();
  for (let i = 0; i < V.length; i += 5) { const n = V[i + 4]; if (!byNet.has(n)) byNet.set(n, []); byNet.get(n).push(V[i], V[i + 1]); }
  for (const sideNo of [0, 1]) {
    const ds = [];
    for (const p of B.parts) if (p.s === sideNo) for (const q of p.p) {
      const vs = byNet.get(q[1]);
      if (!q[1] || !vs || B.nets[q[1]] === 'GND') continue;
      let d = Infinity; for (let i = 0; i < vs.length; i += 2) d = Math.min(d, Math.hypot(vs[i] - q[2], vs[i + 1] - q[3]));
      ds.push(d / 100);
    }
    if (ds.length < 50) continue;
    ds.sort((a, b) => a - b);
    const med = ds[ds.length >> 1];
    check(med < 100, `${sideNo ? 'bottom' : 'top'} pins sit near their nets' vias (median ${med.toFixed(1)} mil)`);
  }
}

let expects = expectArgs;
if (!expects.length) expects = (await readdir(here)).filter(f => /^expect-.*\.json$/.test(f)).map(f => path.join(here, f));
const parts = new Map(B.parts.map(p => [p.r, p]));
for (const f of expects) {
  const E = JSON.parse(await readFile(f, 'utf8'));
  // A check file applies when its marker part is there and, if given, the part count matches.
  const matches = !E.detect || (parts.has(E.detect.part) && (!E.detect.parts || B.stats.parts === E.detect.parts));
  if (!matches && !expectArgs.length) continue;
  console.log(`\nchecking ${E.board}`);
  for (const [k, v] of Object.entries(E.stats || {})) check(B.stats[k] === v, `${k} = ${B.stats[k]} (expected ${v})`);
  for (const [k, [v, tol]] of Object.entries(E.approx || {})) check(Math.abs(B.stats[k] - v) <= v * tol, `${k} = ${B.stats[k]} (expected about ${v})`);
  if (E.layers) check(JSON.stringify(B.layers) === JSON.stringify(E.layers), 'copper layer names');
  for (const [ref, pin, net] of E.pins || []) {
    const p = parts.get(ref);
    const got = p ? p.p.filter(q => q[0] === pin).map(q => B.nets[q[1]]) : [];
    check(got.length === 1 && got[0] === net, `${ref} pin ${pin} = ${got.join('|') || '(missing)'} (expected ${net})`);
  }
}

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
