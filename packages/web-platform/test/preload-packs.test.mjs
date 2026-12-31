import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../cache.mjs';
import { batches, storeBatch } from '../browser-cache/runtime/batches.mjs';

const texts = ['a', '二', 'c'];
const assets = texts.map((text) => ({
  bytes: Buffer.byteLength(text),
  hash: digest(text),
  type: 'text/javascript',
}));
function plan(lines) {
  const body = JSON.stringify(lines);
  return {
    assets,
    packs: [{ indices: [0, 1, 2], bytes: Buffer.byteLength(body), hash: digest(body) }],
  };
}

test('pack indices cannot add unplanned files, repeat a member or expand a partial repair', () => {
  const data = plan(texts);
  data.packs.push(...data.packs);
  assert.equal(batches(data, assets).length, 1);
  assert.deepEqual(batches(data, assets.slice(1)), assets.slice(1));
  for (const indices of [
    [1, 1, 2],
    [0, 1, 3],
    ['0', 1, 2],
  ]) {
    assert.deepEqual(
      batches({ assets, packs: [{ ...data.packs[0], indices }] }, assets),
      assets,
    );
  }
});

test('verified packs, broken envelopes, misordered files and session expiry', async (t) => {
  const body = JSON.stringify(texts);
  const headers = {
    'content-type': 'application/json',
    'cache-control': 'private, immutable',
  };
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    value: new URL('https://example.invalid'),
    configurable: true,
  });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'location', prior);
    else delete globalThis.location;
  });
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.cache, 'no-store');
    return new Response(body, { status, headers });
  });
  async function run(data) {
    const written = [];
    await storeBatch(
      batches(data, assets)[0],
      async (asset, file) => {
        written.push(file ? await file.text() : 'single');
      },
      () => written.push('login'),
    );
    return written;
  }
  assert.deepEqual(await run(plan(texts)), texts);
  assert.deepEqual(await run(plan([...texts].reverse())), Array(3).fill('single'));
  assert.deepEqual(
    await run({ ...plan(texts), assets: [...assets].reverse() }),
    Array(3).fill('single'),
  );
  status = 401;
  assert.deepEqual(await run(plan(texts)), ['login']);
});

test('slow small responses do not block media, and memory is bounded', async () => {
  const { drain } = await import('../browser-cache/runtime/batches.mjs');
  const MiB = 1024 * 1024;
  let used = 0,
    peak = 0,
    huge = 0,
    release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const seen = [];
  await drain(
    [1, 11, 10, 7, 6, 3, 1].map((size) => ({ bytes: size * MiB })),
    6,
    async (item) => {
      const size = item.bytes / MiB;
      used += size;
      peak = Math.max(used, peak);
      if (size > 8) assert.equal(++huge, 1);
      seen.push(size);
      if (size === 1) await gate;
      else release();
      used -= size;
      if (size > 8) huge--;
    },
  );
  assert.ok(peak <= 24);
  assert.equal(seen.length, 7);
});

test('idle deadline resets on progress and aborts silent responses', async (t) => {
  const { transferFile } = await import('../browser-cache/runtime/transport.mjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    signal = init.signal;
    assert.equal(init.cache, 'reload');
    return new Response('ok', { headers: { 'cf-ray': 'example' } });
  });
  const audit = { responses: 0, external: 0 };
  await transferFile(
    '/',
    [],
    'default',
    async (_, pulse) => {
      for (let i = 0; i < 8; i++) {
        t.mock.timers.tick(10000);
        assert.ok(!signal.aborted);
        pulse();
      }
    },
    audit,
  );
  assert.equal(audit.external, 1);
  await transferFile('/', [], 'reload', async () => {
    t.mock.timers.tick(15001);
    assert.ok(signal.aborted);
  });
});

test('large media starts with the first pack even when short responses stall', async () => {
  const { drain, planTransfers } = await import('../browser-cache/runtime/batches.mjs');
  const shorts = Array.from({ length: 24 }, () => ({
    members: [],
    pack: { bytes: 400000 },
  }));
  const media = [4, 5, 6, 7, 9, 10].map((size) => ({ bytes: size * 1048576 }));
  const plan = planTransfers([...shorts, ...media]);
  const started = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const finished = drain(plan, 12, async (item) => {
    started.push(item);
    await gate;
  });
  assert.deepEqual(started.slice(0, 3), [shorts[0], media[5], media[2]]);
  assert.equal(started.filter((item) => item.members).length, 10);
  release();
  await finished;
  assert.deepEqual(
    started.filter((item) => item.members),
    shorts,
  );
  assert.equal(new Set(started).size, 30);
});

test('course data packs respect envelope, member, binary and partial repair limits', () => {
  const medium = assets.map((asset) => ({
    ...asset,
    bytes: 350000,
    type: 'application/json',
  }));
  const pack = { ...plan(texts).packs[0], bytes: 1100000 };
  const grouped = (files) => batches({ assets: files, packs: [pack] }, files);
  assert.equal(grouped(medium).length, 1);
  assert.equal(grouped(medium.map((asset) => ({ ...asset, type: 'image/png' }))).length, 3);
  assert.equal(grouped(medium.map((asset) => ({ ...asset, bytes: 524289 }))).length, 3);
  assert.equal(batches({ assets: medium, packs: [pack] }, medium.slice(1)).length, 2);
  pack.bytes = 1536 * 1024 + 1;
  assert.equal(grouped(medium).length, 3);
});

