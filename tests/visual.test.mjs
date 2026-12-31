import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { compareImages, decodePng, isBlankImage } from '../tools/visual.mjs';
function makePng(width, height, rgbaFn) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = rgbaFn(x, y);
      raw[row + 1 + x * 4] = r;
      raw[row + 1 + x * 4 + 1] = g;
      raw[row + 1 + x * 4 + 2] = b;
      raw[row + 1 + x * 4 + 3] = a;
    }
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('pure-JS PNG decoder detects blank screens and pixel differences accurately', () => {
  const blank = decodePng(makePng(16, 16, () => [255, 255, 255, 255]));
  assert.equal(isBlankImage(blank), true);

  const patterned = decodePng(
    makePng(16, 16, (x, y) => ((x + y) % 2 ? [18, 18, 18, 255] : [255, 255, 255, 255])),
  );
  assert.equal(isBlankImage(patterned), false);

  const identical = compareImages(patterned, patterned);
  assert.equal(identical.diffRatio, 0);

  const modified = decodePng(
    makePng(16, 16, (x, y) => (x < 8 ? [0, 120, 255, 255] : [255, 255, 255, 255])),
  );
  const diff = compareImages(blank, modified);
  assert.equal(diff.diffRatio, 0.5);
});
