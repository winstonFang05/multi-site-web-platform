import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const digest = (value) => createHash('sha256').update(value).digest('hex');
const sha256 = /^[a-f0-9]{64}$/;

export function assetCacheRoot() {
  return resolve(process.env.DEMO_BUILD_CACHE || '.cache');
}

// SQLite byte-range locks are released by the OS on exit, including SIGKILL.
// A build holds a shared GC barrier and one exclusive site lock. Maintenance
// holds an exclusive barrier; there is no stale PID check / unlink race.
export async function lockAssetCache(root, site) {
  if (site && !/^[a-z][a-z0-9-]*$/.test(site)) throw new Error('Invalid lock name');
  const dir = join(root, 'locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const handles = [];
  function acquire(name, exclusive) {
    const db = new DatabaseSync(join(dir, name + '.sqlite'));
    handles.push(db);
    db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
  }
  const owner = join(dir, (site ? 'site-' + site : 'maintenance') + '.json');
  function release() {
    while (handles.length) handles.pop().close();
  }
  try {
    acquire('barrier', !site);
    if (site) acquire('site-' + site, true);
    await atomicWrite(
      owner,
      JSON.stringify({ pid: process.pid, host: hostname(), acquired: Date.now() }),
    );
    return async () => {
      try {
        await rm(owner, { force: true });
      } finally {
        release();
      }
    };
  } catch (error) {
    release();
    if (error.errcode === 5)
      throw new Error('Asset cache busy: ' + (site ?? 'maintenance'), { cause: error });
    throw error;
  }
}

export async function atomicWrite(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staging, data, { mode: 0o600, flag: 'wx' });
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

export async function readOptional(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function readManifest(path) {
  const value = await readOptional(path);
  if (!value) return null;
  try {
    const manifest = JSON.parse(value);
    return manifest?.schema === 1 && typeof manifest.files === 'object' ? manifest : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function blobPath(root, contentHash) {
  if (!sha256.test(contentHash)) throw new Error('Invalid asset cache digest');
  return join(root, 'blobs', contentHash);
}

export async function readBlob(root, contentHash) {
  if (!sha256.test(contentHash)) return null;
  const bytes = await readOptional(blobPath(root, contentHash));
  return bytes && digest(bytes) === contentHash ? bytes : null;
}

export async function openAssetCache(site) {
  const root = assetCacheRoot();
  const path = join(root, 'builds', site + '.json');
  const previous = await readManifest(path);
  const files = {};
  return {
    root,
    files,
    previous: previous?.files ?? {},
    async resolve(source, inputHash, build) {
      const old = previous?.files?.[source];
      const oldBytes = old?.inputHash === inputHash ? await readBlob(root, old.hash) : null;
      const bytes = oldBytes ?? Buffer.from(await build());
      const hash = oldBytes ? old.hash : digest(bytes);
      if (!oldBytes && !(await readBlob(root, hash)))
        await atomicWrite(blobPath(root, hash), bytes);
      return { bytes, hash, reused: Boolean(oldBytes) };
    },
    async save() {
      await atomicWrite(path, JSON.stringify({ schema: 1, site, files }) + '\n');
    },
  };
}
