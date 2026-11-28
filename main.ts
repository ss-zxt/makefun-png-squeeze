// Squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Method: analyse the image (opacity, greyness, colour count), build every exact form it
// can take (palette in several entry orders, grey / grey+alpha, RGB, RGBA, tRNS-keyed
// forms), filter each form's rows several ways (fixed filters and per-row minimum-cost
// heuristics), screen every candidate by its zlib size, then re-deflate the finalists
// harder (the winner also goes through a custom optimal-parse deflater) and keep
// the smallest file. Everything is a pure function of the input bytes,
// so two runs write the same bytes.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG plumbing

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngFile(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Filter one row of `stride` bytes into `out` (which excludes the filter byte). */
function filterRow(type, cur, prev, bpp, out) {
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < cur.length; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev === null || i < bpp ? 0 : prev[i - bpp];
    let v;
    if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else v = cur[i] - paeth(a, b, c);
    out[i] = v & 0xff;
  }
}

/** Decode a PNG of the input's stated format (RGBA, bit depth 8) to raw RGBA bytes. */
function decodeInput(bytes) {
  let width = 0;
  let height = 0;
  let colourType = 6;
  const idat = [];
  let idatLen = 0;
  for (let p = 8; p < bytes.length; ) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p).getUint32(0);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === 'IHDR') {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + p + 8);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = bytes[p + 17];
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(p + 8, p + 8 + len));
      idatLen += len;
    } else if (type === 'IEND') break;
    p += len + 12;
  }
  const joined = new Uint8Array(idatLen);
  let at = 0;
  for (const part of idat) {
    joined.set(part, at);
    at += part.length;
  }
  const raw = inflateSync(joined);
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const type = raw[rowAt];
    const row = samples.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const v = raw[rowAt + 1 + i];
      const a = i >= ch ? row[i - ch] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev === null || i < ch ? 0 : prev[i - ch];
      let x;
      if (type === 0) x = v;
      else if (type === 1) x = v + a;
      else if (type === 2) x = v + b;
      else if (type === 3) x = v + ((a + b) >> 1);
      else x = v + paeth(a, b, c);
      row[i] = x & 0xff;
    }
    prev = row;
  }
  if (colourType === 6) return { width, height, rgba: samples };
  // The stated input is always type 6; widen anything else defensively.
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += ch, d += 4) {
    if (colourType === 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    } else if (colourType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = 255;
    } else if (colourType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    } else {
      rgba[d + 3] = 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, { rgba: [rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]], count: 1, first: d >>> 2 });
      } else prev.count++;
    }
  }
  void n;
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

/** The single alpha-0 value every non-opaque pixel holds, when no opaque pixel shares it. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let d = 0, s = 0; d < rgba.length; d += 4, s += ch) {
    out[s] = rgba[d];
    if (ch >= 2) out[s + 1] = ct === 4 ? rgba[d + 3] : rgba[d + 1];
    if (ch === 3) out[s + 2] = rgba[d + 2];
  }
  return out;
}

// ---------------------------------------------------------------- forms

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'count') return y.count - x.count || x.first - y.first;
    if (order === 'luminance') return lum(x) - lum(y) || x.first - y.first;
    return x.first - y.first;
  });
  const index = new Map();
  entries.forEach((c, i) => index.set((c.rgba[0] << 24) | (c.rgba[1] << 16) | (c.rgba[2] << 8) | c.rgba[3], i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const indices = new Uint8Array(rgba.length >>> 2);
  for (let i = 0, d = 0; d < rgba.length; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      forms.push({ ...paletteForm(rgba, colours, order), palette: true });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, palette: false });
  return forms;
}

// ---------------------------------------------------------------- filtering

/** Row cost under the signed minimum-sum heuristic (PNG spec section 12.8). */
function signedCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i] < 128 ? row[i] : 256 - row[i];
  return s;
}

/** Row cost under the unsigned-sum heuristic: rewards rows whose bytes sit near zero. */
function unsignedCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i];
  return s;
}

