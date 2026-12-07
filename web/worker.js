// SPDX-License-Identifier: GPL-3.0-or-later
//
// Parses one .brd off the main thread. The page creates a fresh worker per
// file and terminates it afterwards, so the wasm heap (a few hundred MB for
// a large board) is released as soon as the result is handed over.
//
// in:  { file: File }
// out: { type: 'progress', phase, done, max }
//      { type: 'done', json, bufs: Int32Array[], ms, heapBytes }  (buffers transferred)
//      { type: 'error', message }
import createBrdParser from './brdparse.mjs';
import { parseBrd } from './parse-core.mjs';
import { looksLikeGenCAD, parseGenCAD } from './gencad.mjs';
import { looksLikeASC, parseASC } from './asc.mjs';

const looksLikeText = (b) => {
  // Allegro binaries start with a 4-byte version magic and are full of NULs;
  // the text boardview formats are plain ASCII.
  const n = Math.min(b.length, 4096);
  let printable = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) printable++;
  }
  return n > 0 && printable / n > 0.97;
};

self.onmessage = async (e) => {
  const { file } = e.data;
  try {
    self.postMessage({ type: 'progress', phase: -1, done: 0, max: 1 });
    const bytes = new Uint8Array(await file.arrayBuffer());

    if (looksLikeText(bytes)) {
      const text = new TextDecoder('utf-8').decode(bytes);
      if (looksLikeASC(text)) {
        const t0 = performance.now();
        const { json, bufs } = parseASC(text);
        self.postMessage({ type: 'done', json, bufs, ms: performance.now() - t0, heapBytes: 0 }, bufs.map((b) => b.buffer));
        return;
      }
      if (looksLikeGenCAD(text)) {
        const t0 = performance.now();
        const { json, bufs } = parseGenCAD(text, (done, max) => self.postMessage({ type: 'progress', phase: 0, done, max }));
        self.postMessage({ type: 'done', json, bufs, ms: performance.now() - t0, heapBytes: 0 }, bufs.map((b) => b.buffer));
        return;
      }
      throw new Error('This is a text file in a boardview format that is not supported yet (for example Test-Link/BRDOUT .brd). Supported: Cadence Allegro binary .brd, GenCAD .cad, Tebo-ICT .asc sets and board view PDFs.');
    }

    const t0 = performance.now();
    // Module workers have no importScripts, which Emscripten's environment
    // check looks for, so tell it where the .wasm lives explicitly.
    const locateFile = (p) => new URL(p, import.meta.url).href;
    const { json, bufs, heapBytes } = await parseBrd(createBrdParser, bytes, (phase, done, max) =>
      self.postMessage({ type: 'progress', phase, done, max }), { locateFile });
    const ms = performance.now() - t0;

    self.postMessage({ type: 'done', json, bufs, ms, heapBytes }, bufs.map((b) => b.buffer));
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
