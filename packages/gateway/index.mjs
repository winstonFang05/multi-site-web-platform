// Cloudflare Worker module interface. The loopback server supplies the two
// bindings in-process. Neither binding is exposed directly as an HTTP origin.
import { fingerprintedBrowserCache, releaseFile, staticTemplate } from './assets.mjs';
import { versionedAsset, revalidateJSON } from '../web-platform/http.mjs';

const privateHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};
function deny(status) {
  return new Response(
    status === 403
      ? 'Access revoked. Return to the library to sign in.'
      : 'Page unavailable.',
    { status, headers: privateHeaders },
  );
}
async function route(request, env) {
  const url = new URL(request.url);
  if (url.origin !== env.ORIGIN || request.method !== 'GET') return deny(400);
  const path = url.pathname;
  if (path.startsWith('/api/')) return deny(404);
  // Authentication is outside every cache, including the 304 path.
  if (env.RESTRICTED !== false) {
    const check = await env.IDENTITY.fetch(
      new Request(new URL('/access', url), {
        headers: { cookie: request.headers.get('cookie') ?? '' },
      }),
    );
    if (check.status !== 204) return deny(check.status === 401 ? 401 : 403);
  }
  if (path === '/_browser-cache/access')
    return new Response(null, { status: 204, headers: privateHeaders });
  let file;
  if (path === '/') {
    file = await staticTemplate(env.ASSETS, url.origin + '/', request);
  } else if (path === '/_browser-cache/manifest.json') {
    file = await revalidateJSON(
      request,
      await env.ASSETS.fetch(new Request(url.origin + path)),
    );
  } else if (path === '/worker.js') {
    file = await env.ASSETS.fetch(new Request(url.origin + path));
  } else if (versionedAsset(path) && !url.search) {
    file = fingerprintedBrowserCache(url, await releaseFile(env.ASSETS, url));
  } else return deny(404);
  if (![200, 304].includes(file.status) || file.headers.has('set-cookie')) return deny(404);
  const headers = new Headers(file.headers);
  for (const [key, value] of Object.entries(privateHeaders)) {
    if (key !== 'cache-control' || !headers.has(key)) headers.set(key, value);
  }
  return new Response(file.body, { status: file.status, headers });
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch {
      return deny(503);
    }
  },
};
