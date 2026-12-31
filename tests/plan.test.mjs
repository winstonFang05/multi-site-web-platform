import test from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '../packages/web-platform/deployment/plan.mjs';
import { renderNavigation, renderGroup } from '../packages/web-platform/navigation.mjs';
import { sitePath, siteNames, sourceOwner } from '../packages/web-platform/site-paths.mjs';
import { siteUrl } from '../packages/contracts/platform.mjs';
import groups from '../apps/homepage/navigation.json' with { type: 'json' };
import { readFile } from 'node:fs/promises';
import { parse } from 'parse5';

test('only transitive consumers of the sync store are selected', async () => {
  for (const file of [
    'packages/browser-core/sync.mjs',
    'packages/contracts/progress.mjs',
  ]) {
    assert.deepEqual(await plan([file]), { course: [file], piano: [file] });
  }
});
test('registry, worker, keyboard, shared styles and unknown changes conservatively fan out', async () => {
  const paths = [
    'infra/registry/folders.json',
    'packages/browser-core/keyboard.js',
    'packages/design-system/tokens.css',
    'packages/web-platform/browser-cache/runtime/integrity.mjs',
    'something-new.js',
  ];
  const result = await plan(paths);
  for (const name of siteNames) assert.deepEqual(result[name], paths.sort());
});
test('deleted files, navigation and documentation have different impacts', async () => {
  const removed = 'apps/courses/src/gone.js';
  const nav = 'apps/homepage/navigation.json';
  const paths = [removed, nav, removed, 'README.md', 'tests/plan.test.mjs'];
  assert.deepEqual(await plan(paths), { course: [removed], homepage: [nav] });
  assert.equal(sourceOwner(removed), 'course');
  assert.equal(sourceOwner('apps/courses/src-extra/fake.js'), undefined);
});
test('unregistered application names cannot invent paths or hosts', () => {
  for (const value of ['unknown', '../', 'constructor', '__proto__', '']) {
    assert.throws(() => sitePath(value));
    assert.throws(() => siteUrl(value));
  }
});
test('reordering navigation preserves destinations and reassigns shortcuts', async () => {
  const template = await readFile('apps/homepage/src/index.html', 'utf8');
  const apps = new Set(['piano', 'courses']);
  const html = renderNavigation(template, groups.toReversed(), apps);
  const links = [];
  function walk(node) {
    if (node.tagName === 'a' && node.attrs.some((a) => a.name === 'data-nav-id'))
      links.push(Object.fromEntries(node.attrs.map((a) => [a.name, a.value])));
    for (const child of node.childNodes ?? []) walk(child);
  }
  walk(parse(html));
  assert.equal(links[0]['data-nav-id'], 'piano');
  assert.equal(links[0]['aria-keyshortcuts'], '1');
  assert.equal(links[0].href, '{{piano}}enter');
  assert.throws(() => renderNavigation(template, groups.slice(1), apps));
  assert.throws(() => renderNavigation(template, groups, new Set()));
  assert.throws(() =>
    renderNavigation(
      template,
      groups.map((group) => ({ ...group, apps: ['piano'] })),
      apps,
    ),
  );
});
test('multiline attributes, reordered markup and literal markers in scripts', async () => {
  const apps = new Set(['piano']);
  const source = `<script>const s = '<a data-nav-id="x">'</script>
<a href="/a"
 data-nav-id='x' class="site"><strong
 class="title">old</strong></a>`;
  const config = [{ id: 'x', label: '<A & B>', apps: ['piano'] }];
  const result = renderNavigation(source, config, apps);
  assert.ok(result.includes('<strong class="title">&lt;A &amp; B&gt;</strong>'));
  assert.ok(result.includes('aria-keyshortcuts="1"'));
  assert.throws(() => renderNavigation(source + source, config, apps), /duplicate/);
  const slot = "  <template class='test'\n data-nav-slot='piano'> </template>";
  assert.equal(await renderGroup(slot, config, 'x', () => '$&'), '  $&');
  await assert.rejects(
    renderGroup(slot + slot, config, 'x', () => ''),
    /duplicate/,
  );
});
