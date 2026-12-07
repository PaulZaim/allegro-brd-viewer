// SPDX-License-Identifier: GPL-3.0-or-later
//
// DES (FIPS 46-3) block decryption, ECB, for the XZZPCB reader. Blocks and
// keys are big-endian 64-bit values given as 8 bytes. Written for clarity:
// bit permutations go through small tables, 16 rounds per block.

const IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,
  57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
const FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,
  36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
const E = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,
  24,25,26,27,28,29,28,29,30,31,32,1];
const P = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
const PC1 = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,
  63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
const PC2 = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,
  41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
const SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const S = [
  [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
  [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
  [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
  [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
  [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
  [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
  [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
  [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
];

// Bit i (1-based, MSB first) of a 64-bit value held as [hi, lo] 32-bit words.
const bit64 = (hi, lo, i) => (i <= 32 ? hi >>> (32 - i) : lo >>> (64 - i)) & 1;

// SP[box][6-bit input] = S-box output already pushed through P, as a 32-bit word.
const SP = S.map((box, b) => {
  const out = new Uint32Array(64);
  for (let v = 0; v < 64; v++) {
    const row = ((v & 32) >> 4) | (v & 1), col = (v >> 1) & 15;
    const s = box[row * 16 + col] << (28 - 4 * b); // 4 bits at their place in the 32-bit S output
    let p = 0;
    for (let i = 0; i < 32; i++) p |= ((s >>> (32 - P[i])) & 1) << (31 - i);
    out[v] = p >>> 0;
  }
  return out;
});

// Key bytes (8) -> 16 subkeys, each as 8 six-bit values.
function subkeys(key) {
  const hi = ((key[0] << 24) | (key[1] << 16) | (key[2] << 8) | key[3]) >>> 0;
  const lo = ((key[4] << 24) | (key[5] << 16) | (key[6] << 8) | key[7]) >>> 0;
  let c = 0, d = 0;
  for (let i = 0; i < 28; i++) c = (c << 1) | bit64(hi, lo, PC1[i]);
  for (let i = 28; i < 56; i++) d = (d << 1) | bit64(hi, lo, PC1[i]);
  const ks = [];
  for (let r = 0; r < 16; r++) {
    for (let s = 0; s < SHIFTS[r]; s++) {
      c = ((c << 1) | (c >>> 27)) & 0xfffffff;
      d = ((d << 1) | (d >>> 27)) & 0xfffffff;
    }
    const cd = (i) => (i <= 28 ? (c >>> (28 - i)) : (d >>> (56 - i))) & 1;
    const k = new Uint8Array(8);
    for (let i = 0; i < 48; i++) k[i / 6 | 0] = (k[i / 6 | 0] << 1) | cd(PC2[i]);
    ks.push(k);
  }
  return ks;
}

function f(r, k) {
  let out = 0;
  for (let b = 0; b < 8; b++) {
    let v = 0;
    for (let i = 0; i < 6; i++) v = (v << 1) | ((r >>> (32 - E[b * 6 + i])) & 1);
    out |= SP[b][v ^ k[b]];
  }
  return out >>> 0;
}

function block(hi, lo, ks, decrypt) {
  let l = 0, r = 0;
  for (let i = 0; i < 32; i++) l = (l << 1) | bit64(hi, lo, IP[i]);
  for (let i = 32; i < 64; i++) r = (r << 1) | bit64(hi, lo, IP[i]);
  l >>>= 0; r >>>= 0;
  for (let n = 0; n < 16; n++) {
    const t = r;
    r = (l ^ f(r, ks[decrypt ? 15 - n : n])) >>> 0;
    l = t;
  }
  // Pre-output is R16 L16.
  let oh = 0, ol = 0;
  for (let i = 0; i < 64; i++) {
    const j = FP[i], b = j <= 32 ? (r >>> (32 - j)) & 1 : (l >>> (64 - j)) & 1;
    if (i < 32) oh = (oh << 1) | b; else ol = (ol << 1) | b;
  }
  return [oh >>> 0, ol >>> 0];
}

// Decrypt `data` (Uint8Array, any length; a short tail block is zero-padded)
// with an 8-byte key. Returns a new Uint8Array of the same length.
export function desDecryptECB(data, key, encrypt = false) {
  const ks = subkeys(key), out = new Uint8Array(data.length);
  for (let o = 0; o < data.length; o += 8) {
    const g = (i) => (o + i < data.length ? data[o + i] : 0);
    const hi = ((g(0) << 24) | (g(1) << 16) | (g(2) << 8) | g(3)) >>> 0;
    const lo = ((g(4) << 24) | (g(5) << 16) | (g(6) << 8) | g(7)) >>> 0;
    const [a, b] = block(hi, lo, ks, !encrypt);
    const res = [a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, b >>> 24, (b >>> 16) & 255, (b >>> 8) & 255, b & 255];
    for (let i = 0; i < 8 && o + i < data.length; i++) out[o + i] = res[i];
  }
  return out;
}

// "0x0123456789ABCDEF" / "0123 4567 89ab cdef" -> 8 bytes, or null.
export function parseKeyHex(text) {
  const hex = String(text || '').trim().replace(/^0x/i, '').replace(/[\s:-]/g, '');
  if (!/^[0-9a-f]{16}$/i.test(hex)) return null;
  return Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
}
