import { readPage, withIdleLimit } from './navigation-stream.mjs';
import { checkpoint } from './transport.mjs';
import { batches, drain, planTransfers, storeBatch } from './batches.mjs';
import { AccessError, saveAsset, reuseTarget } from './integrity.mjs';
import {
  CACHE,
  META,
  ROOT,
  songPath,
  versionedPath,
  videoAsset,
  blockBytes,
} from './policy.mjs';

const STATE = ROOT + 'state';
const week = 7 * 24 * 60 * 60 * 1000;
export const ALL_ASSETS = '__all__';

function connectionError(cause) {
  return Object.assign(new Error('Connection lost.', { cause }), { reason: 'connection' });
}

async function authenticated(path, signal = AbortSignal.timeout(15000)) {
  const result = await fetch(path, {
    cache: path.endsWith('.json') ? 'no-cache' : 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  }).catch((error) => {
    throw connectionError(error);
  });
  if (result.status === 401 || result.status === 403)
    throw new AccessError('Sign in again.');
  if (!result.ok)
    throw Object.assign(new Error('Cache metadata unavailable.'), { reason: 'response' });
  return result;
}

export async function checkSession() {
  await authenticated(ROOT + 'access');
}

const assetURL = (asset) => new URL(asset.url, location.origin).href;
export function validAsset(asset) {
  return (
    typeof asset.url === 'string' &&
    versionedPath(asset.url) &&
    new URL(asset.url, location.origin).origin === location.origin &&
    Number.isSafeInteger(asset.bytes) &&
    asset.bytes >= 0 &&
    (asset.blocks === undefined ||
      (Array.isArray(asset.blocks) &&
        asset.blocks.length === Math.ceil(asset.bytes / blockBytes) &&
        asset.blocks.every((hash) => /^[a-f0-9]{64}$/.test(hash)))) &&
    /^[a-f0-9]{64}$/.test(asset.hash) &&
    ['P0', 'P1', 'P2'].includes(asset.priority) &&
    typeof asset.source === 'string' &&
    typeof asset.type === 'string'
  );
}

// A stalled manifest can otherwise keep every tab waiting on the writer lock.
// Retain the total deadline as well as the idle limit between chunks.
async function liveManifest() {
  const request = new AbortController();
  // Keep the native deadline. A worker timer delayed the first request
  // after an idle interval by about a second in WebKit.
  const deadline = AbortSignal.timeout(15000);
  const abort = () => request.abort();
  deadline.addEventListener('abort', abort);
  try {
    const response = await withIdleLimit(
      authenticated(ROOT + 'manifest.json', request.signal),
    );
    if (!response) {
      request.abort();
      throw connectionError(request.signal.reason);
    }
    const text = await readPage(response).catch((error) => {
      throw connectionError(error);
    });
    return JSON.parse(text);
  } finally {
    deadline.removeEventListener('abort', abort);
  }
}

export async function manifest(command) {
  // One use only, for the first read of a freshly authorized frame. A
  // manual refresh, preload or prune must see the latest deployment.
  const initial = globalThis.document?.getElementById('initial-manifest');
  initial?.remove();
  const data =
    initial && command === 'status'
      ? JSON.parse(initial.textContent)
      : await liveManifest();
  if (
    data.schema !== 1 ||
    !/^[a-f0-9]{64}$/.test(data.version) ||
    !Array.isArray(data.assets) ||
    !data.assets.every(validAsset) ||
    !data.policy ||
    !(data.policy.maxAssetBytes > 0) ||
    !(data.policy.maxPreloadBytes > 0)
  ) {
    throw new Error('Unavailable manifest.');
  }
  return data;
}

async function state(meta) {
  const stored = await meta.match(STATE);
  return stored ? stored.json() : { releases: [], history: [] };
}

async function storedSize(cache, key) {
  const item = await cache.match(key);
  if (!item) return NaN;
  // A metadata-only match can pin deleted files until the next garbage collection.
  void item.body?.cancel().catch(() => {});
  return Number(item.headers.get('content-length'));
}

async function list(cache, verified) {
  const entries = await cache.keys();
  const objects = new Map();
  await Promise.all(
    entries
      .filter((entry) => !songPath(new URL(entry.url).pathname))
      .map(async (entry) => {
        // A successful hash check or put already established the exact size.
        // Still enumerate keys to catch eviction and measure older releases.
        if (verified?.has(entry.url)) {
          objects.set(entry.url, verified.get(entry.url));
          return;
        }
        const bytes = await storedSize(cache, entry);
        if (Number.isFinite(bytes)) objects.set(entry.url, bytes);
      }),
  );
  return objects;
}

