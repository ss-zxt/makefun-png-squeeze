// Squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Method: analyse the image (opacity, greyness, colour count), build every exact form it
// can take (palette in several entry orders, grey / grey+alpha, RGB, RGBA, tRNS-keyed
// forms), filter each form's rows several ways (fixed filters and per-row minimum-cost
// heuristics), screen every candidate by its zlib size, then re-deflate the finalists
// harder and keep the smallest file. Everything is a pure function of the input bytes,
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
  // Finals: re-deflate the two finalists' data harder; the smallest whole file wins.
  let best = null;
  const seen = new Set();
  for (const f of finalists) {
    const streams = [f.stream];
    for (const opts of FINAL_OPTS) streams.push(deflateSync(f.data, opts));
    for (const stream of streams) {
      const file = pngFile(width, height, f.form.colourType, f.form.plte, f.form.trns, stream);
      const key = `${f.form.colourType}:${file.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (best === null || file.length < best.length) best = file;
    }
  }
  return best;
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
