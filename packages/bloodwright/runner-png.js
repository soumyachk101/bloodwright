import { crc32, deflateSync, inflateSync } from 'node:zlib';

export const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const sizeOf = (size, start, step) => Math.max(0, Math.ceil((size - start) / step));

function paeth(left, up, diagonal) {
  const prediction = left + up - diagonal;
  const a = Math.abs(prediction - left), b = Math.abs(prediction - up), c = Math.abs(prediction - diagonal);
  return a <= b && a <= c ? left : b <= c ? up : diagonal;
}

function decode(buffer) {
  if (!buffer.subarray(0, 8).equals(pngSignature)) throw new Error('Could not decode image as PNG.');
  const chunks = [];
  let header, palette, transparency;
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset), type = buffer.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > buffer.length || buffer.readUInt32BE(end) !== crc32(buffer.subarray(offset + 4, end))) {
      throw new Error('Invalid PNG chunk: ' + type);
    }
    const data = buffer.subarray(offset + 8, end);
    if (type === 'IHDR') header = data;
    if (type === 'PLTE') palette = data;
    if (type === 'tRNS') transparency = data;
    if (type === 'IDAT') chunks.push(data);
    if (type === 'IEND') break;
    offset = end + 4;
  }
  if (header?.length !== 13) throw new Error('Invalid PNG header');
  const width = header.readUInt32BE(), height = header.readUInt32BE(4);
  const [depth, type, compression, filter, interlace] = header.subarray(8);
  const count = channels[type];
  if (!width || !height || !count || ![1, 2, 4, 8, 16].includes(depth) || (depth < 8 && type !== 0 && type !== 3)
    || (type === 3 && (depth === 16 || !palette)) || compression || filter || interlace > 1) throw new Error('Unsupported PNG format');
  const bits = depth * count, stride = Math.ceil(bits / 8), grid = interlace ? passes : [[0, 0, 1, 1]];
  let total = 0;
  for (const [x, y, dx, dy] of grid) {
    const across = sizeOf(width, x, dx);
    if (across) total += (Math.ceil(across * bits / 8) + 1) * sizeOf(height, y, dy);
  }
  const source = inflateSync(Buffer.concat(chunks), { maxOutputLength: total });
  if (source.length !== total) throw new Error('Invalid PNG data length');
  const rgba = Buffer.alloc(width * height * 4);
  const max = (1 << depth) - 1;
  const byte = sample => Math.round(sample * 255 / max);
  const transparent = type <= 2 && type !== 3 && transparency
    ? Array.from({ length: count }, (_, i) => transparency.readUInt16BE(i * 2)) : [];
  let offset = 0;
  for (const [x, y, dx, dy] of grid) {
    const across = sizeOf(width, x, dx), rows = sizeOf(height, y, dy);
    if (!across || !rows) continue;
    const rowSize = Math.ceil(across * bits / 8);
    let prior = Buffer.alloc(rowSize);
    for (let row = 0; row < rows; row++) {
      const mode = source[offset++];
      if (mode > 4) throw new Error('Invalid PNG row filter');
      const data = source.subarray(offset, offset += rowSize);
      for (let i = 0; mode && i < rowSize; i++) {
        const a = i < stride ? 0 : data[i - stride], b = prior[i], c = i < stride ? 0 : prior[i - stride];
        data[i] += mode === 1 ? a : mode === 2 ? b : mode === 3 ? (a + b) >> 1 : paeth(a, b, c);
      }
      const sample = i => depth === 8 ? data[i] : depth === 16 ? data.readUInt16BE(i * 2)
        : (data[i * depth >> 3] >> (8 - depth - i * depth % 8)) & max;
      for (let column = 0; column < across; column++) {
        const pos = ((y + row * dy) * width + x + column * dx) * 4;
        const i = column * count, a = sample(i);
        if (type === 3) {
          if (a * 3 + 2 >= palette.length) throw new Error('Invalid PNG palette index');
          palette.copy(rgba, pos, a * 3, a * 3 + 3);
          rgba[pos + 3] = transparency?.[a] ?? 255;
        } else if (type === 0 || type === 4) {
          rgba[pos] = rgba[pos + 1] = rgba[pos + 2] = byte(a);
          rgba[pos + 3] = type === 4 ? byte(sample(i + 1)) : transparent[0] === a ? 0 : 255;
        } else {
          const b = sample(i + 1), c = sample(i + 2);
          rgba[pos] = byte(a); rgba[pos + 1] = byte(b); rgba[pos + 2] = byte(c);
          rgba[pos + 3] = type === 6 ? byte(sample(i + 3)) : transparent[0] === a && transparent[1] === b && transparent[2] === c ? 0 : 255;
        }
      }
      prior = data;
    }
  }
  return { width, height, rgba };
}