export function chooseAssets(data, group) {
  let total = 0;
  return data.assets.filter((asset) => {
    if (
      songPath(asset.source) ||
      videoAsset(asset.source, asset.type) ||
      videoAsset(asset.url, asset.type)
    )
      return false;
    if (group === ALL_ASSETS) return true;
    if (asset.bytes > data.policy.maxAssetBytes) return false;
    if (asset.priority === 'P2') return group && asset.group === group;
    if (asset.priority === 'P1' && total + asset.bytes > data.policy.maxPreloadBytes)
      return false;
    total += asset.bytes;
    return true;
  });
}

export function retainedReleases(releases, now) {
  return releases
    .sort((a, b) => b.at - a.at)
    .filter((release, index) => index < 3 || release.at >= now - week);
}

function record(data, now, group) {
  return {
    version: data.version,
    at: now,
    paths: data.assets.map(assetURL),
    hashes: Object.fromEntries(data.assets.map((asset) => [asset.source, asset.hash])),
    group,
  };
}

export async function inventory(data, cache, history, sizes) {
  return summarize(data, await list(cache, sizes), history);
}

function summarize(data, before, history) {
  const targets = chooseAssets(data, ALL_ASSETS);
  return {
    missing: targets.reduce(
      (n, item) => n + (before.get(assetURL(item)) === item.bytes ? 0 : item.bytes),
      0,
    ),
    count: before.size,
    bytes: [...before.values()].reduce((sum, bytes) => sum + bytes, 0),
    ready: targets.filter((asset) => before.get(assetURL(asset)) === asset.bytes).length,
    total: targets.length,
    groups: [
      ...new Set(
        data.assets
          .filter((asset) => asset.priority === 'P2' && asset.group)
          .map((asset) => asset.group),
      ),
    ],
    build: data.build,
    history,
    types: targets.reduce((bytes, item) => {
      const group = item.type.split('/')[0];
      bytes[group] = (bytes[group] ?? 0) + item.bytes;
      return bytes;
    }, {}),
  };
}

// Occupied slots finish after a failure, but no new downloads are started.
export async function runQueue(items, limit, visit) {
  const pending = items.values();
  let stopped = false;
  async function consume() {
    while (!stopped) {
      const next = pending.next();
      if (next.done) return;
      if ((await visit(next.value)) === false) stopped = true;
    }
  }
  await Promise.all(Array.from({ length: limit }, consume));
}