/** The filtered stream of `samples` under `choice`: a fixed filter number, 'minsum' or 'minabs'. */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const costOf = choice === 'minsum' ? signedCost : unsignedCost;
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = costOf(trials[t]);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- the squeeze

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen: every form x filter choice at zlib level 6; keep the two smallest streams.
  const finalists = [];
  for (const form of forms) {
    const choices = form.palette ? [0, 1, 2, 4, 'minsum', 'minabs'] : [0, 2, 3, 4, 'minsum', 'minabs'];
    const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      const bytes = stream.length + chunkBytes;
      finalists.push({ form, data, stream, bytes });
      finalists.sort((a, b) => a.bytes - b.bytes);
      if (finalists.length > 2) finalists.pop();
    }
  }
  // Finals: re-deflate the finalists' data harder; the smallest whole file wins.
  // The zlib winner then also goes through the custom optimal-parse deflater
  // (below), with a match-search budget scaled to the data size so the whole set
  // stays in its wall.
  let best = null;
  let bestData = null;
  let bestForm = null;
  for (const f of finalists) {
    const streams = [f.stream];
    for (const opts of FINAL_OPTS) streams.push(deflateSync(f.data, opts));
    for (const stream of streams) {
      const file = pngFile(width, height, f.form.colourType, f.form.plte, f.form.trns, stream);
      if (best === null || file.length < best.length) {
        best = file;
        bestData = f.data;
        bestForm = f.form;
      }
    }
  }
  const size = bestData.length;
  const chain = size <= 1_100_000 ? 768 : size <= 2_000_000 ? 512 : 256;
  const custom = pngFile(width, height, bestForm.colourType, bestForm.plte, bestForm.trns, deflateCustom(bestData, chain));
  if (custom.length < best.length) best = custom;
  return best;
}

// ---------------------------------------------------------------- custom deflate

// A zopfli-style deflater in plain JS: lazy LZ77 parsing with hash chains, block
// splitting chosen by an entropy-cost DP over token ranges, and each block emitted
// with the cheaper of an exactly-costed dynamic Huffman code (package-merge code
// lengths) or the fixed code. Returns a complete zlib stream.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint16Array(259);
const LEN_EVAL = new Uint16Array(259); // extra value for a length
for (let c = 0; c < 29; c++) {
  const hi = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let l = LEN_BASE[c]; l <= hi; l++) {
    LEN_CODE[l] = 257 + c;
    LEN_EVAL[l] = l - LEN_BASE[c];
  }
}
const DIST_CODE = new Uint8Array(32769);
const DIST_EVAL = new Uint16Array(32769);
for (let c = 0; c < 30; c++) {
  const hi = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
  for (let d = DIST_BASE[c]; d <= hi; d++) {
    DIST_CODE[d] = c;
    DIST_EVAL[d] = d - DIST_BASE[c];
  }
}

// ---------------------------------------------------------------- bit writer

class BitWriter {
  constructor(capacity) {
    this.bytes = new Uint8Array(capacity);
    this.len = 0;
    this.buf = 0;
    this.count = 0;
  }
  grow() {
    const next = new Uint8Array(this.bytes.length * 2);
    next.set(this.bytes);
    this.bytes = next;
  }
  write(value, bits) {
    if (this.count > 16) this.flush();
    this.buf |= value << this.count;
    this.count += bits;
    while (this.count >= 8) {
      if (this.len === this.bytes.length) this.grow();
      this.bytes[this.len++] = this.buf & 0xff;
      this.buf >>>= 8;
      this.count -= 8;
    }
  }
  flush() {
    while (this.count >= 8) {
      if (this.len === this.bytes.length) this.grow();
      this.bytes[this.len++] = this.buf & 0xff;
      this.buf >>>= 8;
      this.count -= 8;
    }
  }
  align() {
    if (this.count > 0) {
      if (this.len === this.bytes.length) this.grow();
      this.bytes[this.len++] = this.buf & 0xff;
      this.buf = 0;
      this.count = 0;
    }
  }
  rawBytes(data, start, end) {
    this.align();
    const need = this.len + (end - start);
    while (need > this.bytes.length) this.grow();
    this.bytes.set(data.subarray(start, end), this.len);
    this.len = need;
  }
  finish() {
    this.align();
    return this.bytes.subarray(0, this.len);
  }
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

/** Canonical Huffman codes from code lengths: returns [revCode per symbol]. */
function codesFromLengths(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = revBits(nextCode[l]++, l);
  }
  return codes;
}

