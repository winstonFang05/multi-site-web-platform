const types = {
  js: ['text/javascript', 'application/javascript'],
  mjs: ['text/javascript', 'application/javascript'],
  css: ['text/css'],
  json: ['application/json'],
  glb: ['model/gltf-binary'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  webp: ['image/webp'],
  avif: ['image/avif'],
  gif: ['image/gif'],
  ico: ['image/x-icon', 'image/vnd.microsoft.icon'],
  svg: ['image/svg+xml'],
  woff: ['font/woff', 'application/font-woff'],
  woff2: ['font/woff2'],
  ttf: ['font/ttf'],
  mp3: ['audio/mpeg'],
  flac: ['audio/flac', 'audio/x-flac'],
  wav: ['audio/wav', 'audio/x-wav'],
  ogg: ['audio/ogg'],
  mp4: ['video/mp4'],
  webm: ['video/webm'],
  pdf: ['application/pdf'],
  txt: ['text/plain'],
  dmg: ['application/x-apple-diskimage'],
  zip: ['application/zip'],
};

function contentTypes(path) {
  return types[path.split('.').at(-1).toLowerCase()];
}

export function mimeType(path) {
  return /\.html?$/i.test(path) ? 'text/html' : (contentTypes(path)?.[0] ?? null);
}

export function versionedAsset(path) {
  return /\.([a-f0-9]{16})\.[a-z0-9]+$/i.test(path) && Boolean(contentTypes(path));
}

export function matchingAssetType(path, response) {
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  return contentTypes(path)?.includes(mime) ?? false;
}

export function validMediaRange(response) {
  if (
    response.status !== 206 ||
    !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(response.headers.get('etag') ?? '')
  )
    return false;
  const range = /^bytes ([0-9]{1,15})-([0-9]{1,15})\/([0-9]{1,15})$/.exec(
    response.headers.get('content-range'),
  );
  if (!range) return false;
  const [start, end, size] = range.slice(1).map(Number);
  return (
    start <= end &&
    end < size &&
    response.headers.get('content-length') === String(end - start + 1)
  );
}

export async function revalidateJSON(request, response) {
  if (
    request.method !== 'GET' ||
    response.status !== 200 ||
    !response.body ||
    !matchingAssetType('value.json', response) ||
    response.headers.has('set-cookie') ||
    response.headers.has('content-encoding')
  )
    return response;
  return conditionalBody(request, response);
}

export async function contentTag(body) {
  const hash = await crypto.subtle.digest('SHA-256', body);
  return (
    '"' +
    Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join(
      '',
    ) +
    '"'
  );
}

export function matchesTag(request, etag) {
  return request.headers
    .get('if-none-match')
    ?.split(',')
    .some((tag) => ['*', etag].includes(tag.trim().replace(/^W\//, '')));
}

// For static code and manifests only. Never cache a session response or a redirect.
export async function conditionalBody(request, response) {
  if (
    request.method !== 'GET' ||
    response.status !== 200 ||
    !response.body ||
    response.headers.has('set-cookie') ||
    response.headers.has('content-encoding') ||
    request.headers.has('range') ||
    request.headers.has('authorization')
  )
    return response;
  const body = await response.arrayBuffer();
  const etag = await contentTag(body);
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'private, no-cache');
  headers.set('etag', etag);
  headers.append('vary', 'Cookie');
  if (matchesTag(request, etag)) {
    headers.delete('content-length');
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}
