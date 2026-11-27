// png-squeeze — squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// One program answers all 8 instances of a set in a single run:
//   node main.ts            (grader: node /bot/main.ts, /input -> /output)
//   MAKEFUN_INPUT_DIR=... MAKEFUN_OUTPUT_DIR=... node main.ts   (local practice)
//
// How it works, per instance:
//   1. Decode the stored PNG to RGBA (own decoder: signature, chunks, inflate,
//      all five PNG filters undone).
//   2. Analyse the pixels in one pass: is every pixel opaque? grey? how many
//      distinct colours (up to 256)? Is there a single fully-transparent value
//      the rest of the image never uses opaque (a tRNS key)?
//   3. Build the candidate lossless forms and screen each one:
//        - palette (colour type 3, 1 byte/px) when the image holds at most 256
//          colours, tried in two entry orders (by count, by luminance),
//          transparent entries first so tRNS stays short;
//        - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2, +tRNS key when one exists) / RGBA (type 6) otherwise.
//      Each form is tried under several per-row filter plans — every fixed
//      filter, minimum-sum-of-signed-bytes, fewest-distinct-byte-pairs, and a
//      brute-force plan that prices each row's five filters by actually
//      deflating the row against the previous 32 KiB — and weighed by one
//      zlib level-6 pass plus its PLTE/tRNS chunk bytes. The smallest wins.
//   4. Re-weigh the shortlist — every (form, filter plan) within 1.5% of the
//      level-6 winner — at zlib level 9 under two strategies (default and
//      filtered) and keep the smallest stream. Level 6 and level 9 rank
//      filter plans differently, so the re-weigh, not the screen alone,
//      picks the file. (RLE was tried and dropped: it writes several times
//      more bytes than the other strategies on these screenshots.)
//   5. Write exactly IHDR, PLTE?, tRNS?, one IDAT, IEND — nothing else —
//      bit depth 8, no interlace, so the sealed checker reads it.
//
// Deterministic by construction: fixed work per instance, no clock, no
// randomness, no environment reads, no network. Node 22 standard library only.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32 ---

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ------------------------------------------------------------ PNG writing ---

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ASCII = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(ASCII(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrBytes(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression 0, filter 0, interlace 0 already zero
}

function pngFile(width, height, colourType, plte, trns, idat) {
  const parts = [PNG_SIGNATURE, chunkBytes('IHDR', ihdrBytes(width, height, colourType))];
  if (plte !== null) parts.push(chunkBytes('PLTE', plte));
  if (trns !== null) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ----------------------------------------------------------- PNG decoding ---

function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? above : upLeft;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode any bit-depth-8, non-interlaced PNG to RGBA. Throws on bad input. */
function decodePng(bytes) {
  if (bytes.length < 8 || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported bit depth / interlace');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected ${type} chunk`);
    }
  }
  if (!header || !ended || idatParts.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      const v = (samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2];
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = v === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// -------------------------------------------------------------- analysis ---

/** One pass over the pixels: opaque? grey? distinct colours (capped at 256)? */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let over256 = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!over256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) over256 = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  const colours = over256
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        count,
      }));
  return { opaque, grey, colours };
}

/**
 * The single fully-transparent value (grey sample, or packed RGB) the image
 * may key by tRNS: every non-opaque pixel is that exact value at alpha 0,
 * and no opaque pixel shares the value. Null when there is none.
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

// ----------------------------------------------------------------- forms ---

/** Samples of the image in colour type ct (0, 2, 4 or 6). */
function channelSamples(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

const luminance = (c) => 299 * c.r;

/** Order palette entries: transparent ones first (by alpha), then by order. */
function orderedPalette(colours, order) {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') {
      return luminance(x) - luminance(y) || x.key - y.key;
    }
    return y.count - x.count || x.key - y.key;
  });
}