// ------------------------------------------------------- package-merge lengths

/**
 * Optimal length-limited Huffman code lengths for `freq` (array of counts), with
 * lengths capped at maxBits. Symbols with zero frequency get length 0. Requires at
 * least two used symbols (the caller pads with dummy symbols when needed).
 */
function packageMergeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  used.sort((a, b) => freq[a] - freq[b]);
  // Lists of items; an item is a sorted array of symbol indices (a package), with a weight.
  // Boundary package-merge: work on counts directly.
  const counts = new Int32Array(n);
  let items = used.map((s) => ({ w: freq[s], syms: [s] }));
  for (let level = 0; level < maxBits - 1; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      packaged.push({ w: items[i].w + items[i + 1].w, syms: items[i].syms.concat(items[i + 1].syms) });
    }
    // Merge packaged with the leaves (used), sorted by weight.
    const leaves = used.map((s) => ({ w: freq[s], syms: [s] }));
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length || b < leaves.length) {
      if (b >= leaves.length || (a < packaged.length && packaged[a].w <= leaves[b].w)) merged.push(packaged[a++]);
      else merged.push(leaves[b++]);
    }
    items = merged;
  }
  const take = 2 * used.length - 2;
  for (let i = 0; i < take; i++) {
    for (const s of items[i].syms) counts[s]++;
  }
  for (const s of used) lengths[s] = counts[s];
  return lengths;
}

// ---------------------------------------------------------------- LZ77 parse

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 1024;
const GOOD_LEN = 258;

function parseTokens(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tokLit = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Uint16Array(n + 1);
  let tokens = 0;

  const hashAt = (p) => (((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]) * 0x9e3779b1) >>> (32 - HASH_BITS);
  const insert = (p) => {
    if (p + 2 < n) {
      const h = hashAt(p);
      prev[p] = head[h];
      head[h] = p;
    }
  };
  const matchLen = (a, b, max) => {
    // Length of the match between data[a..] and data[b..], at most max; a < b.
    let l = 0;
    while (l + 4 <= max) {
      if (dv.getUint32(a + l) !== dv.getUint32(b + l)) break;
      l += 4;
    }
    while (l < max && data[a + l] === data[b + l]) l++;
    return l;
  };
  const findMatch = (p) => {
    let bestLen = 2; // matches must beat 2 to matter (min 3)
    let bestDist = 0;
    if (p + 2 >= n) return [0, 0];
    const maxLen = Math.min(258, n - p);
    let cand = head[hashAt(p)];
    let chain = MAX_CHAIN;
    const earliest = Math.max(0, p - 32768);
    while (cand >= earliest && chain-- > 0) {
      if (data[cand + bestLen] === data[p + bestLen] && data[cand] === data[p]) {
        const l = matchLen(cand, p, maxLen);
        if (l > bestLen) {
          bestLen = l;
          bestDist = p - cand;
          if (l >= maxLen || l >= GOOD_LEN) break;
        }
      }
      cand = prev[cand];
    }
    return bestLen >= 3 ? [bestLen, bestDist] : [0, 0];
  };

  let p = 0;
  let pendingLen = 0;
  let pendingDist = 0;
  while (p < n) {
    let [len, dist] = findMatch(p);
    insert(p);
    if (len >= 3 && p + 1 < n) {
      // Lazy: if the next position matches longer, emit a literal instead.
      const [nextLen] = findMatch(p + 1);
      if (nextLen > len) {
        tokLit[tokens] = data[p];
        tokLen[tokens] = 0;
        tokens++;
        p++;
        continue;
      }
    }
    if (len >= 3) {
      tokLit[tokens] = -1;
      tokLen[tokens] = len;
      tokDist[tokens] = dist;
      tokens++;
      const end = p + len;
      for (let q = p + 1; q < end; q++) insert(q);
      p = end;
    } else {
      tokLit[tokens] = data[p];
      tokLen[tokens] = 0;
      tokens++;
      p++;
    }
  }
  void pendingLen;
  void pendingDist;
  return { tokLit, tokLen, tokDist, tokens };
}

