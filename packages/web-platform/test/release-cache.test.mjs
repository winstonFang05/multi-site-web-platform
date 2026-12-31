import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { lockAssetCache, readManifest } from '../cache.mjs';
import { outputId } from '../checked-output.mjs';
import {
  collectAfterRelease,
  recoverRelease,
  saveReleaseIndex,
  withReleaseCache,
} from '../deployment/release-cache.mjs';
import { recordPublishedAssets, retainPublishedAssets } from '../releases.mjs';

const version = 'a0000000-0000-4000-8000-000000000001';
const commit = 'a'.repeat(40);
const site = 'example';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'release-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cache');
  const output = join(root, 'A', site, '.site-build');
  for (const name of ['A', 'B']) {
    const project = join(root, name, site);
    await mkdir(join(project, 'src'), { recursive: true });
    await writeFile(
      join(project, 'site.config.mjs'),
      'export default {adapter:"directory",access:"private-origin",url:"https://example.invalid/"}',
    );
    await writeFile(
      join(project, 'src/index.html'),
      '<html><head><script src="game.js"></script></head></html>',
    );
    await writeFile(join(project, 'src/game.js'), 'console.log("shared")');
  }
  await writeFile(join(root, 'A', site, 'src/regional.js'), 'console.log("worker")');
  async function build(name, scope = cache) {
    const module = new URL('../build.mjs', import.meta.url).href;
    const code = `import { buildSite } from '${module}';
      console.log(JSON.stringify((await buildSite('example', process.argv[1])).stats))`;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', code, join(root, name)],
      { env: { ...process.env, DEMO_BUILD_CACHE: scope } },
    );
    return JSON.parse(stdout);
  }
  const index = join(cache, 'builds', site + '.json');
  const record = join(cache, 'releases', site, version + '.json');
  return { root, cache, output, build, index, record };
}

test('a concurrent subset build cannot silently drop a worker from the release', async (t) => {
  const { cache, output, build, index, record } = await fixture(t);
  await build('B');
  const baseline = await readFile(index);
  await withReleaseCache(cache, site, async (scope) => {
    const [a] = await Promise.all([build('A', scope), build('B')]);
    assert.equal(a.reused, 1);
    await build('B');
    assert.deepEqual(await readFile(index), baseline);
    assert.equal(await recordPublishedAssets(scope, site, version, commit, output), 2);
    assert.equal((await collectAfterRelease(cache)).deferred, 'busy');
  });
  assert.equal((await collectAfterRelease(cache)).applied, true);
  assert.deepEqual(Object.keys((await readManifest(record)).files).sort(), [
    '/game.js',
    '/regional.js',
  ]);
  assert.equal((await build('B')).retained, 1);
});

test('interrupted upload recovery binds the exact revision and files, never the latest shared index', async (t) => {
  const { root, cache, output, build, index, record } = await fixture(t);
  await assert.rejects(
    withReleaseCache(cache, site, async (scope) => {
      await build('A', scope);
      await saveReleaseIndex(
        scope,
        site,
        output,
        commit,
        await outputId(site, commit, output),
      );
      throw Error('interrupted');
    }),
    /interrupted/,
  );
  assert.equal(
    (await readdir(cache)).some((name) => name.startsWith('.publish-')),
    false,
  );
  assert.equal(await readManifest(record), null);
  await writeFile(join(root, 'B', site, 'src/game.js'), 'console.log("new")');
  await build('B');
  const other = await readFile(index);
  const recover = (sha = commit) => recoverRelease(cache, site, version, sha, output);
  await assert.rejects(recover('b'.repeat(40)), /stale/);
  const page = join(output, 'index.html');
  const html = await readFile(page);
  await writeFile(page, 'changed');
  await assert.rejects(recover(), /stale/);
  await writeFile(page, html);
  const receipt = output + '-release.json';
  const original = await readFile(receipt);
  const subset = JSON.parse(original);
  delete subset.files['/regional.js'];
  await writeFile(receipt, JSON.stringify(subset));
  await assert.rejects(recover(), /stale/);
  await writeFile(receipt, original);
  assert.equal(await recover(), 2);
  await rm(receipt);
  assert.equal(await recover(), 2);
  await assert.rejects(recover('b'.repeat(40)), /another commit/);
  assert.deepEqual(await readFile(index), other);
  assert.equal((await readManifest(record)).commit, commit);
});

test('a release coexists with same-site development and other releases, while excluding duplicate publication', async (t) => {
  const { cache } = await fixture(t);
  const unlock = await lockAssetCache(cache, site);
  try {
    await withReleaseCache(cache, site, async () => {
      await assert.rejects(
        withReleaseCache(cache, site, () => assert.fail()),
        /busy/,
      );
      await withReleaseCache(cache, 'another', () => {});
    });
    assert.equal((await collectAfterRelease(cache)).deferred, 'busy');
  } finally {
    await unlock();
  }
  assert.equal((await collectAfterRelease(cache)).applied, true);
});

test('retired courses stay out of new releases without losing unrelated rollback assets', async (t) => {
  const { root, cache, output, build } = await fixture(t);
  const folder = join(root, 'A', site, 'src', 'old');
  await mkdir(folder);
  await writeFile(join(folder, 'chapter.js'), 'console.log("chapter")');
  await build('A');
  await recordPublishedAssets(cache, site, version, commit, output);
  const next = join(root, 'next');
  const count = await retainPublishedAssets(
    cache,
    site,
    next,
    {},
    Date.now(),
    [],
    ['/old/', '/regional.js'],
  );
  assert.equal(count, 1);
  assert.match((await readdir(next))[0], /^game\.[a-f0-9]{16}\.js$/);
});
