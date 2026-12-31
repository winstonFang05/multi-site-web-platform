import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { clientKey, cookieValue, json, readJson, respond, validToken } from './http.mjs';

function mockResponse(acceptEncoding = '') {
  let statusCode = 0;
  let headers = {};
  let body = null;
  return {
    req: { headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {} },
    writeHead(status, extra) {
      statusCode = status;
      headers = extra;
    },
    end(payload) {
      body = payload;
    },
    result: () => ({ statusCode, headers, body }),
  };
}

test('identity http respond gzips large payloads only when accepted', () => {
  const big = {
    rows: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'payload-sample-' + i })),
  };
  const plainRes = mockResponse('');
  respond(plainRes, 200, big, json);
  const plain = plainRes.result();
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(plain.body), big);

  const gzRes = mockResponse('gzip, deflate');
  respond(gzRes, 200, big, json);
  const gz = gzRes.result();
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(gz.headers.vary, /Accept-Encoding/);
  assert.ok(gz.body.byteLength < Buffer.byteLength(plain.body) / 3);
  assert.deepEqual(JSON.parse(gunzipSync(gz.body).toString()), big);

  const brRes = mockResponse('gzip, deflate, br');
  respond(brRes, 200, big, json);
  const br = brRes.result();
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers.vary, /Accept-Encoding/);
  assert.ok(br.body.byteLength < gz.body.byteLength);
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.body).toString()), big);

  const smallRes = mockResponse('gzip');
  respond(smallRes, 200, { ok: true }, json);
  assert.equal(smallRes.result().headers['content-encoding'], undefined);
});

test('identity http readJson enforces origin, content-type, size limit, and plain objects', async () => {
  const make = (body, headers = {}) =>
    Object.assign(Readable.from(body === null ? [] : [Buffer.from(body)]), { headers });
  await assert.rejects(
    () =>
      readJson(
        make('{}', { origin: 'https://evil.invalid', 'content-type': 'application/json' }),
        'https://ok.invalid',
      ),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      readJson(
        make('{}', { origin: 'https://ok.invalid', 'content-type': 'text/plain' }),
        'https://ok.invalid',
      ),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      readJson(
        make('[]', { origin: 'https://ok.invalid', 'content-type': 'application/json' }),
        'https://ok.invalid',
      ),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () =>
      readJson(
        make('x'.repeat(40000), {
          origin: 'https://ok.invalid',
          'content-type': 'application/json',
        }),
        'https://ok.invalid',
      ),
    (err) => err.status === 413,
  );
  const parsed = await readJson(
    make('{"ok":true}', {
      origin: 'https://ok.invalid',
      'content-type': 'application/json; charset=utf-8',
    }),
    'https://ok.invalid',
  );
  assert.deepEqual(parsed, { ok: true });
});

test('identity http token, clientKey, and cookieValue helpers validate boundaries', () => {
  assert.equal(validToken('a'.repeat(43)), true);
  assert.equal(validToken('short'), false);
  assert.equal(clientKey({ headers: {} }), 'local');
  assert.equal(
    cookieValue({ headers: { cookie: 'a=1; __Host-x=val123' } }, '__Host-x'),
    'val123',
  );
});