function encode(width, height, rgba) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(type, 4);
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  const rowBytes = width * 4, scanlines = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(scanlines, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  return Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))]);
}

// Pixel comparison adapted from pixelmatch (ISC); see NOTICE.
const luminance = (r, g, b) => 0.29889531 * r + 0.58662247 * g + 0.11448223 * b;
function colorDelta(a, b, i, j, brightnessOnly) {
  const alpha = a[i + 3] / 255, beta = b[j + 3] / 255;
  const r = (a[i] - 255) * alpha - (b[j] - 255) * beta;
  const g = (a[i + 1] - 255) * alpha - (b[j + 1] - 255) * beta;
  const blue = (a[i + 2] - 255) * alpha - (b[j + 2] - 255) * beta;
  const y = luminance(r, g, blue);
  if (brightnessOnly) return y;
  const u = 0.59597799 * r - 0.2741761 * g - 0.32180189 * blue;
  const v = 0.21147017 * r - 0.52261711 * g + 0.31114694 * blue;
  return 0.5053 * y * y + 0.299 * u * u + 0.1957 * v * v;
}

function antialiased(image, other, x, y, width, height) {
  const index = (y * width + x) * 4;
  const edge = (x, y) => Number(x === 0 || y === 0 || x === width - 1 || y === height - 1);
  const visit = (x, y, fn) => {
    for (let a = Math.max(0, x - 1); a <= Math.min(width - 1, x + 1); a++) {
      for (let b = Math.max(0, y - 1); b <= Math.min(height - 1, y + 1); b++) {
        if (a !== x || b !== y) fn((b * width + a) * 4, a, b);
      }
    }
  };
  let equal = edge(x, y), min = 0, max = 0, darkest, lightest;
  visit(x, y, (neighbor, a, b) => {
    const delta = colorDelta(image, image, index, neighbor, true);
    if (!delta) equal++;
    if (delta < min) { min = delta; darkest = [a, b]; }
    if (delta > max) { max = delta; lightest = [a, b]; }
  });
  if (equal > 2 || !darkest || !lightest) return false;
  const siblings = (buffer, x, y) => {
    const color = buffer.readUInt32BE((y * width + x) * 4);
    let count = edge(x, y);
    visit(x, y, neighbor => { if (buffer.readUInt32BE(neighbor) === color) count++; });
    return count > 2;
  };
  return [darkest, lightest].some(([x, y]) => siblings(image, x, y) && siblings(other, x, y));
}

export function comparePng(actual, expected, { threshold = 0.2, maxDiffPixels, maxDiffPixelRatio } = {}) {
  if (!expected.subarray(0, 8).equals(pngSignature)) throw new Error('Could not decode expected image as PNG.');
  if (actual.equals(expected)) return;
  const a = decode(actual), b = decode(expected);
  if (a.width === b.width && a.height === b.height && a.rgba.equals(b.rgba)) return;
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height);
  const pad = image => {
    if (image.width === width && image.height === height) return image.rgba;
    const data = Buffer.alloc(width * height * 4);
    for (let y = 0; y < image.height; y++) image.rgba.copy(data, y * width * 4, y * image.width * 4, (y + 1) * image.width * 4);
    return data;
  };
  const received = pad(a), baseline = pad(b), diff = Buffer.alloc(width * height * 4);
  const maxDelta = 35215 * threshold * threshold;
  let count = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    if (baseline.readUInt32BE(i) !== received.readUInt32BE(i) && colorDelta(baseline, received, i, i) > maxDelta) {
      const aa = antialiased(baseline, received, x, y, width, height) || antialiased(received, baseline, x, y, width, height);
      diff[i] = 255;
      diff[i + 1] = aa ? 255 : 0;
      if (!aa) count++;
    } else {
      const gray = 255 + (luminance(baseline[i], baseline[i + 1], baseline[i + 2]) - 255) * baseline[i + 3] / 2550;
      diff[i] = diff[i + 1] = diff[i + 2] = gray;
    }
    diff[i + 3] = 255;
  }
  const area = width * height;
  const allowed = Math.min(maxDiffPixels ?? Infinity, maxDiffPixelRatio === undefined ? Infinity : maxDiffPixelRatio * area);
  const sizeError = a.width !== b.width || a.height !== b.height
    ? `Expected an image ${b.width}px by ${b.height}px, received ${a.width}px by ${a.height}px. ` : '';
  const pixelError = count > (allowed === Infinity ? 0 : allowed)
    ? `${count} pixels (ratio ${(Math.ceil(count / area * 100) / 100).toFixed(2)} of all image pixels) are different.` : '';
  if (sizeError || pixelError) return { message: sizeError + pixelError, diff: () => encode(width, height, diff) };
}
