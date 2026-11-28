// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// make.fun bounty png-squeeze-01-run-20261127. One program, Node 22, no
// dependencies, no network, deterministic: it reads /input/<id>/image.png and
// writes /output/<id>/image.png for each of the 8 instances.
//
// Method (all lossless, every pixel's RGBA decoded exactly, transparent
// pixels' colours included):
//   1. Decode the stored PNG to RGBA.
//   2. Analyse it: opaque? grey? at most 256 distinct colours? a single
//      fully-transparent key colour (tRNS) that no opaque pixel uses?
//   3. Try every exact form the image admits -- palette by count, palette by
//      luminance (colour type 3 + tRNS), grey / grey+alpha / RGB / RGBA, and
//      grey or RGB with a tRNS key instead of an alpha channel -- each under
//      every filter choice (fixed 0-4, per-row minimum-sum, per-row
//      fewest-distinct-pairs, per-row brute force weighed by real deflate
//      cost with dictionary context), screened by zlib level 6; the best
//      two are re-deflated at level 9 (default and filtered strategy,
//      memLevel 9) and in row-aligned blocks separated by Z_SYNC_FLUSH,
//      so each block gets its own Huffman table.
//   4. Emit only IHDR, PLTE (type 3 only), tRNS, IDAT, IEND, bit depth 8,
//      no interlace, one zlib stream, correct CRCs.
//
// The PNG chunk/filter/decoder pieces follow the kit's own MIT-licensed
// codec (program/scorer/checker/png.mjs, program/generator/subject/png.mjs
// and scale.mjs): the filter definitions, the signed-sum / pairs heuristics
// and the form/choice screen are the contest's published approach, extended
// here with fixed filters on palette forms, keeping the level-6 stream as a
// finalist, and row-aligned block splitting. Written from scratch in this
// session; see NOTICE for the upstream licences.
//
// MIT License -- see LICENSE.

import { deflateSync, inflateSync, constants, createDeflate } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG chunk plumbing (CRC-32, chunk writer, IHDR).
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, non-interlaced, colour types 0,2,3,4,6).
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
    }
  } else if (type === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  } else {
    throw new Error(`unknown filter type ${type}`);
  }
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let sawIend = false;
  while (at + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (at + 12 + len > bytes.length) throw new Error(`chunk ${type} overruns the file`);
    const crc = new DataView(bytes.buffer, bytes.byteOffset + at + 8 + len, 4).getUint32(0);
    if (crc32(bytes, at + 4, at + 8 + len) !== crc) throw new Error(`chunk ${type} has a bad CRC`);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      if (data[8] !== 8) throw new Error(`bit depth ${data[8]}, not 8`);
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`colour type ${colourType} not accepted`);
      if (data[12] !== 0) throw new Error('interlaced PNG, not accepted');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    } else {
      throw new Error(`chunk ${type} not accepted`);
    }
    at += 12 + len;
  }
  if (!sawIend || colourType < 0) throw new Error('missing IHDR or IEND');
  if (colourType === 3 && (plte === null || plte.length === 0 || plte.length % 3 !== 0)) {
    throw new Error('palette image without a PLTE chunk');
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated data is the wrong length');
  const samples = new Uint8Array(height * stride);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(filter, row, y === 0 ? null : prev, ch, cur);
    samples.set(cur, y * stride);
    prev.set(cur);
  }
  // Convert samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length >= 6) {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length >= 2) {
      const kg = (trns[0] << 8) | trns[1];
      for (let i = 0, d = 0; i < n; i++, d += 4) if (rgba[d] === kg) rgba[d + 3] = 0;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette + tRNS.
    const entries = plte.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) throw new Error('palette index past the palette');
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Filters and per-row filter-choice heuristics.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * Filtered data of `samples` (height rows of width*bpp) by `choice`: a fixed
 * filter 0-4 for every row, or 'minsum' / 'pairs' / 'brute' per
 * row (the lower type on a tie). Brute force weighs each trial by a real
 * deflate at level 4 over the 32 KiB written before it, as the kit does.
 */
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  const hist = new Uint32Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Image analysis and exact forms.
// ---------------------------------------------------------------------------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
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
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS_PALETTE = [0, 1, 2, 3, 4, 'minsum', 'brute'];
const FILTERS_CHANNELS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

