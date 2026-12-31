const ENDPOINT = '/api/user-state';

let pendingPulls = [];
let flushScheduled = false;

function flushPendingPulls() {
  flushScheduled = false;
  const batch = pendingPulls;
  pendingPulls = [];
  // Coalesce the same key without reading neighboring namespaces.
  const groups = new Map();
  for (const item of batch) {
    const query = 'key=' + encodeURIComponent(item.key);
    if (!groups.has(query)) groups.set(query, []);
    groups.get(query).push(item);
  }
  for (const [query, items] of groups) {
    fetchPulls(items, ENDPOINT + '?' + query);
  }
}

function fetchPulls(batch, url) {
  const timeoutMs = Math.max(...batch.map((item) => item.timeoutMs));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  for (const item of batch) item.onController?.(controller);
  fetch(url, {
    signal: controller.signal,
    cache: 'no-store',
    redirect: 'manual',
    credentials: 'same-origin',
  })
    .then(async (response) => {
      if (response.type === 'opaqueredirect' || response.status === 401)
        throw new Error('login');
      if (response.status === 403) throw new Error('not-owner');
      if (!response.ok && response.status !== 409) throw new Error('offline');
      const result = { status: response.status, data: await response.json() };
      for (const item of batch) item.resolve(result);
    })
    .catch((error) => {
      for (const item of batch) item.reject(error);
    })
    .finally(() => {
      clearTimeout(timer);
      for (const item of batch) item.onDone?.(controller);
    });
}

function enqueuePull(key, timeoutMs, onController, onDone) {
  return new Promise((resolve, reject) => {
    pendingPulls.push({ key, timeoutMs, onController, onDone, resolve, reject });
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flushPendingPulls);
    }
  });
}

const defaultParse = (raw, fallback) => {
  if (raw == null) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : fallback;
  } catch {
    return fallback;
  }
};

const defaultSerialize = (value) => JSON.stringify(value);

/**
 * Create a cross-device synced store backed by localStorage (instant initial render)
 * and /api/user-state (owner-only cloud persistence with optimistic concurrency).
 */
