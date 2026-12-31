import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../cache.mjs';
import { AccessError } from '../browser-cache/runtime/integrity.mjs';
import { CACHE, blockBytes } from '../browser-cache/runtime/policy.mjs';
import {
  ALL_ASSETS,
  inventory,
  manifest,
  operate,
} from '../browser-cache/runtime/storage.mjs';

function file(name, body, type = 'text/plain') {
  const hash = digest(body);
  return {
    source: '/' + name + '.txt',
    url: '/' + name + '.' + hash.slice(0, 16) + '.txt',
    type,
    hash,
    bytes: body.length,
    priority: 'P2',
  };
}

function fixture(t, versions, download) {
  const origin = 'https://example.test';
  const stores = new Map();
  let reads = 0;
  const calls = [];
  const mock = (key, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() =>
      old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key],
    );
  };
  mock('location', new URL(origin));
  mock('navigator', { locks: { request: (_, run) => run() } });
  mock('caches', {
    open: (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name);
      const key = (request) => request.url ?? request;
      return {
        keys: () => [...data.keys()].map((url) => ({ url })),
        put: (url, value) => data.set(url, value),
        match: (request) => data.get(key(request))?.clone(),
        delete: (url) => data.delete(url),
      };
    },
  });
  mock('fetch', async (url) => {
    if (url === '/_browser-cache/manifest.json') {
      const assets = versions[Math.min(reads++, versions.length - 1)];
      return Response.json({
        schema: 1,
        version: digest(JSON.stringify(assets)),
        assets,
        policy: { maxAssetBytes: 48 * 1024 ** 2, maxPreloadBytes: 60 },
      });
    }
    const path = new URL(url).pathname;
    calls.push(path);
    const body = await download(path);
    return new Response(body, {
      headers: { 'content-type': 'text/plain', 'cache-control': 'private, immutable' },
    });
  });
  return { calls, stores, run: () => operate('preload', ALL_ASSETS) };
}

test('one damaged file does not stop other tasks; retry only downloads the gap', async (t) => {
  const items = ['1', '2', '3', '4', '5'].map((x) => file(x, x));
  const fixed = new Map(items.map((asset, i) => [asset.url, String(i + 1)]));
  const bad = items[0].url;
  fixed.set(bad, 'x');
  const f = fixture(t, [items], (url) => fixed.get(url));
  const { report } = await f.run();
  assert.equal(report.failed, 1);
  assert.equal(report.ready, 4);
  assert.equal(f.calls.filter((url) => url === bad).length, 2);
  fixed.set(bad, '1');
  const retry = await f.run();
  assert.equal(retry.report.downloaded, 1);
  assert.equal(retry.report.reused, 4);
  assert.equal(retry.report.failed, 0);
  assert.equal(retry.report.ready, 5);
});

test('a concurrent release only adds new files and a second change never reports completion', async (t) => {
  const first = file('a', 'a'),
    next = file('b', 'b'),
    last = file('c', 'c');
  const f = fixture(
    t,
    [[first], [first, next], [first, next], [first, next], [first], [last]],
    (url) => url[1],
  );
  const complete = await f.run();
  assert.equal(complete.report.ready, 2);
  assert.equal(complete.report.total, 2);
  assert.deepEqual(f.calls, [first.url, next.url]);
  const changed = await f.run();
  assert.equal(changed.report.blocked, 'release');
  assert.equal(changed.report.removed, 0);
});

test('the full operation handles files above 48 MiB and never requests a video', async (t) => {
  const body = Buffer.alloc(12 * blockBytes + 1, 7);
  const large = file('large', body);
  large.blocks = [];
  for (let pos = 0; pos < body.length; pos += blockBytes) {
    large.blocks.push(digest(body.subarray(pos, pos + blockBytes)));
  }
  const video = file('movie', 'v', 'video/mp4');
  const other = { ...file('clip', 'v'), source: '/clip.MOV' };
  const f = fixture(t, [[large, video, other]], () => body);
  const result = await f.run();
  assert.equal(result.report.total, 1);
  assert.equal(result.report.ready, 1);
  assert.deepEqual(f.calls, [large.url]);
  assert.equal(f.stores.get(CACHE).size, 1);
  assert.equal((await f.run()).report.downloaded, 0);
});

