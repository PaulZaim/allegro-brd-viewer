// SPDX-License-Identifier: GPL-3.0-or-later
// Writes the file list and a content hash into dist/sw.js so a new build
// gets a new cache and old caches are dropped.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const dist = process.argv[2] || 'dist';
const files = [];
async function walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p);
    else files.push(path.relative(dist, p).split(path.sep).join('/'));
  }
}
await walk(dist);
files.sort();

const list = files.filter((f) => f !== 'sw.js' && !f.endsWith('.txt') && !f.endsWith('.md'));
const h = createHash('sha256');
for (const f of list) { h.update(f); h.update(await readFile(path.join(dist, f))); }
const version = h.digest('hex').slice(0, 12);

const swPath = path.join(dist, 'sw.js');
let sw = await readFile(swPath, 'utf8');
sw = sw.replace("'__VERSION__'", JSON.stringify(version)).replace('__FILES__', JSON.stringify(['./', ...list], null, 2));
await writeFile(swPath, sw);
console.log(`sw.js: cache ${version}, ${list.length} files`);
