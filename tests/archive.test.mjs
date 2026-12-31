import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile, readFile, symlink, rename } from 'node:fs/promises';
import { transferCache } from '../packages/web-platform/archive.mjs';
import { blobPath, digest, lockAssetCache } from '../packages/web-platform/cache.mjs';
import {
  filesFor,
  pruneUnreferencedAssets,
  retainedReleases,
} from '../packages/web-platform/releases.mjs';
async function fixture(t) {
  const prior = process.env.DEMO_BUILD_CACHE;
  const dir = await mkdtemp(join(tmpdir(), 'archive-'));
  const root = join(dir, 'active');
  const backup = join(dir, 'backup');
  process.env.DEMO_BUILD_CACHE = root;
  t.after(async () => {
    if (prior === undefined) delete process.env.DEMO_BUILD_CACHE;
    else process.env.DEMO_BUILD_CACHE = prior;
    await rm(dir, { recursive: true, force: true });
  });
  for (const folder of ['builds', 'releases', 'blobs'])
    await mkdir(join(root, folder), { recursive: true });
  const content = 'console.log("hello")';
  const hash = digest(content);
  const alias = '/app.' + hash.slice(0, 16) + '.js';
  const manifest = { schema: 1, site: 'sample', files: { '/app.js': { hash, alias } } };
  await writeFile(blobPath(root, hash), content);
  await writeFile(join(root, 'builds/sample.json'), JSON.stringify(manifest));
  return { dir, root, backup, content, hash, manifest };
}

test('export and restore keep only immutable build data and verify digests', async (t) => {
  const { root, backup, hash, content, dir } = await fixture(t);
  await writeFile(join(root, 'scratch'), 'ignored');
  assert.equal(await transferCache('export', backup), 1);
  assert.equal(await transferCache('verify', backup), 1);
  await rename(root, join(dir, 'old'));
  assert.equal(await transferCache('restore', backup), 1);
  assert.equal(await readFile(blobPath(root, hash), 'utf8'), content);
  await assert.rejects(readFile(join(root, 'scratch')), { code: 'ENOENT' });
});
test('a corrupt archive is rejected without replacing the active store', async (t) => {
  const { root, backup, hash, content } = await fixture(t);
  await transferCache('export', backup);
  await writeFile(blobPath(backup, hash), 'damaged');
  await assert.rejects(transferCache('verify', backup), /corrupt/);
  await assert.rejects(transferCache('restore', backup), /corrupt/);
  assert.equal(await readFile(blobPath(root, hash), 'utf8'), content);
});
test('exports reject nested roots, symlinks and live build locks', async (t) => {
  const { root, backup, dir } = await fixture(t);
  await assert.rejects(transferCache('export', dir), /separate/);
  await assert.rejects(transferCache('export', join(root, 'archive')), /separate/);
  const unlock = await lockAssetCache(root, 'sample');
  try {
    await assert.rejects(transferCache('export', backup), /busy/);
  } finally {
    await unlock();
  }
  await symlink(root, join(root, 'blobs/link'));
  await assert.rejects(transferCache('export', backup), /Symlinks/);
});
test('release paths and aliases must match the declared content hash', async (t) => {
  const { manifest, hash } = await fixture(t);
  const value = manifest.files['/app.js'];
  for (const file of ['app.js', '/../app.js', '/a/../app.js', '/app?1.js', '/x.txt']) {
    assert.throws(() => filesFor({ ...manifest, files: { [file]: value } }, 'sample'));
  }
  assert.throws(() => filesFor(manifest, 'other'));
  assert.throws(() =>
    filesFor({ ...manifest, files: { '/app.js': { hash, alias: '/app.js' } } }, 'sample'),
  );
});
test('retention keeps the latest three releases and everything published in the grace window', async (t) => {
  const { manifest, root } = await fixture(t);
  const folder = join(root, 'releases/sample');
  await mkdir(folder);
  const now = Date.now();
  for (const age of [1, 8, 9, 10, 11]) {
    const version = crypto.randomUUID();
    const publishedAt = now - age * 86400000;
    await writeFile(
      join(folder, version + '.json'),
      JSON.stringify({ ...manifest, version, publishedAt }),
    );
  }
  const releases = await retainedReleases(root, 'sample', now);
  assert.deepEqual(
    releases.map((item) => (now - item.timestamp) / 86400000),
    [1, 8, 9],
  );
  const preview = await pruneUnreferencedAssets(root, false, now);
  assert.equal(preview.applied, false);
});
