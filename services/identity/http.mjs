import { readFileSync, statSync } from 'node:fs';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { RequestError } from './errors.mjs';

const brotliOptions = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } };
const staticFiles = new Map();

export const headers = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

export const html = 'text/html; charset=utf-8';
export const js = 'text/javascript; charset=utf-8';
export const css = 'text/css; charset=utf-8';
export const json = 'application/json; charset=utf-8';

export function validToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function clientKey(request) {
  return request.socket?.remoteAddress ?? 'local';
}

export function cookieValue(request, name) {
  return (request.headers.cookie ?? '')
    .split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(name + '='))
    ?.slice(name.length + 1);
}

export function respond(response, status, body, type = json, extra = {}) {
  const raw = type === json ? JSON.stringify(body) : body;
  const reply = { ...headers, ...extra, 'content-type': type };
  const acceptEncoding = response.req?.headers?.['accept-encoding'] || '';
  const encoding = /\bbr\b/i.test(acceptEncoding)
    ? 'br'
    : /\bgzip\b/i.test(acceptEncoding)
      ? 'gzip'
      : null;
  if (raw && encoding && !reply['content-encoding']) {
    const bytes = typeof raw === 'string' ? Buffer.from(raw) : raw;
    if (bytes.byteLength >= 2048) {
      const compressed =
        encoding === 'br'
          ? brotliCompressSync(bytes, brotliOptions)
          : gzipSync(bytes, { level: 1 });
      reply['content-encoding'] = encoding;
      reply['content-length'] = String(compressed.byteLength);
      reply.vary = reply.vary ? reply.vary + ', Accept-Encoding' : 'Accept-Encoding';
      response.writeHead(status, reply);
      response.end(compressed);
      return;
    }
  }
  response.writeHead(status, reply);
  response.end(raw);
}

export function redirect(response, location) {
  response.writeHead(303, { ...headers, location });
  response.end();
}

export function serve(response, entry) {
  const [file, type] = entry;
  const info = statSync(file);
  const stamp = `${info.mtimeMs}:${info.size}`;
  let cached = staticFiles.get(file);
  if (!cached || cached.stamp !== stamp) {
    cached = { stamp, bytes: readFileSync(file) };
    staticFiles.set(file, cached);
  }
  return respond(response, 200, cached.bytes, type);
}

export async function readJson(request, expectedOrigin) {
  if (
    request.headers.origin !== expectedOrigin ||
    !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')
  ) {
    throw new RequestError(403, 'Unexpected origin.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32768) throw new RequestError(413, 'Request too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new RequestError(400, 'Invalid request.');
  }
}
