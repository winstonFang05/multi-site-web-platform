import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../packages/gateway/index.mjs';
import {
  fingerprintedBrowserCache,
  releaseFile,
  staticTemplate,
} from '../packages/gateway/assets.mjs';
import {
  contentTag,
  revalidateJSON,
  validMediaRange,
  versionedAsset,
} from '../packages/web-platform/http.mjs';

const origin = 'https://course.example.test';
const script = '/main.abcdef0123456789.js';
const url = new URL(script, origin);
function environment() {
  const calls = { checks: 0, reads: 0, allow: true };
  const env = {
    ORIGIN: origin,
    RESTRICTED: true,
    IDENTITY: {
      async fetch(req) {
        calls.checks++;
        if (!req.headers.has('cookie') || !req.headers.get('cookie'))
          return new Response(null, { status: 401 });
        return new Response(null, { status: calls.allow ? 204 : 403 });
      },
    },
    ASSETS: {
      async fetch(req) {
        calls.reads++;
        assert.equal(req.headers.has('cookie'), false);
        const path = new URL(req.url).pathname;
        if (path === script)
          return new Response('test', {
            headers: { 'content-type': 'text/javascript', 'content-length': '4' },
          });
        if (path.endsWith('.json')) return Response.json({ schema: 1 });
        return new Response('<main>Demo</main>', {
          headers: { 'content-type': 'text/html' },
        });
      },
    },
  };
  const get = (path, headers = {}) =>
    worker.fetch(
      new Request(new URL(path, origin), {
        headers: { cookie: 'test=reader', ...headers },
      }),
      env,
    );
  return { calls, get, env };
}
test('a cached template still requires a live decision before a 304', async () => {
  const { get, calls } = environment();
  const first = await get('/');
  const etag = first.headers.get('etag');
  assert.ok(etag);
  assert.match(first.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const headers = { 'if-none-match': 'W/' + etag };
  assert.equal((await get('/', headers)).status, 304);
  calls.allow = false;
  assert.equal((await get('/', headers)).status, 403);
  assert.equal(calls.reads, 1);
  assert.equal(calls.checks, 3);
});

test('the same release can reuse static bytes without sharing authorization', async () => {
  const { get, calls } = environment();
  for (let i = 0; i < 3; i++) {
    const file = await get(script);
    assert.equal(await file.text(), 'test');
    assert.match(file.headers.get('cache-control'), /private,.*immutable/);
    assert.match(file.headers.get('vary'), /Cookie/i);
  }
  calls.allow = false;
  assert.equal((await get(script)).status, 403);
  assert.deepEqual(calls, { checks: 4, reads: 1, allow: false });
});

test('a missing policy or identity binding fails closed', async () => {
  const { get, env, calls } = environment();
  delete env.RESTRICTED;
  delete env.IDENTITY;
  assert.equal((await get('/')).status, 503);
  assert.equal(calls.reads, 0);
});

test('the gateway refuses cross-origin requests, private paths and non-GET methods', async () => {
  const { get, env, calls } = environment();
  assert.equal((await get('https://elsewhere.example.test/')).status, 400);
  assert.equal(
    (await worker.fetch(new Request(origin, { method: 'POST' }), env)).status,
    400,
  );
  assert.equal((await get('/', { cookie: '' })).status, 401);
  for (const path of [
    '/api/session',
    '/api/' + script.slice(1),
    '/index.html',
    '/src/main.js',
    script + '?other=1',
    '/manifest.json',
  ]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal(calls.reads, 0);
});
test('a new binding scopes the cache to its own release', async () => {
  const first = environment();
  const second = environment();
  await first.get(script);
  await second.get(script);
  assert.equal(first.calls.reads, 1);
  assert.equal(second.calls.reads, 1);
});
test('cookie-bearing responses never enter either reuse cache', async () => {
  const { env, get } = environment();
  let reads = 0;
  env.ASSETS.fetch = async () => {
    reads++;
    return new Response('user', {
      headers: {
        'content-length': '4',
        'content-type': 'text/javascript',
        'set-cookie': 'example=value',
      },
    });
  };
  for (const path of [script, script, '/', '/'])
    assert.equal((await get(path)).status, 404);
  assert.equal(reads, 4);
});
test('session expiry excludes a previously read manifest', async () => {
  const { get, calls } = environment();
  const path = '/_browser-cache/manifest.json';
  const response = await get(path);
  const headers = { 'if-none-match': response.headers.get('etag') };
  assert.equal((await get(path, headers)).status, 304);
  calls.allow = false;
  assert.equal((await get(path, headers)).status, 403);
  assert.equal((await get('/_browser-cache/access')).status, 403);
  assert.equal(calls.reads, 2);
});

test('content encodings, oversized files, mismatched types and incomplete bodies skip reuse', async () => {
  for (const extra of [
    { 'content-type': 'application/json' },
    { 'content-length': '900000' },
    { 'content-length': '5' },
    { 'content-encoding': 'br' },
  ]) {
    let n = 0;
    const binding = {
      fetch: async () => {
        n++;
        return new Response('test', {
          headers: { 'content-length': '4', 'content-type': 'text/javascript', ...extra },
        });
      },
    };
    for (let i = 0; i < 2; i++)
      assert.equal(await (await releaseFile(binding, url)).text(), 'test');
    assert.equal(n, 2);
  }
});
test('a response is immutable only with a matching versioned URL and MIME type', () => {
  for (const [path, type, immutable] of [
    [script, 'text/javascript', true],
    ['/script.js', 'text/javascript', false],
    [script, 'text/html', false],
    [script + '?v=1', 'text/javascript', false],
    ['/api' + script, 'text/javascript', false],
  ]) {
    const file = fingerprintedBrowserCache(
      new URL(path, origin),
      new Response('test', { headers: { 'content-type': type } }),
    );
    assert.equal(!!file.headers.get('cache-control')?.includes('immutable'), immutable);
  }
  assert.equal(versionedAsset('/bad.123456789abcdef0.xyz'), false);
});

test('a partial response requires exact boundaries, size and a strong validator', () => {
  const response = (range, len, etag = '"range"') =>
    new Response('xx', {
      status: 206,
      headers: { 'content-range': range, 'content-length': String(len), etag },
    });
  assert.ok(validMediaRange(response('bytes 5-6/7', 2)));
  for (const args of [
    ['bytes 5-7/7', 3],
    ['bytes 5-6/7', 1],
    ['bytes 5-6/7', 2, 'W/"weak"'],
    ['bytes 5-3/7', 2],
  ]) {
    assert.ok(!validMediaRange(response(...args)));
  }
});

test('conditional JSON keeps content identity and skips authenticated variants', async () => {
  const file = () => Response.json({ ok: true });
  const etag = await contentTag(await file().arrayBuffer());
  for (const headers of [{ authorization: 'test' }, { range: 'bytes=0-1' }]) {
    const response = await revalidateJSON(
      new Request(origin, { headers: { ...headers, 'if-none-match': etag } }),
      file(),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('etag'), null);
  }
});
test('template reuse is bounded per binding', async () => {
  const { env, calls } = environment();
  for (let i = 0; i < 65; i++) await staticTemplate(env.ASSETS, origin + '/' + i);
  await staticTemplate(env.ASSETS, origin + '/0');
  assert.equal(calls.reads, 66);
});