/** The exact forms an image admits: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: FILTERS_PALETTE });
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
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/**
 * Deflate `data` at level 9 in blocks of `rowsPerBlock` rows (stride bytes
 * a row), forcing a block boundary with Z_SYNC_FLUSH between blocks so each
 * block gets its own Huffman table while matches may still span blocks.
 * Screenshots mix flat areas, text and photo-like patches whose byte
 * statistics differ sharply, so per-region tables beat one table for the
 * whole image. `rowsPerBlock` 0 means no split. Deterministic: the split
 * points depend only on the row count, never on timing.
 */
function deflateSplit(data, rowsPerBlock, stride, strategy) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9, strategy });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    if (!rowsPerBlock) {
      d.end(data);
      return;
    }
    const split = rowsPerBlock * stride;
    if (split >= data.length) {
      d.end(data);
      return;
    }
    let pos = 0;
    const step = () => {
      if (pos >= data.length) {
        d.end();
        return;
      }
      const end = Math.min(pos + split, data.length);
      d.write(data.subarray(pos, end));
      pos = end;
      if (pos < data.length) d.flush(constants.Z_SYNC_FLUSH, step);
      else step();
    };
    step();
  });
}

/**
 * Squeeze one image: screen every form/filter choice at zlib level 6, keep
 * the best two, then try each at level 9 (default and filtered strategy)
 * and in row-aligned sync-flushed blocks, and return the smallest PNG.
 */
async function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Keep only the best two candidates' filtered data and their screening
  // zlib stream: every other candidate's buffer goes back on the free list
  // for reuse, so the kept entries never alias a buffer a later choice
  // overwrites.
  const kept = [];
  const free = [];
  const keep = (entry) => {
    kept.push(entry);
    kept.sort((a, b) => a.bytes - b.bytes);
    while (kept.length > 2) free.push(kept.pop().data);
  };
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const idx = free.findIndex((b) => b.length === size);
      const buf = idx >= 0 ? free.splice(idx, 1)[0] : new Uint8Array(size);
      const data = filtered(form.samples, width, height, form.bpp, choice, buf);
      const zlib = deflateSync(data, SCREEN);
      keep({ form, choice, data, bytes: zlib.length + chunks, zlib });
    }
  }
  let best = null;
  const consider = (form, zlibBuf) => {
    const bytes = zlibBuf.length + chunkBytes(form);
    if (best === null || bytes < best.bytes) {
      best = { form, bytes, png: pngOfForm(width, height, form, zlibBuf) };
    }
  };
  for (let fi = 0; fi < kept.length; fi++) {
    const r = kept[fi];
    const stride = width * r.form.bpp + 1;
    consider(r.form, r.zlib);
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      consider(r.form, deflateSync(r.data, { level: 9, memLevel: 9, strategy }));
    }
    // Block-split trials: the full set on the best finalist, a smaller set
    // on the runner-up.
    const splits =
      fi === 0
        ? [
            [32, constants.Z_DEFAULT_STRATEGY],
            [64, constants.Z_DEFAULT_STRATEGY],
            [128, constants.Z_DEFAULT_STRATEGY],
            [256, constants.Z_DEFAULT_STRATEGY],
            [32, constants.Z_FILTERED],
            [128, constants.Z_FILTERED],
          ]
        : [
            [64, constants.Z_DEFAULT_STRATEGY],
            [128, constants.Z_DEFAULT_STRATEGY],
            [32, constants.Z_FILTERED],
          ];
    for (const [rows, strategy] of splits) {
      consider(r.form, await deflateSplit(r.data, rows, stride, strategy));
    }
  }
  return best.png;
}

// ---------------------------------------------------------------------------
// Main: /input/<id>/image.png -> /output/<id>/image.png for every instance.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

async function main() {
  for (const id of readdirSync(I).sort()) {
    const inPath = join(I, id, 'image.png');
    let buf;
    try {
      buf = readFileSync(inPath);
    } catch {
      continue;
    }
    try {
      const image = decodePng(new Uint8Array(buf));
      mkdirSync(join(O, id), { recursive: true });
      writeFileSync(join(O, id, 'image.png'), await squeeze(image.rgba, image.width, image.height));
    } catch (e) {
      // One bad instance must not cost the other seven their answers.
      console.error(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
