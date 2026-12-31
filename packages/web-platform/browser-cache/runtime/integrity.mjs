import { transferFile } from './transport.mjs';

import { blockBytes } from './policy.mjs';

async function hash(data) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

// Some WebKit workers cannot dereference blob URLs created inside a
// partitioned frame. Read and authenticate the response stream directly.
async function verifiedBody(stream, item, download, retain) {
  if (!stream) throw new Error('Missing body.');
  const reader = stream.getReader();
  const parts = [];
  const checks = item.blocks ?? [item.hash];
  let bytes = 0,
    offset = 0,
    index = 0;
  const allocate = () =>
    new Uint8Array(Math.min(item.blocks ? blockBytes : item.bytes, item.bytes - bytes));
  let block = allocate();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (bytes + value.byteLength > item.bytes) throw new Error('Size mismatch.');
      download?.(value.byteLength);
      for (let cursor = 0; cursor < value.byteLength; ) {
        const length = Math.min(value.byteLength - cursor, block.length - offset);
        block.set(value.subarray(cursor, cursor + length), offset);
        cursor += length;
        bytes += length;
        offset += length;
        if (offset === block.length) {
          if ((await hash(block)) !== checks[index++])
            throw new Error('Integrity check failed.');
          if (retain) parts.push(block);
          offset = 0;
          block = allocate();
        }
      }
    }
    if (
      bytes !== item.bytes ||
      (bytes > 0 && index !== checks.length) ||
      (!bytes && (await hash(block)) !== item.hash)
    )
      throw new Error('Integrity check failed.');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!retain) return;
  if (parts.length < 2) return parts[0] ?? block;
  return new ReadableStream({
    pull(controller) {
      controller.enqueue(parts.shift());
      if (!parts.length) controller.close();
    },
  });
}

export async function validCopy(cache, url, item, audit) {
  const stored = await cache.match(url);
  if (!stored || Number(stored.headers.get('content-length')) !== item.bytes) return false;
  const tag = stored.headers.get('x-wf-transfer');
  if (audit && tag !== audit.stamp + '.wan' && tag !== audit.stamp + '.other') return false;
  try {
    await verifiedBody(stored.body, item, null, false);
    if (audit) {
      audit.restored++;
      if (tag.endsWith('.wan')) audit.restoredExternal++;
    }
    return true;
  } catch {
    return false;
  }
}

export class AccessError extends Error {}

function downloadFile(url, item, download, next, mode, audit) {
  return transferFile(
    url,
    next,
    mode,
    (response, pulse) =>
      checkedFile(response, item, (bytes) => {
        pulse();
        download?.(bytes);
      }),
    audit,
  );
}

async function checkedFile(response, item, download) {
  if ([401, 403].includes(response.status)) throw new AccessError('Sign in again.');
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const matches =
    mime === item.type ||
    (mime === 'application/javascript' && item.type === 'text/javascript') ||
    (mime === 'audio/x-flac' && item.type === 'audio/flac') ||
    (mime === 'image/vnd.microsoft.icon' && item.type === 'image/x-icon');
  if (
    response.status !== 200 ||
    !matches ||
    !/\bimmutable\b/i.test(response.headers.get('cache-control') ?? '')
  ) {
    await response.body?.cancel();
    throw Object.assign(new Error('Asset unavailable.'), { reason: 'response' });
  }
  const body = await verifiedBody(response.body, item, download, true);
  return new Response(body, {
    headers: {
      'content-type': mime,
      'content-length': String(item.bytes),
      etag: '"' + item.hash + '"',
      'cache-control': 'private, no-store',
    },
  });
}

export async function saveAsset(cache, url, item, download, next, audit) {
  let file,
    high = 0;
  const attempt = (mode) => {
    let offset = 0;
    return downloadFile(
      url,
      item,
      (bytes) => {
        offset += bytes;
        if (offset > high) download?.(offset - high);
        high = Math.max(high, offset);
      },
      next,
      mode,
      audit,
    );
  };
  try {
    file = await attempt('default');
  } catch (error) {
    if (error instanceof AccessError || error.name === 'QuotaExceededError') throw error;
    await new Promise((resolve) => setTimeout(resolve, 350));
    file = await attempt('reload');
  }
  // A failed or partial response must never replace a verified copy.
  try {
    await cache.put(url, file);
  } catch (error) {
    if (error.name === 'QuotaExceededError') throw error;
    throw Object.assign(new Error('Storage failed.'), { reason: 'storage' });
  }
}

// A transport failure falls back to the original URLs. Never put a member
// until the envelope and every individual file match the live manifest.
export async function readPack(pack, members, audit) {
  const url = new URL(
    '/assets/preload.' + pack.hash.slice(0, 16) + '.json',
    location.origin,
  );
  // The verified members already go into CacheStorage. Never persist the envelope too.
  const response = await downloadFile(
    url.href,
    { type: 'application/json', bytes: pack.bytes, hash: pack.hash },
    null,
    [],
    'no-store',
    audit,
  );
  const texts = await response.json();
  if (!Array.isArray(texts) || texts.length !== members.length) throw new Error();
  return Promise.all(
    members.map(async (item, i) => {
      const entry = texts[i];
      let bytes;
      if (typeof entry === 'string') bytes = new TextEncoder().encode(entry);
      else if (typeof entry?.base64 === 'string' && /^(image|font)\//.test(item.type)) {
        const raw = atob(entry.base64);
        bytes = new Uint8Array(raw.length);
        for (let j = 0; j < raw.length; j++) bytes[j] = raw.charCodeAt(j);
      } else throw new Error();
      if (bytes.length !== item.bytes || (await hash(bytes)) !== item.hash)
        throw new Error();
      return new Response(bytes, {
        headers: {
          'content-type': item.type,
          'content-length': String(item.bytes),
          etag: '"' + item.hash + '"',
          'cache-control': 'private, no-store',
          ...(audit?.stamp
            ? { 'x-wf-transfer': response.headers.get('x-wf-transfer') }
            : {}),
        },
      });
    }),
  );
}

export async function reuseTarget(url, asset, cache, legacy, before, report) {
  if (report.audit) {
    if (!before.has(url) || !(await validCopy(cache, url, asset, report.audit)))
      return false;
    report.downloaded += asset.bytes;
    report.added++;
    return true;
  }
  if (before.has(url) && (await validCopy(cache, url, asset))) {
    report.reused++;
    return true;
  }
  if (legacy && (await validCopy(legacy, url, asset))) {
    await cache.put(url, await legacy.match(url));
    report.reused++;
    return true;
  }
  return false;
}