test('media tail fills spare capacity without increasing the byte or connection budget', async () => {
  const { drain } = await import('../browser-cache/runtime/batches.mjs');
  for (const [limit, size, expected] of [
    [12, 4, 5],
    [12, 7, 3],
    [12, 9, 1],
    [2, 4, 2],
    [1, 4, 1],
  ]) {
    let active = 0,
      peak = 0;
    const files = Array.from({ length: 8 }, () => ({ bytes: size * 1048576 }));
    await drain(files, limit, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    });
    assert.equal(peak, expected);
  }
});

test('small sites ship a verified pack without changing single-file repair behavior', async (t) => {
  const { mkdir, mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { writePacks } = await import('../browser-cache/packs.mjs');
  const root = await mkdtemp(join(tmpdir(), 'small-pack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  const data = {
    assets: assets.map((asset, i) => ({ ...asset, url: '/assets/' + i + '.js' })),
  };
  for (const [i, item] of data.assets.entries())
    await writeFile(join(root, item.url), texts[i]);
  await writePacks(root, data);
  const [pack] = data.packs;
  const body = await readFile(
    join(root, 'assets/preload.' + pack.hash.slice(0, 16) + '.json'),
  );
  assert.equal(digest(body), pack.hash);
  assert.deepEqual(JSON.parse(body), texts);
  assert.equal(batches(data, data.assets).length, 1);
  assert.deepEqual(batches(data, data.assets.slice(1)), data.assets.slice(1));
});

test('only separately fetched code survives inlining, including lazy imports and shared children', async () => {
  const { externalEntries } = await import('../browser-cache/manifest.mjs');
  const file = (name, type = 'text/javascript') => ({ hash: digest(name), type });
  const [entry, lazy, shared, inlined] = ['entry', 'lazy', 'shared', 'inlined'].map(
    (name) => file(name),
  );
  const style = file('standalone', 'text/css');
  const font = file('font', 'font/woff2');
  const ref = (item) =>
    './file.' + item.hash.slice(0, 16) + (item === style ? '.css' : '.js');
  const source = new Map([
    [entry, 'import("' + ref(lazy) + '");import "' + ref(shared) + '"'],
    [lazy, 'import "' + ref(shared) + '"'],
    [shared, 'import "' + ref(entry) + '"'],
    [style, 'body{}'],
  ]);
  const reads = new Set();
  const kept = await externalEntries(
    [entry, lazy, shared, inlined, style, font],
    ['<script src="' + ref(entry) + '"></script>', '<link href="' + ref(style) + '">'],
    async (item) => {
      assert.ok(!reads.has(item));
      reads.add(item);
      return source.get(item);
    },
  );
  assert.deepEqual(kept, [entry, lazy, shared, style, font]);
  assert.equal(reads.size, 4);
});

test('a 65-file catalog fills three balanced packs with no duplicate or leftover member', async (t) => {
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { writePacks } = await import('../browser-cache/packs.mjs');
  const root = await mkdtemp(join(tmpdir(), 'striped-pack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  const data = { assets: [] };
  for (let i = 1; i <= 65; i++) {
    const text = 'x'.repeat(i * 1000);
    const url = '/assets/' + i + '.js';
    await writeFile(join(root, url), text);
    data.assets.push({
      url,
      bytes: text.length,
      hash: digest(text),
      type: 'text/javascript',
    });
  }
  await writePacks(root, data);
  assert.deepEqual(
    data.packs.map((pack) => pack.indices.length),
    [22, 22, 21],
  );
  const requests = batches(data, data.assets);
  assert.equal(requests.length, 3);
  assert.deepEqual(new Set(requests.flatMap((item) => item.members)), new Set(data.assets));
});

test('a failed pack returns its members to the bounded queue even when it was the last item', async (t) => {
  const { drain } = await import('../browser-cache/runtime/batches.mjs');
  const old = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    value: new URL('https://example.invalid'),
    configurable: true,
  });
  t.after(() =>
    old ? Object.defineProperty(globalThis, 'location', old) : delete globalThis.location,
  );
  let status = 503,
    active = 0,
    peak = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  const seen = [];
  const run = () =>
    drain(batches(plan(texts), assets), 2, (item, retry) =>
      storeBatch(
        item,
        async (asset) => {
          seen.push(asset);
          peak = Math.max(peak, ++active);
          await new Promise((resolve) => setImmediate(resolve));
          active--;
        },
        () => false,
        null,
        retry,
      ),
    );
  await run();
  assert.deepEqual(seen, assets);
  assert.equal(peak, 2);
  status = 403;
  seen.length = 0;
  await run();
  assert.equal(seen.length, 0);
});