// ---------------------------------------------------------------- block coding

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Exact bit cost and emission plan of one block over tokens [t0, t1). */
function planBlock(tokLit, tokLen, tokDist, t0, t1, dataLenBits) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let extraBits = 0;
  let inputBytes = 0;
  for (let t = t0; t < t1; t++) {
    const len = tokLen[t];
    if (len === 0) {
      litFreq[tokLit[t]]++;
      inputBytes += 1;
    } else {
      const lc = LEN_CODE[len];
      litFreq[lc]++;
      extraBits += LEN_EXTRA[lc - 257];
      const dc = DIST_CODE[tokDist[t]];
      distFreq[dc]++;
      extraBits += DIST_EXTRA[dc];
      inputBytes += len;
    }
  }
  litFreq[256]++;
  // Dynamic plan (pad alphabets so package-merge has >= 2 used symbols).
  const litFreqP = Uint32Array.from(litFreq);
  const distFreqP = Uint32Array.from(distFreq);
  if (litFreqP[257] === 0) litFreqP[257] = 1; // dummy, trimmed below by HLIT choice if unused... keep simple: only pad when a single symbol is used
  let litLengths = packageMergeLengths(litFreq, 15);
  let distLengths = packageMergeLengths(distFreq, 15);
  // Handle degenerate alphabets: a valid code needs at least two symbols.
  const fixLengths = (lengths, freq) => {
    let usedCount = 0;
    let only = -1;
    for (let i = 0; i < freq.length; i++) if (freq[i] > 0) { usedCount++; only = i; }
    if (usedCount === 0) {
      lengths.fill(0);
      lengths[0] = 1;
      lengths[1] = 1;
    } else if (usedCount === 1) {
      lengths.fill(0);
      lengths[only] = 1;
      lengths[only === 0 ? 1 : 0] = 1;
    }
  };
  fixLengths(litLengths, litFreq);
  fixLengths(distLengths, distFreq);
  void litFreqP;
  void distFreqP;
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const allLengths = new Uint8Array(hlit + hdist);
  allLengths.set(litLengths.subarray(0, hlit), 0);
  allLengths.set(distLengths.subarray(0, hdist), hlit);
  // RLE-encode allLengths for the header.
  const rle = []; // [symbol, extraValue]
  const clFreq = new Uint32Array(19);
  for (let i = 0; i < allLengths.length; ) {
    const v = allLengths[i];
    let run = 1;
    while (i + run < allLengths.length && allLengths[i + run] === v) run++;
    i += run;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rle.push([18, take - 11]);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        rle.push([17, r - 3]);
        clFreq[17]++;
        r = 0;
      }
      while (r-- > 0) {
        rle.push([0, 0]);
        clFreq[0]++;
      }
    } else {
      rle.push([v, 0]);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rle.push([16, take - 3]);
        clFreq[16]++;
        r -= take;
      }
      while (r-- > 0) {
        rle.push([v, 0]);
        clFreq[v]++;
      }
    }
  }
  const clLengths = packageMergeLengths(clFreq, 7);
  fixLengths(clLengths, clFreq);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 14 + hclen * 3;
  for (const [sym, ev] of rle) {
    headerBits += clLengths[sym];
    if (sym === 16) headerBits += 2;
    else if (sym === 17) headerBits += 3;
    else if (sym === 18) headerBits += 7;
    void ev;
  }
  let dynBits = 3 + headerBits + extraBits;
  for (let s = 0; s < 286; s++) dynBits += litFreq[s] * litLengths[s];
  for (let s = 0; s < 30; s++) dynBits += distFreq[s] * distLengths[s];
  // Fixed plan.
  let fixedBits = 3 + extraBits;
  const fixedLitLen = (s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8);
  for (let s = 0; s < 286; s++) fixedBits += litFreq[s] * fixedLitLen(s);
  fixedBits += distFreq.reduce((a, f) => a + f * 5, 0);
  // Stored plan: 3 header bits + alignment + LEN/NLEN + raw bytes (ranges over 65535 excluded).
  const storedBits = inputBytes <= 65535 ? 3 + 7 + 32 + inputBytes * 8 : Infinity;
  let kind = 'dynamic';
  let bits = dynBits;
  if (fixedBits < bits) {
    kind = 'fixed';
    bits = fixedBits;
  }
  if (storedBits < bits) {
    kind = 'stored';
    bits = storedBits;
  }
  return { kind, bits, litLengths, distLengths, clLengths, hlit, hdist, hclen, rle, inputBytes };
}

