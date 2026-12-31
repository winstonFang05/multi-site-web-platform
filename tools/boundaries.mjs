import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { workspace } from '../packages/web-platform/graph/workspace.mjs';
import { loadSite, repository, sourceFiles } from '../packages/web-platform/config.mjs';
import {
  siteNames,
  sitePath,
  navigationFile,
} from '../packages/web-platform/site-paths.mjs';
import { hosts, siteUrl } from '../packages/contracts/platform.mjs';
import { renderNavigation } from '../packages/web-platform/navigation.mjs';
import { consumers } from '../packages/web-platform/deployment/plan.mjs';

function imports(code) {
  const result = [];
  function collect(node) {
    if (!node.source) return;
    assert.equal(node.source.type, 'Literal', 'Imports must have a literal path');
    result.push(node.source.value);
  }
  simple(parse(code, { ecmaVersion: 'latest', sourceType: 'module' }), {
    ImportDeclaration: collect,
    ImportExpression: collect,
    ExportNamedDeclaration: collect,
    ExportAllDeclaration: collect,
  });
  return result;
}
function checkClient(path, code) {
  const root = path.split('/').slice(0, 3).join('/') + '/';
  for (const specifier of imports(code)) {
    if (workspace.has(specifier)) continue;
    assert.match(specifier, /^\.{1,2}\//, 'Unknown browser dependency ' + specifier);
    const target = relative(repository, resolve(repository, dirname(path), specifier));
    assert.ok(target.startsWith(root), path + ' crosses the app boundary');
  }
}
async function checkEntry(entry, allowed) {
  const { metafile } = await build({
    entryPoints: [entry],
    absWorkingDir: repository,
    bundle: true,
    write: false,
    metafile: true,
    platform: 'browser',
    format: 'esm',
  });
  for (const input of Object.keys(metafile.inputs)) {
    assert.ok(
      allowed.some((prefix) => input.startsWith(prefix)),
      entry + ' imports ' + input,
    );
  }
}
assert.deepEqual(siteNames, Object.keys(hosts).sort());
assert.equal(new Set(Object.values(hosts)).size, siteNames.length);
assert.deepEqual(
  (await readdir(join(repository, 'apps'))).filter((name) => !name.startsWith('.')).sort(),
  siteNames.map((name) => sitePath(name).split('/')[1]).sort(),
);
for (const name of siteNames) {
  const { url, config, directory } = await loadSite(name);
  assert.equal(url.href, siteUrl(name));
  assert.equal(config.access, name === 'homepage' ? 'public' : 'passkey');
  const files = await sourceFiles(name);
  assert.ok(files.some((item) => item.key === '/index.html'));
  const html = await readFile(join(directory, 'src/index.html'), 'utf8');
  if (config.directoryIndex) {
    const groups = JSON.parse(await readFile(join(repository, navigationFile)));
    const apps = siteNames
      .filter((key) => key !== name)
      .map((key) => sitePath(key).split('/')[1]);
    renderNavigation(html, groups, new Set(apps));
    assert.deepEqual(groups.flatMap((group) => group.apps).sort(), apps.sort());
  } else assert.match(html, /data-wf-home/);
  for (const { path } of files) {
    assert.match(path, /\.(?:css|m?js|html)$/);
    const code = await readFile(join(repository, path), 'utf8');
    assert.doesNotMatch(code, /https?:\/\//, 'App origins must come from the registry');
    if (/\.m?js$/.test(path)) checkClient(path, code);
  }
}
await checkEntry('packages/gateway/index.mjs', [
  'packages/gateway/',
  'packages/web-platform/http.mjs',
]);
await checkEntry('packages/web-platform/browser-cache/runtime/worker.mjs', [
  'packages/web-platform/browser-cache/runtime/',
]);
for (const file of workspace.values()) {
  await checkEntry(file, [
    'packages/contracts/progress.mjs',
    'packages/browser-core/',
    'packages/design-system/',
    'packages/web-platform/browser-cache/runtime/',
  ]);
}
const graph = await consumers();
assert.deepEqual([...graph.get('packages/design-system/tokens.css')].sort(), siteNames);
console.log(
  'Checked registry, navigation, app imports, Worker boundaries and ' +
    graph.size +
    ' build inputs.',
);
