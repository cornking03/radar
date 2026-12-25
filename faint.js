// Hides faint echoes in NOAA's radar images by making their palette colours transparent.
// Only the PNG's small transparency table changes, so no pixels need decoding.

// Colours NOAA uses from about -30 up to 10 dBZ, measured on 2026-12-24 by matching images to the raw
// MRMS numbers for the same minute (each colour is one half-dBZ step). Between these it blends evenly.
const FAINT = [[137, 120, 136], [143, 132, 119], [144, 134, 115], [150, 145, 83], [184, 185, 141],
  [210, 212, 180], [170, 177, 180], [148, 155, 181], [67, 94, 159]];
const TOLERANCE = 3;          // the nearest stronger colour (10.5 dBZ) is 5.7 away

function distance(c, a, b) {
  let len = 0, dot = 0, sum = 0;
  for (let i = 0; i < 3; i++) { len += (b[i] - a[i]) ** 2; dot += (c[i] - a[i]) * (b[i] - a[i]); }
  const t = Math.min(1, Math.max(0, dot / len));
  for (let i = 0; i < 3; i++) sum += (c[i] - a[i] - t * (b[i] - a[i])) ** 2;
  return Math.sqrt(sum);
}

// True for 10 dBZ and below. A colour it doesn't recognise counts as real, so it stays visible.
export const isFaint = (rgb) => FAINT.slice(1).some((b, i) => distance(rgb, FAINT[i], b) <= TOLERANCE);

function crc(bytes) {
  let c = -1;
  for (const x of bytes) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

// Takes and returns PNG bytes. Anything that isn't a palette PNG comes back unchanged.
export function hideFaint(png) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let palette = null, alpha = null, afterPalette = 0, cut = null;
  for (let at = 8; at + 12 <= png.length;) {
    const size = view.getUint32(at), end = at + 12 + size;
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === 'IDAT' || type === 'IEND') break;
    if (type === 'PLTE') { palette = png.subarray(at + 8, at + 8 + size); afterPalette = end; }
    if (type === 'tRNS') { alpha = png.subarray(at + 8, at + 8 + size); cut = [at, end]; }
    at = end;
  }
  if (!palette) return png;

  const count = palette.length / 3, chunk = new Uint8Array(12 + count);
  chunk.set([116, 82, 78, 83], 4); // "tRNS"
  for (let i = 0; i < count; i++) {
    chunk[8 + i] = isFaint(palette.subarray(i * 3, i * 3 + 3)) ? 0 : alpha?.[i] ?? 255;
  }
  const head = new DataView(chunk.buffer);
  head.setUint32(0, count);
  head.setUint32(8 + count, crc(chunk.subarray(4, 8 + count)));
  const [from, to] = cut ?? [afterPalette, afterPalette];
  const out = new Uint8Array(from + chunk.length + png.length - to);
  out.set(png.subarray(0, from));
  out.set(chunk, from);
  out.set(png.subarray(to), from + chunk.length);
  return out;
}