export function createCloudStore({
  key,
  storageKey,
  initialValue,
  parse = defaultParse,
  serialize = defaultSerialize,
  isEmpty = (value) => value == null,
  onChange,
  onStatus,
  merge,
  initialPullDelayMs = 0,
  timeoutMs = 10000,
  retryDelayMs = 15000,
}) {
  if (!key || typeof key !== 'string')
    throw new TypeError('Cloud store requires a string key');
  const localKey = storageKey || key;

  function readLocal() {
    try {
      return parse(localStorage.getItem(localKey), initialValue);
    } catch {
      return initialValue;
    }
  }

  function parseRemote(record) {
    if (
      !Number.isSafeInteger(record?.revision) ||
      record.revision < 0 ||
      (record.key !== undefined && record.key !== key)
    )
      throw new Error('invalid revision');
    if (record.revision === 0 && record.value === null) return initialValue;
    const value = parse(record.value, null);
    if (value === null) throw new Error('invalid state');
    return value;
  }

  function reconcile(remote) {
    if (!merge) return;
    const next = merge(current, remote);
    dirty = serialize(next) !== serialize(remote);
    current = next;
    writeLocal(next);
    onChange?.(next, { source: 'merge' });
  }

  function writeLocal(value) {
    try {
      localStorage.setItem(localKey, serialize(value));
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }

  let current = readLocal();
  let remoteRevision = 0;
  let dirty = false;
  let synced = false;
  let lastPulledAt = 0;
  let initialTimer;
  let localOnly = false;
  let loginRequired = false;
  let busy = false;
  let refreshQueued = false;
  let activeController = null;
  let retryTimer = null;

  function emitStatus(state, text, retryable = false) {
    onStatus?.({ state, text, retryable, loginRequired });
  }

  async function request(body) {
    if (!body) {
      return enqueuePull(
        key,
        timeoutMs,
        (controller) => {
          activeController = controller;
        },
        (controller) => {
          if (activeController === controller) activeController = null;
        },
      );
    }
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(ENDPOINT, {
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'manual',
        credentials: 'same-origin',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.type === 'opaqueredirect' || response.status === 401)
        throw new Error('login');
      if (response.status === 403) throw new Error('not-owner');
      if (!response.ok && response.status !== 409) throw new Error('offline');
      return { status: response.status, data: await response.json() };
    } finally {
      clearTimeout(timer);
      if (activeController === controller) activeController = null;
    }
  }

  function handleError(error) {
    if (error.message === 'not-owner') {
      localOnly = true;
      emitStatus('local', 'Local only', false);
      return;
    }
    if (error.message === 'login') {
      loginRequired = true;
      emitStatus('login', 'Sign in to sync', true);
      return;
    }
    emitStatus('offline', 'Sync paused', true);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (dirty) push();
      else pull();
    }, retryDelayMs);
  }

  function finishRequest() {
    busy = false;
    if (!refreshQueued) return;
    refreshQueued = false;
    if (dirty) push();
    else pull();
  }

  async function writePending() {
    let attempts = 0;
    while (dirty && attempts < 4) {
      attempts++;
      const payload = serialize(current);
      const { status, data } = await request({
        key,
        revision: remoteRevision,
        value: payload,
        reset: false,
      });
      const remote = parseRemote(data?.record);
      if (status === 409) {
        remoteRevision = data.record.revision;
        reconcile(remote);
        continue;
      }
      const expected = data.unchanged === true ? remoteRevision : remoteRevision + 1;
      if (data.record.revision !== expected || serialize(remote) !== payload)
        throw new Error('missing acknowledgement');
      remoteRevision = data.record.revision;
      if (serialize(current) === payload) dirty = false;
    }
    if (dirty) throw new Error('conflict');
    emitStatus('synced', 'Saved', false);
  }

  async function pull() {
    if (initialTimer !== undefined) {
      clearTimeout(initialTimer);
      initialTimer = undefined;
    }
    if (busy || localOnly) {
      if (busy) refreshQueued = true;
      return;
    }
    clearTimeout(retryTimer);
    busy = true;
    loginRequired = false;
    emitStatus('syncing', 'Syncing…', false);
    try {
      const { data } = await request();
      if (!Array.isArray(data?.records)) throw new Error('invalid response');
      lastPulledAt = Date.now();
      if (data.records.length > 1 || data.records.some((row) => row?.key !== key))
        throw new Error('unexpected records');
      const [record] = data.records;
      if (record) {
        const remote = parseRemote(record);
        remoteRevision = record.revision;
        if (merge) reconcile(remote);
        else if (!dirty) {
          current = remote;
          writeLocal(current);
          onChange?.(current, { source: 'remote' });
        }
        synced = true;
      } else {
        remoteRevision = 0;
        synced = true;
        if (!isEmpty(current)) dirty = true;
      }
      // Keep the same lock from the read through its dependent write. A
      // nested push used to release a queued refresh's lock a second time.
      if (dirty) await writePending();
      else emitStatus('synced', 'Saved', false);
    } catch (error) {
      handleError(error);
    } finally {
      finishRequest();
    }
  }

  async function push() {
    if (localOnly) return;
    if (busy) {
      refreshQueued = true;
      return;
    }
    if (!synced) {
      await pull();
      return;
    }
    clearTimeout(retryTimer);
    busy = true;
    loginRequired = false;
    emitStatus('syncing', 'Syncing…', false);
    try {
      await writePending();
    } catch (error) {
      handleError(error);
    } finally {
      finishRequest();
    }
  }

  function set(nextValue) {
    current = merge ? merge(current, nextValue) : nextValue;
    writeLocal(current);
    onChange?.(current, { source: 'local' });
    dirty = true;
    if (!localOnly && !busy) push();
  }

  function retry() {
    if (loginRequired) {
      location.reload();
      return;
    }
    if (dirty) push();
    else pull();
  }

  function start() {
    window.addEventListener('storage', (event) => {
      if (event.key !== localKey) return;
      current = merge ? merge(current, readLocal()) : readLocal();
      onChange?.(current, { source: 'storage' });
    });
    window.addEventListener('online', () => {
      if (dirty) push();
      else pull();
    });
    window.addEventListener('offline', () => activeController?.abort());
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) pull();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && (dirty || !synced || Date.now() - lastPulledAt >= 30000))
        pull();
    });
    // Subscribe immediately. An edit or reconnect supersedes the delayed read.
    if (initialPullDelayMs && !busy && !synced && !dirty) {
      initialTimer = setTimeout(() => {
        initialTimer = undefined;
        if (!document.hidden) pull();
      }, initialPullDelayMs);
      window.addEventListener('pagehide', () => clearTimeout(initialTimer), { once: true });
    } else pull();
  }

  return {
    get: () => current,
    set,
    pull,
    retry,
    start,
  };
}
