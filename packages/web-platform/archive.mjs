import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { assetCacheRoot, lockAssetCache, readBlob, readManifest } from './cache.mjs';
import { filesFor, retainedReleases } from './releases.mjs';

const directories = ['builds', 'releases', 'blobs'];
async function entries(path) {
  return readdir(path, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function verify(root) {
  const blobs = new Set();
  async function collect(files) {
    for (const { hash } of files) {
      if (!blobs.has(hash) && !(await readBlob(root, hash)))
        throw new Error('Missing or corrupt archived blob ' + hash);
      blobs.add(hash);
    }
  }
  // Old deployment manifests may reference objects already collected by retention GC.
  // Include only manifests that are part of the current retained window.
  const builds = join(root, 'builds');
  for (const entry of await entries(builds)) {
    if (!entry.isFile() || !entry.name.endsWith('.json'))
      throw new Error('Unexpected build manifest ' + entry.name);
    await collect(
      filesFor(await readManifest(join(builds, entry.name)), entry.name.slice(0, -5)),
    );
  }
  for (const entry of await entries(join(root, 'releases'))) {
    if (!entry.isDirectory()) throw new Error('Unexpected release directory ' + entry.name);
    for (const release of await retainedReleases(root, entry.name))
      await collect(release.files);
  }
  if (!blobs.size) throw new Error('Archive has no build or retained-release assets');
  return blobs.size;
}

export async function transferCache(action, directory) {
  const active = assetCacheRoot();
  const copy = resolve(directory);
  if (copy === active || copy.startsWith(active + sep) || active.startsWith(copy + sep)) {
    throw new Error('The archive and active cache must occupy separate directories');
  }
  if (action === 'verify') return verify(copy);
  if (!['export', 'restore'].includes(action))
    throw new Error('Use export, verify or restore');
  const [source, target] = action === 'export' ? [active, copy] : [copy, active];
  const unlock = action === 'export' ? await lockAssetCache(source) : async () => {};
  const staging = join(
    dirname(target),
    '.' + basename(target) + '.partial-' + crypto.randomUUID(),
  );
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await mkdir(staging, { mode: 0o700 });
    for (const folder of directories) {
      await cp(join(source, folder), join(staging, folder), {
        recursive: true,
        errorOnExist: true,
        filter: async (path) => {
          const stat = await lstat(path).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (stat?.isSymbolicLink()) throw new Error('Symlinks cannot be archived');
          return Boolean(stat);
        },
      });
    }
    const verified = await verify(staging);
    await rename(staging, target);
    return verified;
  } finally {
    try {
      await rm(staging, { recursive: true, force: true });
    } finally {
      await unlock();
    }
  }
}
