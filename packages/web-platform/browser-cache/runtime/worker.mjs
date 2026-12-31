import { CACHE, ROOT } from './policy.mjs';
import { validCopy } from './integrity.mjs';
const assets = __RELEASE__;
const pendingChecks = new Map();
// Reserve a place before CacheStorage reads complete out of order. Seal the
// group before dispatch. Neither later requests nor another client can join.
function accessGroup(clientId) {
  let group = pendingChecks.get(clientId);
  if (!group) {
    group = { readers: 0, check: null, done: false };
    pendingChecks.set(clientId, group);
  }
  group.readers++;
  return group;
}

function finishLookup(clientId, group, hit) {
  const release = () => {
    if (pendingChecks.get(clientId) === group) pendingChecks.delete(clientId);
  };
  group.readers--;
  if (!hit) {
    if (!group.readers && !group.check) release();
    return;
  }
  // A stalled disk read must never reuse a completed access decision.
  if (group.done) return finishLookup(clientId, accessGroup(clientId), true);
  if (!group.check) {
    group.check = new Promise((resolve) => setTimeout(resolve, 1))
      .then(async () => {
        release();
        const response = await fetch(ROOT + 'access', {
          cache: 'no-store',
          credentials: 'same-origin',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        return response.status === 204;
      })
      .catch(() => false)
      .finally(() => {
        group.done = true;
      });
  }
  return group.check;
}

// The build embeds the exact allowlist. A stale tab requesting another
// version falls through to the gateway. A cached body never authorizes a hit.
self.addEventListener('fetch', (event) => {
  const { request, clientId } = event;
  const url = new URL(request.url);
  if (
    !clientId ||
    request.method !== 'GET' ||
    url.origin !== location.origin ||
    url.search ||
    request.cache === 'reload' ||
    request.headers.has('range') ||
    !Object.hasOwn(assets, url.pathname)
  )
    return;
  event.respondWith(read(request, clientId, assets[url.pathname]));
});
async function read(request, clientId, item) {
  const group = accessGroup(clientId);
  let stored;
  try {
    stored = await (await caches.open(CACHE)).match(request.url);
    // Check the same response that will be served, even on concurrent repair.
    if (stored && !(await validCopy({ match: () => stored.clone() }, request.url, item)))
      stored = null;
  } catch {
    stored = null;
  }
  if (!stored) {
    finishLookup(clientId, group, false);
    return fetch(request, { cache: 'no-store' });
  }
  if (!(await finishLookup(clientId, group, true)))
    return new Response(null, { status: 403 });
  const response = new Response(stored.body, {
    headers: {
      'content-type': item.type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'server-timing': 'verified-cache',
    },
  });
  return response;
}