function emitBlock(w, plan, tokLit, tokLen, tokDist, t0, t1, data, dataStart, last) {
  if (plan.kind === 'stored') {
    w.write(last ? 1 : 0, 1);
    w.write(0, 2);
    const end = dataStart + plan.inputBytes;
    const lenBuf = new Uint8Array(4);
    new DataView(lenBuf.buffer).setUint16(0, plan.inputBytes, true);
    new DataView(lenBuf.buffer).setUint16(2, ~plan.inputBytes & 0xffff, true);
    w.rawBytes(lenBuf, 0, 4);
    w.rawBytes(data, dataStart, end);
    return end;
  }
  w.write(last ? 1 : 0, 1);
  w.write(plan.kind === 'dynamic' ? 2 : 1, 2);
  let litCodes;
  let distCodes;
  let litLengths;
  let distLengths;
  if (plan.kind === 'dynamic') {
    litLengths = plan.litLengths;
    distLengths = plan.distLengths;
    w.write(plan.hlit - 257, 5);
    w.write(plan.hdist - 1, 5);
    w.write(plan.hclen - 4, 4);
    const clCodes = codesFromLengths(plan.clLengths);
    for (let i = 0; i < plan.hclen; i++) w.write(plan.clLengths[CL_ORDER[i]], 3);
    for (const [sym, ev] of plan.rle) {
      w.write(clCodes[sym], plan.clLengths[sym]);
      if (sym === 16) w.write(ev, 2);
      else if (sym === 17) w.write(ev, 3);
      else if (sym === 18) w.write(ev, 7);
    }
    litCodes = codesFromLengths(litLengths);
    distCodes = codesFromLengths(distLengths);
  } else {
    // The fixed code is defined over all 288 literal/length and 32 distance symbols;
    // building canonical codes from fewer would shift the 9-bit literals' codes.
    litLengths = new Uint8Array(288);
    for (let s = 0; s < 288; s++) litLengths[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
    distLengths = new Uint8Array(32).fill(5);
    litCodes = codesFromLengths(litLengths);
    distCodes = codesFromLengths(distLengths);
  }
  for (let t = t0; t < t1; t++) {
    const len = tokLen[t];
    if (len === 0) {
      const lit = tokLit[t];
      w.write(litCodes[lit], litLengths[lit]);
    } else {
      const lc = LEN_CODE[len];
      w.write(litCodes[lc], litLengths[lc]);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) w.write(LEN_EVAL[len], le);
      const dc = DIST_CODE[tokDist[t]];
      w.write(distCodes[dc], distLengths[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) w.write(DIST_EVAL[tokDist[t]], de);
    }
  }
  w.write(litCodes[256], litLengths[256]);
  return dataStart + plan.inputBytes;
}

// ---------------------------------------------------------------- the stream

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------- optimal parse

/**
 * The longest match at every position (hash chains, every position inserted), with
 * each position also offered the tail of the previous position's match at the same
 * distance (a submatch), as zopfli's match cache does.
 */
function matchCache(data, chainLimit) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const lenAt = new Uint16Array(n);
  const distAt = new Uint16Array(n);
  const hashAt = (p) => (((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]) * 0x9e3779b1) >>> (32 - HASH_BITS);
  const matchLen = (a, b, max) => {
    let l = 0;
    while (l + 4 <= max) {
      if (dv.getUint32(a + l) !== dv.getUint32(b + l)) break;
      l += 4;
    }
    while (l < max && data[a + l] === data[b + l]) l++;
    return l;
  };
  for (let p = 0; p < n; p++) {
    let bestLen = 2;
    let bestDist = 0;
    if (p + 2 < n) {
      const maxLen = Math.min(258, n - p);
      let cand = head[hashAt(p)];
      let chain = chainLimit;
      const earliest = Math.max(0, p - 32768);
      while (cand >= earliest && chain-- > 0) {
        if (data[cand + bestLen] === data[p + bestLen] && data[cand] === data[p]) {
          const l = matchLen(cand, p, maxLen);
          if (l > bestLen) {
            bestLen = l;
            bestDist = p - cand;
            if (l >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
    }
    if (bestLen < 3) {
      bestLen = 0;
      bestDist = 0;
    }
    // The submatch: the tail of the previous position's match at the same distance.
    if (p > 0) {
      const prevLen = lenAt[p - 1] - 1;
      if (prevLen >= 3 && prevLen > bestLen) {
        bestLen = prevLen;
        bestDist = distAt[p - 1];
      }
    }
    lenAt[p] = bestLen;
    distAt[p] = bestDist;
    if (p + 2 < n) {
      const h = hashAt(p);
      prev[p] = head[h];
      head[h] = p;
    }
  }
  return { lenAt, distAt };
}

const LEN_BAND_STARTS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

/**
 * Optimal parse: dynamic programming over positions with symbol costs taken from a
 * first-pass plan's Huffman lengths, minimising the total bit cost of the token
 * stream. Returns the same token structure as parseTokens.
 */
function parseOptimal(data, litCost, distCost, chainLimit) {
  const n = data.length;
  const { lenAt, distAt } = matchCache(data, chainLimit);
  // Cost of writing a match of length l at distance d (code lengths + extra bits).
  const lenSymCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const lc = LEN_CODE[l];
    lenSymCost[l] = litCost[lc] + LEN_EXTRA[lc - 257];
  }
  const distSymCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const dc = DIST_CODE[d];
    distSymCost[d] = distCost[dc] + DIST_EXTRA[dc];
  }
  const costs = new Float64Array(n + 1).fill(Infinity);
  const pickLen = new Int32Array(n + 1); // match length chosen to ARRIVE at p (0 = literal)
  const pickDist = new Uint16Array(n + 1);
  costs[0] = 0;
  for (let p = 0; p < n; p++) {
    const cp = costs[p];
    if (cp === Infinity) continue;
    const litNext = cp + litCost[data[p]];
    if (litNext < costs[p + 1]) {
      costs[p + 1] = litNext;
      pickLen[p + 1] = 0;
    }
    const L = lenAt[p];
    if (L >= 3) {
      const base = cp + distSymCost[distAt[p]];
      const d = distAt[p];
      if (L <= 64) {
        for (let l = 3; l <= L; l++) {
          const c = base + lenSymCost[l];
          if (c < costs[p + l]) {
            costs[p + l] = c;
            pickLen[p + l] = l;
            pickDist[p + l] = d;
          }
        }
      } else {
        for (let l = 3; l <= 64; l++) {
          const c = base + lenSymCost[l];
          if (c < costs[p + l]) {
            costs[p + l] = c;
            pickLen[p + l] = l;
            pickDist[p + l] = d;
          }
        }
        for (const l of LEN_BAND_STARTS) {
          if (l <= 64 || l > L) continue;
          const c = base + lenSymCost[l];
          if (c < costs[p + l]) {
            costs[p + l] = c;
            pickLen[p + l] = l;
            pickDist[p + l] = d;
          }
        }
        const c = base + lenSymCost[L];
        if (c < costs[p + L]) {
          costs[p + L] = c;
          pickLen[p + L] = L;
          pickDist[p + L] = d;
        }
      }
    }
  }
  // Walk back from n, collecting tokens in reverse.
  const tokLit = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Uint16Array(n + 1);
  let tokens = 0;
  for (let p = n; p > 0; ) {
    const l = pickLen[p];
    if (l === 0) {
      tokLit[tokens] = data[p - 1];
      tokLen[tokens] = 0;
      tokens++;
      p -= 1;
    } else {
      tokLit[tokens] = -1;
      tokLen[tokens] = l;
      tokDist[tokens] = pickDist[p];
      tokens++;
      p -= l;
    }
  }
  // Reverse in place.
  for (let i = 0, j = tokens - 1; i < j; i++, j--) {
    [tokLit[i], tokLit[j]] = [tokLit[j], tokLit[i]];
    [tokLen[i], tokLen[j]] = [tokLen[j], tokLen[i]];
    [tokDist[i], tokDist[j]] = [tokDist[j], tokDist[i]];
  }
  return { tokLit, tokLen, tokDist, tokens };
}

function deflateCustom(data, chainLimit = 512) {
  // First pass (greedy) for the cost model, then an optimal parse under those costs;
  // the block machinery then codes whichever token stream its exact plans prefer.
  const greedy = parseTokens(data);
  const whole = planBlock(greedy.tokLit, greedy.tokLen, greedy.tokDist, 0, greedy.tokens, 0);
  const optimal = parseOptimal(data, whole.litLengths, whole.distLengths, chainLimit);
  const optPlan = planBlock(optimal.tokLit, optimal.tokLen, optimal.tokDist, 0, optimal.tokens, 0);
  const { tokLit, tokLen, tokDist, tokens } = optPlan.bits <= whole.bits ? optimal : greedy;
  // Boundaries every ~8192 tokens for the split DP; block spans at most 8 units.
  const UNIT = 8192;
  const bounds = [0];
  for (let t = UNIT; t < tokens; t += UNIT) bounds.push(t);
  bounds.push(tokens);
  const B = bounds.length - 1;
  // Entropy-estimated range cost with cumulative frequencies at boundaries.
  const cumLit = [];
  const cumDist = [];
  const cumExtra = new Float64Array(B + 1);
  {
    const lit = new Uint32Array(286);
    const dist = new Uint32Array(30);
    let extra = 0;
    let bi = 0;
    cumLit.push(Uint32Array.from(lit));
    cumDist.push(Uint32Array.from(dist));
    for (let t = 0; t < tokens; t++) {
      const len = tokLen[t];
      if (len === 0) lit[tokLit[t]]++;
      else {
        const lc = LEN_CODE[len];
        lit[lc]++;
        extra += LEN_EXTRA[lc - 257];
        const dc = DIST_CODE[tokDist[t]];
        dist[dc]++;
        extra += DIST_EXTRA[dc];
      }
      if (t + 1 === bounds[bi + 1]) {
        bi++;
        cumLit.push(Uint32Array.from(lit));
        cumDist.push(Uint32Array.from(dist));
        cumExtra[bi] = extra;
      }
    }
    while (cumLit.length < B + 1) {
      cumLit.push(Uint32Array.from(lit));
      cumDist.push(Uint32Array.from(dist));
    }
  }
  const rangeCost = (i, j) => {
    let bits = 110; // header estimate
    let total = 0;
    for (let s = 0; s < 286; s++) total += cumLit[j][s] - cumLit[i][s];
    if (total > 0) {
      const logT = Math.log2(total);
      for (let s = 0; s < 286; s++) {
        const f = cumLit[j][s] - cumLit[i][s];
        if (f > 0) bits += f * (logT - Math.log2(f)) + 5;
      }
    }
    let dtotal = 0;
    for (let s = 0; s < 30; s++) dtotal += cumDist[j][s] - cumDist[i][s];
    if (dtotal > 0) {
      const logT = Math.log2(dtotal);
      for (let s = 0; s < 30; s++) {
        const f = cumDist[j][s] - cumDist[i][s];
        if (f > 0) bits += f * (logT - Math.log2(f)) + 5;
      }
    }
    return bits + (cumExtra[j] - cumExtra[i]);
  };
  const dp = new Float64Array(B + 1).fill(Infinity);
  const from = new Int32Array(B + 1).fill(-1);
  dp[0] = 0;
  for (let j = 1; j <= B; j++) {
    for (let i = Math.max(0, j - 8); i < j; i++) {
      const c = dp[i] + rangeCost(i, j);
      if (c < dp[j]) {
        dp[j] = c;
        from[j] = i;
      }
    }
  }
  const spans = [];
  for (let j = B; j > 0; j = from[j]) spans.push([from[j], j]);
  spans.reverse();

  const w = new BitWriter(Math.max(1024, data.length / 4));
  w.rawBytes(Uint8Array.of(0x78, 0xda), 0, 2);
  let dataPos = 0;
  spans.forEach(([i, j], idx) => {
    const t0 = bounds[i];
    const t1 = bounds[j];
    const plan = planBlock(tokLit, tokLen, tokDist, t0, t1, 0);
    dataPos = emitBlock(w, plan, tokLit, tokLen, tokDist, t0, t1, data, dataPos, idx === spans.length - 1);
  });
  const body = w.finish();
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, adler32(data));
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  out.set(tail, body.length);
  return out;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodeInput(readFileSync(join(I, id, 'image.png')));
  const out = squeeze(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
