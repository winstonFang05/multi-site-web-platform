import { maxMembers, maxPackBytes, maxMemberBytes } from './runtime/pack-limits.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../cache.mjs';

// Optional transport only. Keep release identity and per-file URLs unchanged.
export async function writePacks(output, manifest) {
  // Small sites benefit most from avoiding one authenticated trip per file.
  if (manifest.assets.length < 3) return;
  const packs = [];
  let indices = [],
    texts = [],
    bytes = 2;
  async function flush() {
    if (indices.length >= 3) {
      const body = JSON.stringify(texts);
      const hash = digest(body);
      await writeFile(join(output, 'assets/preload.' + hash.slice(0, 16) + '.json'), body, {
        flag: 'wx',
      });
      packs.push({ hash, bytes: Buffer.byteLength(body), indices });
    }
    indices = [];
    texts = [];
    bytes = 2;
  }
  // The manifest is sorted by size within each priority. Stripe across
  // packs so the largest files do not leave one oversized tail request.
  const lanes = Math.ceil(manifest.assets.length / maxMembers);
  const groups = Array.from({ length: lanes }, () => []);
  manifest.assets.forEach((item, index) => groups[index % lanes].push([index, item]));
  for (const group of groups) {
    for (const [index, item] of group) {
      if (item.bytes > maxMemberBytes(item.type)) continue;
      const binary = /^(image|font)\//.test(item.type);
      if (
        !binary &&
        !['text/javascript', 'text/css', 'application/json', 'text/plain'].includes(
          item.type,
        )
      )
        continue;
      const raw = await readFile(join(output, decodeURIComponent(item.url)));
      const text = binary ? { base64: raw.toString('base64') } : raw.toString('utf8');
      if (digest(binary ? raw : text) !== item.hash) continue;
      const size = Buffer.byteLength(JSON.stringify(text)) + 1;
      if (bytes + size > maxPackBytes) await flush();
      if (size + 2 > maxPackBytes) continue;
      indices.push(index);
      texts.push(text);
      bytes += size;
    }
    await flush();
  }
  if (packs.length) manifest.packs = packs;
}
