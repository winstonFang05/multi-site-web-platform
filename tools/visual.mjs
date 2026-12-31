import { inflateSync } from 'node:zlib';
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function decodePng(buffer) {
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG header');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(`Unsupported PNG format (depth=${bitDepth}, type=${colorType})`);
      }
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[rowIn + x];
      const left = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const up = y > 0 ? pixels[rowOut - stride + x] : 0;
      const upLeft = x >= bpp && y > 0 ? pixels[rowOut - stride + x - bpp] : 0;
      let recon = value;
      if (filter === 1) recon = (value + left) & 0xff;
      else if (filter === 2) recon = (value + up) & 0xff;
      else if (filter === 3) recon = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (value + paeth(left, up, upLeft)) & 0xff;
      pixels[rowOut + x] = recon;
    }
  }
  return { width, height, bpp, pixels };
}

export function compareImages(a, b, channelTolerance = 8) {
  if (a.width !== b.width || a.height !== b.height || a.bpp !== b.bpp) {
    return {
      diffRatio: 1,
      changedPixels: Math.max(a.width * a.height, b.width * b.height),
      totalPixels: Math.max(a.width * a.height, b.width * b.height),
      sizeMismatch: true,
    };
  }
  const totalPixels = a.width * a.height;
  let changedPixels = 0;
  for (let i = 0; i < a.pixels.length; i += a.bpp) {
    let diff = false;
    for (let c = 0; c < 3; c++) {
      if (Math.abs(a.pixels[i + c] - b.pixels[i + c]) > channelTolerance) {
        diff = true;
        break;
      }
    }
    if (diff) changedPixels++;
  }
  return {
    diffRatio: totalPixels ? changedPixels / totalPixels : 0,
    changedPixels,
    totalPixels,
    sizeMismatch: false,
  };
}

export function isBlankImage(img) {
  if (!img.pixels.length) return true;
  const r0 = img.pixels[0],
    g0 = img.pixels[1],
    b0 = img.pixels[2];
  let distinct = 0;
  const step = Math.max(1, Math.floor((img.width * img.height) / 4000)) * img.bpp;
  for (let i = 0; i < img.pixels.length; i += step) {
    if (
      Math.abs(img.pixels[i] - r0) +
        Math.abs(img.pixels[i + 1] - g0) +
        Math.abs(img.pixels[i + 2] - b0) >
      12
    ) {
      distinct++;
      if (distinct >= 16) return false;
    }
  }
  return true;
}