test('retries and reused files do not inflate the planned download', async (t) => {
  const item = file('a', '12345');
  let retry = false;
  fixture(t, [[item]], () => {
    if (retry) return '12345';
    retry = true;
    return '00000';
  });
  for (const expected of [5, 0]) {
    let planned,
      received = 0;
    const { report } = await operate(
      'preload',
      ALL_ASSETS,
      (_, size) => {
        if (size != null) planned = size;
      },
      (n) => {
        received += n;
      },
    );
    assert.equal(report.downloaded, expected);
    assert.equal(planned, expected);
    assert.equal(received, expected);
  }
});

test('large site fills can overlap six ordinary assets and respect constrained connections', async (t) => {
  const items = Array.from({ length: 60 }, (_, i) => file('item' + i, 'x'));
  let active = 0,
    peak = 0;
  const { stores } = fixture(t, [items], async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return 'x';
  });
  for (const [connection, expected] of [
    [{}, 6],
    [{ effectiveType: '3g' }, 2],
    [{ saveData: true }, 1],
  ]) {
    navigator.connection = connection;
    stores.clear();
    peak = 0;
    const { report } = await operate(
      'preload',
      ALL_ASSETS,
      undefined,
      undefined,
      'example',
    );
    assert.equal(peak, expected);
    assert.equal(report.downloaded, items.length);
    assert.equal(report.failed, 0);
  }
});

test('a busy cache lock drops the speculative manifest and reads the current release', async (t) => {
  const asset = file('current', 'x');
  const f = fixture(t, [[asset]], () => 'x');
  let queued = 0;
  navigator.locks.request = (_, options, callback) => {
    if (callback) {
      assert.equal(options.ifAvailable, true);
      return callback(null);
    }
    queued++;
    return options({});
  };
  const result = await operate(
    'preload',
    ALL_ASSETS,
    undefined,
    undefined,
    'retry',
    false,
    () => assert.fail('contended reads cannot reuse an old manifest'),
  );
  assert.equal(queued, 1);
  assert.equal(result.ready, 1);
  assert.deepEqual(f.calls, [asset.url]);
});

test('a manifest header stall aborts the request even if fetch never settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  t.mock.method(globalThis, 'fetch', (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  const pending = manifest('preload');
  t.mock.timers.tick(5001);
  await assert.rejects(pending, { reason: 'connection' });
  assert.equal(signal.aborted, true);
});

test('manifest progress renews the idle window and partial data cannot authorize a fill', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let input,
    cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        input = controller;
      },
      cancel() {
        cancelled = true;
        return new Promise(() => {});
      },
    }),
  );
  t.mock.method(globalThis, 'fetch', async () => response);
  const pending = manifest('preload');
  input.enqueue(new TextEncoder().encode('{"schema":1,'));
  await new Promise(setImmediate);
  t.mock.timers.tick(3200);
  input.enqueue(new TextEncoder().encode('"assets":['));
  await new Promise(setImmediate);
  t.mock.timers.tick(3200);
  assert.equal(cancelled, false);
  t.mock.timers.tick(1801);
  await assert.rejects(pending, { reason: 'connection' });
  assert.equal(cancelled, true);
});

test('manifest denial remains distinct from a broken connection', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  await assert.rejects(manifest('preload'), AccessError);
});

test('inventory releases metadata-only matches without waiting for the body', async () => {
  let cancelled = 0;
  const cache = {
    keys: () => [{ url: 'https://example.test/old.js' }],
    match: () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
            return new Promise(() => {});
          },
        }),
        { headers: { 'content-length': '128' } },
      ),
  };
  const result = await inventory({ assets: [] }, cache, []);
  assert.equal(result.count, 1);
  assert.equal(result.bytes, 128);
  assert.equal(cancelled, 1);
});

test('small incremental repairs share one wave on fast links and respect data saver', async (t) => {
  const items = Array.from('1234567', (x) => file(x, x));
  let active = 0,
    peak = 0;
  const f = fixture(t, [items], async (url) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return url[1];
  });
  await f.run();
  for (const [connection, slots] of [
    [{}, 6],
    [{ saveData: true }, 1],
    [{ effectiveType: '3g' }, 1],
  ]) {
    navigator.connection = connection;
    for (const item of items.slice(1))
      f.stores.get(CACHE).delete(location.origin + item.url);
    peak = 0;
    const { report } = await operate(
      'preload',
      ALL_ASSETS,
      undefined,
      undefined,
      crypto.randomUUID(),
    );
    assert.equal(peak, slots);
    assert.equal(report.reused, 1);
    assert.equal(report.ready, 7);
    assert.equal(report.downloaded, 6);
  }
});
