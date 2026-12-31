import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSite } from '../build.mjs';
import { blobPath } from '../cache.mjs';
import { listSites } from '../config.mjs';
import { recordPublishedAssets } from '../releases.mjs';

test('discovers new sites and assets, rewrites dependencies, and refuses broken builds', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'web-platform-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cache');
  process.env.DEMO_BUILD_CACHE = cache;
  const folder = join(root, 'example', 'src');
  await mkdir(join(folder, 'assets'), { recursive: true });
  await writeFile(
    join(root, 'example', 'site.config.mjs'),
    'export default { adapter:"directory", access:"private-origin", url:"https://example.invalid/" };',
  );
  await writeFile(
    join(folder, 'index.html'),
    '<html><head><title>Test</title><link rel="shortcut icon" href="old.ico"><link rel="apple-touch-icon" href="old.png"><link rel="stylesheet" href="assets/site.css"><script type="module" src="assets/main.js"></script></head>' +
      '<body><picture><source srcset="assets/new.webp 1x"><img src="assets/new.webp"></picture><img src="assets/new.webp"></body></html>',
  );
  await writeFile(join(folder, 'assets/site.css'), '.hero{background:url("./new.webp")}');
  await writeFile(
    join(folder, 'assets/main.js'),
    'import "./shared.js"; export function open() { return import("./new-feature.js") }',
  );
  await writeFile(join(folder, 'assets/shared.js'), 'export const shared = true;');
  await writeFile(join(folder, 'assets/new-feature.js'), 'export const feature = "v1";');
  await writeFile(join(folder, 'assets/new.webp'), 'fixture image bytes');
  assert.deepEqual(await listSites(root), ['example']);

  const first = await buildSite('example', root);
  const output = join(root, 'example', '.site-build');
  const file = (path) => readFile(join(output, path), 'utf8');
  const page = await file('/index.html');
  assert.match(page, /rel="icon" href="data:,"/);
  assert.doesNotMatch(page, /old\.(ico|png)/);
  assert.equal(first.stats.rebuilt, 5);
  const image = first.files['/assets/new.webp'];
  assert.match(image.alias, /\/new\.[a-f0-9]{16}\.webp$/);
  assert.equal(await readFile(blobPath(cache, image.hash), 'utf8'), 'fixture image bytes');
  assert.ok((await file('/index.html')).includes(image.alias.slice(1) + ' 1x'));
  assert.match(await file('/index.html'), /loading="lazy"/);
  const preload = (await file('/index.html')).match(/modulepreload[^>]*>/g);
  assert.equal(preload.length, 1);
  assert.match(preload[0], /shared/);
  assert.ok(
    (await file(first.files['/assets/site.css'].alias)).includes(
      image.alias.split('/').at(-1),
    ),
  );
  assert.equal((await buildSite('example', root)).stats.reused, 5);
  await recordPublishedAssets(
    cache,
    'example',
    'a0000000-0000-4000-8000-000000000001',
    'b'.repeat(40),
    output,
  );
  await writeFile(join(folder, 'assets/new-feature.js'), 'export const feature = "v2";');
  const second = await buildSite('example', root);
  assert.equal(second.stats.rebuilt, 2);
  assert.equal(second.stats.retained, 2);
  assert.equal(second.files['/assets/new.webp'].alias, image.alias);
  assert.match(await file(first.files['/assets/new-feature.js'].alias), /v1/);
  const last = await file('/index.html');
  await writeFile(
    join(folder, 'assets/site.css'),
    '.hero{background:url("./missing.webp")}',
  );
  await assert.rejects(buildSite('example', root), /missing resource.*missing.webp/);
  assert.equal(await file('/index.html'), last);
});

test('opted-in module preloads discover static children once and keep optional imports lazy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'module-preload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.DEMO_BUILD_CACHE;
  process.env.DEMO_BUILD_CACHE = join(root, 'cache');
  t.after(() => {
    if (previous === undefined) delete process.env.DEMO_BUILD_CACHE;
    else process.env.DEMO_BUILD_CACHE = previous;
  });
  const folder = join(root, 'example', 'src');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(root, 'example', 'site.config.mjs'),
    'export default {adapter:"directory",access:"private-origin",url:"https://example.invalid/"};',
  );
  await writeFile(
    join(folder, 'viewer.js'),
    'import "./core.js"; export const later = () => import("./extra.js");',
  );
  await writeFile(join(folder, 'core.js'), 'export const core = 1;');
  await writeFile(join(folder, 'extra.js'), 'export const extra = 1;');
  for (const [flag, count] of [
    ['', 1],
    ['data-preload-dependencies media="print"', 1],
    ['data-preload-dependencies', 2],
  ]) {
    await writeFile(
      join(folder, 'index.html'),
      '<html><head><link rel="modulepreload" href="./viewer.js" ' +
        flag +
        '></head><body></body></html>',
    );
    const { files } = await buildSite('example', root);
    const page = await readFile(join(root, 'example', '.site-build', 'index.html'), 'utf8');
    const hints = page.match(/<link rel="modulepreload"[^>]*>/g);
    assert.equal(hints.length, count);
    assert.ok(hints[0].includes(files['/viewer.js'].alias.slice(1)));
    if (count === 2) assert.ok(hints[1].includes(files['/core.js'].alias));
    assert.doesNotMatch(page, /extra\./);
  }
});
