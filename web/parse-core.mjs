// SPDX-License-Identifier: GPL-3.0-or-later
//
// Runs the wasm parser on a .brd held in memory. Shared by the web worker
// and the Node test (test/sanity.mjs), so both exercise the same path.
//
// Returns { json: string, bufs: Int32Array[] }. The Int32Arrays are fresh
// copies (not views into wasm memory), so they can be transferred.

export async function parseBrd(createModule, bytes, onProgress = () => {}, moduleOpts = {}) {
  const M = await createModule({
    ...moduleOpts,
    onProgress: (phase, done, max) => onProgress(phase, done, max),
  });

  const n = bytes.byteLength;
  const ptr = M._brd_alloc(n);
  if (!ptr) throw new Error('Not enough memory to load this file.');
  M.HEAPU8.set(bytes, ptr);

  // brd_run frees the input buffer itself.
  const ok = M._brd_run(ptr, n);
  if (!ok) {
    const msg = M.UTF8ToString(M._brd_error());
    M._brd_free();
    throw new Error(msg || 'The file could not be read.');
  }

  // Memory may have grown during parsing; always read the current views.
  const jp = M._brd_json(), jl = M._brd_json_len();
  const json = new TextDecoder().decode(M.HEAPU8.subarray(jp, jp + jl));

  const bufs = [];
  const count = M._brd_buf_count();
  for (let i = 0; i < count; i++) {
    const p = M._brd_buf_ptr(i), len = M._brd_buf_len(i);
    bufs.push(len ? M.HEAP32.slice(p >> 2, (p >> 2) + len) : new Int32Array(0));
  }

  const heapBytes = M.HEAPU8.byteLength;
  M._brd_free();
  return { json, bufs, heapBytes };
}