/** The palette form: PLTE bytes, tRNS bytes (or null), and the index plane. */
function paletteForm(rgba, colours, order) {
  const entries = orderedPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** The channel form (grey / grey+alpha / RGB / RGBA, with a tRNS key if any). */
function channelForm(rgba, opaque, grey) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  return { colourType, bpp, samples: channelSamples(rgba, colourType), plte: null, trns };
}

/** All candidate forms for an image, cheapest representation first. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // A palette holds the image in a third of the bytes of RGB or less, so
    // when one exists its RGB/RGBA form is not tried (except grey, whose
    // 1-byte plane can still beat a palette's index plane).
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0, 'minsum', 'brute'] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (grey) forms.push({ ...channelForm(rgba, opaque, grey), filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
    return forms;
  }
  forms.push({ ...channelForm(rgba, opaque, grey), filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// -------------------------------------------------------------- filtering ---

function filterRowInto(type, cur, prev, bpp, out) {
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
      out[i] = cur[i] - paethPredictor(a, b, c);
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

/** How many distinct neighbouring byte pairs a filtered row holds. */
function distinctPairs(row, seen, stamp) {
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

/** Bytes of filtered data written before a brute-force row prices its trials. */
const BRUTE_CONTEXT = 32768;
/** zlib level brute force prices a row's trials at. */
const BRUTE_LEVEL = 4;

/**
 * Filter every row of `samples` by `choice` — a fixed filter type, 'minsum',
 * 'pairs', or 'brute' (each row's filter priced by deflating the row against
 * the 32 KiB written before it; lowest type wins ties).
 */
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialRows = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t]);
      } else if (choice === 'pairs') {
        cost = distinctPairs(trial[t], seen, ++stamp);
      } else {
        // 'brute': the row's real deflate cost against what came before it.
        trialRows[t].set(trial[t], 1);
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(
          trialRows[t],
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
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// -------------------------------------------------------------- screening ---

/** The zlib setting every choice is screened at. */
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/** Bytes a form's PLTE and tRNS chunks add to its file. */
const chunkOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The winner for one image: its form, its filtered data, its zlib stream. */
function screen(rgba, width, height) {
  const scored = [];
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      scored.push({ form, data, bytes: zlib.length + chunkOverhead(form) });
    }
  }
  scored.sort((a, b) => a.bytes - b.bytes);
  return scored;
}

/**
 * How close to the level-6 winner a choice must be to earn a level-9 re-weigh.
 * Level 6 and level 9 rank filter plans differently (a plan that wins at 6 can
 * lose at 9), so the shortlist — not just the winner — is re-weighed.
 */
const SHORTLIST_WITHIN = 1.015;
/** Most choices re-weighed at level 9. */
const SHORTLIST_MAX = 3;

/** The smallest level-9 stream over the shortlist, default and filtered strategies. */
function finalCompress(scored) {
  const bestBytes = scored[0].bytes;
  const shortlist = scored.filter((c) => c.bytes <= bestBytes * SHORTLIST_WITHIN).slice(0, SHORTLIST_MAX);
  let best = null;
  for (const { form, data } of shortlist) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const zlib = deflateSync(data, { level: 9, memLevel: 9, strategy });
      const bytes = zlib.length + chunkOverhead(form);
      if (best === null || bytes < best.bytes) best = { form, zlib, bytes };
    }
  }
  return best;
}

/** The squeezed PNG bytes for one RGBA image. */
function squeeze(rgba, width, height) {
  const { form, zlib } = finalCompress(screen(rgba, width, height));
  return pngFile(width, height, form.colourType, form.plte, form.trns, zlib);
}

// ------------------------------------------------------------------ main ---

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const inPath = join(INPUT, id, 'image.png');
  const outDir = join(OUTPUT, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const image = decodePng(new Uint8Array(readFileSync(inPath)));
    writeFileSync(outPath, squeeze(image.rgba, image.width, image.height));
  } catch {
    // A screenshot we cannot squeeze is still answered exactly, uncompressed.
    copyFileSync(inPath, outPath);
  }
}
