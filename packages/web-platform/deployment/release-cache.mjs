import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  atomicWrite,
  digest,
  lockAssetCache,
  readManifest,
  readOptional,
} from '../cache.mjs';
import { outputId } from '../checked-output.mjs';
import { filesFor, pruneUnreferencedAssets, recordPublishedAssets } from '../releases.mjs';

// Share immutable objects and confirmed releases only. The check subprocess
// owns its build index, reports and build locks, including while awaiting merge.
export async function withReleaseCache(root, site, publish) {
  if (!/^[a-z][a-z0-9-]*$/.test(site)) throw Error('Invalid release site');
  const unlock = await lockAssetCache(root, 'publish-' + site);
  let scope;
  try {
    scope = await mkdtemp(join(root, '.publish-' + site + '-'));
    for (const name of ['blobs', 'releases']) {
      await mkdir(join(root, name), { recursive: true, mode: 0o700 });
      await symlink(join(root, name), join(scope, name), 'dir');
    }
    const index = join('builds', site + '.json');
    const previous = await readOptional(join(root, index));
    if (previous) await atomicWrite(join(scope, index), previous);
    return await publish(scope);
  } finally {
    try {
      if (scope) await rm(scope, { recursive: true, force: true });
    } finally {
      await unlock();
    }
  }
}

// Another build or release still pins objects. Let the next idle run collect
// them instead of failing an already verified deployment.
export async function collectAfterRelease(root) {
  let unlock;
  try {
    unlock = await lockAssetCache(root);
  } catch (error) {
    if (error.cause?.errcode === 5) return { applied: false, deferred: 'busy' };
    throw error;
  }
  try {
    return await pruneUnreferencedAssets(root, true);
  } finally {
    await unlock();
  }
}

// A recovery command must use the checked output from this checkout, even
// when another checkout has since built the same site (including a subset).
export async function saveReleaseIndex(scope, site, output, commit, checked) {
  const manifest = await readManifest(join(scope, 'builds', site + '.json'));
  filesFor(manifest, site);
  const binding = digest(JSON.stringify([commit, checked, manifest.files]));
  await atomicWrite(
    output + '-release.json',
    JSON.stringify({ ...manifest, commit, checked, binding }),
  );
}

export async function recoverRelease(root, site, version, commit, output) {
  return withReleaseCache(root, site, async (scope) => {
    // An earlier release may already be recorded and have no local receipt.
    if (
      /^[a-f0-9-]{36}$/.test(version) &&
      (await readManifest(join(root, 'releases', site, version + '.json')))
    ) {
      return recordPublishedAssets(scope, site, version, commit, output);
    }
    const saved = await readManifest(output + '-release.json');
    if (
      saved?.commit !== commit ||
      saved.binding !== digest(JSON.stringify([commit, saved.checked, saved.files])) ||
      saved.checked !== (await outputId(site, commit, output))
    ) {
      throw Error('Missing or stale checked release index for ' + site);
    }
    filesFor(saved, site);
    await atomicWrite(
      join(scope, 'builds', site + '.json'),
      JSON.stringify({ schema: 1, site, files: saved.files }),
    );
    return recordPublishedAssets(scope, site, version, commit, output);
  });
}
