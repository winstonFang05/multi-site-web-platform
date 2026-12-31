import {
  contentTag,
  matchesTag,
  matchingAssetType,
  validMediaRange,
  versionedAsset,
} from '../web-platform/http.mjs';
export function browserCache(
  response,
  maxAge,
  { immutable = false, mediaRange = false } = {},
) {
  if ((response.status !== 200 && !mediaRange) || response.headers.has('set-cookie'))
    return response;
  const cached = new Response(response.body, response);
  cached.headers.set(
    'cache-control',
    'private, max-age=' + maxAge + (immutable ? ', immutable' : ''),
  );
  cached.headers.append('vary', 'Cookie');
  return cached;
}

export function fingerprintedBrowserCache(url, response) {
  const path = url.pathname;
  if (
    url.search ||
    path.startsWith('/api/') ||
    !versionedAsset(path) ||
    !matchingAssetType(path, response)
  )
    return response;
  const mediaRange = /\.(?:mp3|ogg|wav|mp4|webm)$/.test(path) && validMediaRange(response);
  return browserCache(response, 31536000, { immutable: true, mediaRange });
}

// An isolate may reuse only the static, headerless asset lookup. Do not hold
// a request, a stream, an authorization result, or a visitor's response.
// Asset bindings are scoped to one immutable release, so entries need no short TTL.
const templates = new WeakMap();
const maxTemplates = 64;
function templateResponse({ html, headers }, request) {
  if (request && headers.etag && matchesTag(request, headers.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(html, { headers });
}

export async function staticTemplate(assets, url, request) {
  let entries = templates.get(assets);
  if (!entries) templates.set(assets, (entries = new Map()));
  const cached = entries.get(url);
  if (cached) return templateResponse(cached, request);
  const asset = await assets.fetch(new Request(url));
  if (
    asset.status !== 200 ||
    !asset.body ||
    asset.headers.has('set-cookie') ||
    !asset.headers.get('content-type')?.startsWith('text/html')
  )
    return asset;
  const html = await asset.text();
  const headers = { 'content-type': 'text/html; charset=utf-8' };
  const etag = asset.headers.get('etag');
  if (request) headers.etag = await contentTag(new TextEncoder().encode(html));
  else if (etag) headers.etag = etag;
  if (entries.size >= maxTemplates) entries.delete(entries.keys().next().value);
  const entry = { html, headers };
  entries.set(url, entry);
  return templateResponse(entry, request);
}

// Each binding belongs to one release. Reuse only bounded, release-owned static
// resources. The router still verifies every request before releasing bytes.
const hotFiles = new WeakMap();
const maxHotFileBytes = 262144;
const maxHotEntries = 96;
const maxHotTotalBytes = 8 * 1024 * 1024;
export function hasReleaseFile(binding, url) {
  return hotFiles.get(binding)?.entries.has(url.href) ?? false;
}

export async function releaseFile(binding, url) {
  let cache = hotFiles.get(binding);
  if (!cache) hotFiles.set(binding, (cache = { entries: new Map(), bytes: 0 }));
  const saved = cache.entries.get(url.href);
  if (saved) return new Response(saved.bytes, { headers: saved.headers });
  const file = await binding.fetch(new Request(url.href));
  const size = Number(file.headers.get('content-length'));
  if (
    file.status !== 200 ||
    !file.body ||
    file.headers.has('set-cookie') ||
    file.headers.has('content-encoding') ||
    !matchingAssetType(url.pathname, file) ||
    !(size > 0 && size <= maxHotFileBytes)
  )
    return file;
  const bytes = await file.arrayBuffer();
  const headers = [...file.headers];
  // Another request may have filled this URL while the binding was reading.
  if (bytes.byteLength === size && !cache.entries.has(url.href)) {
    while (
      cache.entries.size >= maxHotEntries ||
      (cache.entries.size > 0 && cache.bytes + size > maxHotTotalBytes)
    ) {
      const oldest = cache.entries.keys().next().value;
      cache.bytes -= cache.entries.get(oldest).bytes.byteLength;
      cache.entries.delete(oldest);
    }
    cache.entries.set(url.href, { bytes, headers });
    cache.bytes += size;
  }
  return new Response(bytes, { headers });
}