export async function operate(
  command,
  group,
  progress = () => {},
  download = () => {},
  jobId,
  measure = false,
  prepared,
) {
  const [cache, meta] = await Promise.all([caches.open(CACHE), caches.open(META)]);
  if (command === 'status') {
    const [data, previous, entries] = await Promise.all([
      manifest(command),
      state(meta),
      list(cache),
    ]);
    return summarize(data, entries, previous.history);
  }
  if (!['preload', 'prune'].includes(command)) throw new Error('Unknown operation.');

  const sync = async (early) => {
    const read = early
      ? early.then((data) => data ?? manifest(command))
      : manifest(command);
    const [current, previous, keys] = await Promise.all([read, state(meta), cache.keys()]);
    // History tracks the last verified deployment, including rollbacks.
    // Retention sorts releases by first appearance, not activation order.
    const lastVersion = previous.history[0]?.version ?? previous.releases[0]?.version;
    let data =
      early && lastVersion && lastVersion !== current.version
        ? await manifest(command)
        : current;
    // The worker may have finished while no tab was observing it.
    const finished =
      jobId &&
      previous.history.find(
        (row) =>
          row.jobId === jobId &&
          row.version === data.version &&
          !row.failed &&
          !row.blocked,
      );
    if (finished) {
      const snapshot = await inventory(data, cache, previous.history);
      if (snapshot.ready === snapshot.total) return { ...snapshot, report: finished };
    }
    // Only discarded entries need size lookups. The required assets are
    // already read once during integrity checking.
    const before = new Set(keys.map((request) => request.url));
    const legacy = null;
    const now = Date.now();
    const report = {
      at: now,
      command,
      added: 0,
      changed: 0,
      reused: 0,
      removed: 0,
      released: 0,
      downloaded: 0,
      failed: 0,
      elapsed: 0,
    };
    const audit =
      measure && jobId
        ? (report.audit = {
            ...(await checkpoint(meta, ROOT + 'measurement', jobId)),
            responses: 0,
            external: 0,
            restored: 0,
            restoredExternal: 0,
          })
        : null;
    const verified = new Map();
    let received = 0;
    let lastSample = performance.now();
    function reportBytes(bytes = 0) {
      received += bytes;
      const now = performance.now();
      if (received && (!bytes || now - lastSample >= 60)) {
        download(received);
        received = 0;
        lastSample = now;
      }
    }
    progress(0);
    async function fill(targets) {
      // Size the actual transfer after validating local copies. A retry never
      // adds the same byte twice and a release change extends the same plan.
      // Overlap small local reads and hashes. Preserve priority order for
      // missing downloads. Bound local block reads independently of network slots.
      const unchecked = targets.filter(
        (asset) => verified.get(assetURL(asset)) !== asset.hash,
      );
      const previouslySaved = report.downloaded;
      const verify = async (asset) => {
        if (await reuseTarget(assetURL(asset), asset, cache, legacy, before, report))
          verified.set(assetURL(asset), asset.hash);
      };
      const existing =
        audit && !audit.resume
          ? []
          : legacy
            ? unchecked
            : unchecked.filter((asset) => before.has(assetURL(asset)));
      const small = 1024 * 1024;
      const bulk = jobId && targets.length >= 50;

      // Up to twelve small scripts stay below half of the 24 MiB budget.
      // Larger files share the scheduler's byte and concurrency limits.
      await runQueue(
        existing.filter((asset) => asset.bytes <= small),
        bulk ? 12 : 3,
        verify,
      );
      const media = existing
        .filter((asset) => asset.bytes > small)
        .sort((a, b) => b.bytes - a.bytes);
      await drain(media, bulk ? 3 : 1, verify);
      const pending = unchecked.filter(
        (asset) => verified.get(assetURL(asset)) !== asset.hash,
      );
      report.planned = report.downloaded + pending.reduce((n, item) => n + item.bytes, 0);
      const notify = () =>
        progress(
          report.planned
            ? Math.min(99, Math.floor((report.downloaded * 100) / report.planned))
            : 0,
          report.planned,
        );
      notify();
      if (report.downloaded > previouslySaved)
        reportBytes(report.downloaded - previouslySaved);
      let cursor = 0;
      const store = async (asset, file) => {
        if (report.blocked) return false;
        const url = assetURL(asset);
        try {
          if (file) {
            await cache.put(url, file);
            reportBytes(asset.bytes);
          } else {
            const next = ordered
              .slice(cursor, cursor + 11)
              .filter((a) => !a.members)
              .map((a) => ({ path: new URL(assetURL(a)).pathname, range: '' }));
            await saveAsset(cache, url, asset, reportBytes, next, audit);
          }
          verified.set(url, asset.hash);
          const last = previous.releases[0]?.hashes[asset.source];
          if (last && last !== asset.hash) report.changed++;
          else report.added++;
          report.downloaded += asset.bytes;
        } catch (error) {
          report.reason =
            error.reason ||
            (error instanceof TypeError || error.name === 'TimeoutError'
              ? 'connection'
              : 'resource');
          // Only session loss and storage exhaustion affect the whole site.
          if (error instanceof AccessError || error.name === 'QuotaExceededError') {
            report.blocked = error instanceof AccessError ? 'login' : 'quota';
            return false;
          }
        }
        notify();
      };
      const connection = navigator.connection;
      const slow =
        connection?.saveData || ['slow-2g', '2g'].includes(connection?.effectiveType);
      const medium = connection?.effectiveType === '3g';
      // Scale with outstanding work, not the original catalog. Cap the
      // ordinary queue at twelve requests and 24 MiB in flight.
      const batch = Math.min(12, Math.max(6, Math.ceil(pending.length / 24)));
      // A partial update often has only a few small, unrelated misses.
      // Let them share a wave without raising the limit for media or slow links.
      const lightRepair =
        pending.length > 2 && pending.every((item) => item.bytes <= small);
      const repairSlots = lightRepair ? Math.min(6, pending.length) : 2;
      const normal = bulk ? batch : jobId ? repairSlots : 3;
      const constrained = bulk ? 2 : 1;
      const parallel = slow ? 1 : medium ? constrained : normal;
      const queue = jobId && !slow ? batches(data, pending) : pending;
      const ordered = parallel > 3 ? planTransfers(queue) : queue;
      const visit = (item, retryMembers) => {
        cursor++;
        return storeBatch(
          item,
          store,
          () => {
            report.blocked = 'login';
            return false;
          },
          audit,
          retryMembers,
        );
      };
      await drain(ordered, parallel, visit);
      reportBytes();
    }

    if (command === 'preload') {
      let targets = chooseAssets(data, group);
      await fill(targets);
      // A short, entirely local verification has already read the live manifest
      // under the site lock. Recheck after any network fill or slow scan.
      const warm =
        jobId &&
        !audit &&
        !report.failed &&
        report.reused === targets.length &&
        report.downloaded === 0 &&
        Date.now() - now < 500;
      if (group === ALL_ASSETS && !report.blocked && !warm) {
        const latest = await manifest(command);
        if (latest.version !== data.version) {
          // Catch up once. Continuous publishing must not cause an endless loop.
          data = latest;
          targets = chooseAssets(data, group);
          await fill(targets);
          if (!report.blocked && (await manifest(command)).version !== data.version) {
            report.blocked = 'release';
          }
        }
      }
      const present = new Set((await cache.keys()).map((request) => request.url));
      report.total = targets.length;
      report.ready = targets.filter((asset) => {
        const url = assetURL(asset);
        return verified.get(url) === asset.hash && present.has(url);
      }).length;
      report.failed = report.total - report.ready;
    }
    let releases = previous.releases;
    if (!report.failed && !report.blocked) {
      const inspected = record(data, now, group);
      const currentRelease = previous.releases.find(
        (entry) => entry.version === data.version,
      );
      if (command === 'preload')
        releases = [
          { ...inspected, at: currentRelease?.at ?? now },
          ...releases.filter((entry) => entry.version !== data.version),
        ];
      releases = retainedReleases(releases, now);
      const keep = new Set([
        ...inspected.paths,
        ...releases.flatMap((release) => release.paths),
      ]);
      for (const url of before) {
        if (keep.has(url) || songPath(new URL(url).pathname)) continue;
        const bytes = (await storedSize(cache, url)) || 0;
        if (await cache.delete(url)) {
          report.removed++;
          report.released += bytes;
        }
      }
    }
    if (jobId) Object.assign(report, { jobId, version: data.version });
    report.elapsed = Date.now() - now;
    const history = [report, ...previous.history].slice(0, 8);
    await meta.put(STATE, Response.json({ releases, history }));
    if (!report.failed && !report.blocked) progress(100);
    const sizes = new Map();
    for (const asset of data.assets) {
      const url = assetURL(asset);
      if (verified.get(url) === asset.hash) sizes.set(url, asset.bytes);
    }
    // Only the worker's private caller receives the post-fill live manifest.
    // Never include it in progress, history, or the management bridge.
    const snapshot = { ...(await inventory(data, cache, history, sizes)), report };
    if (jobId && report.downloaded && !report.failed && !report.blocked)
      snapshot.filled = data;
    return snapshot;
  };
  if (!navigator.locks) throw new Error('Web Locks unavailable.');
  if (prepared) {
    // A queued writer can cross a deployment. Discard the speculative
    // read on contention and fetch again inside the normal lock.
    const result = await navigator.locks.request(
      CACHE,
      { ifAvailable: true },
      (lock) => lock && sync(prepared()),
    );
    if (result) return result;
  }
  return navigator.locks.request(CACHE, () => sync());
}

// Worker and embedded fallback must agree on retry causes and progress.
export async function runPreload(task, emit, worker, prepared) {
  let bytes = 0,
    planned;
  try {
    const snapshot = await operate(
      'preload',
      ALL_ASSETS,
      (_, total) => {
        if (total !== undefined && planned !== total) {
          planned = total;
          emit({ bytes, planned });
        }
      },
      (size) => {
        bytes += size;
        emit({ bytes, planned });
      },
      task.id,
      task.measure === true,
      prepared,
    );
    const { report, count, ready, total, build, missing } = snapshot;
    const result = { report, count, ready, total, build, missing, bytes: snapshot.bytes };
    if (worker) result.worker = worker;
    emit({
      done: true,
      failed: Boolean(report.blocked || report.failed || ready !== total),
      bytes: report.downloaded,
      planned: report.planned ?? report.downloaded,
      result,
    });
    if (ready === total) return snapshot.filled;
  } catch (error) {
    const reason =
      error instanceof AccessError
        ? 'login'
        : error.name === 'QuotaExceededError'
          ? 'quota'
          : (error.reason ?? 'storage');
    emit({ failed: true, done: true, reason });
  }
}
