import { sitePath, sourceOwner, navigationFile } from '../site-paths.mjs';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { repository, sourceFiles, loadSite } from '../config.mjs';
import { siteNames } from '../site-paths.mjs';
import { workspace } from '../graph/workspace.mjs';

export const git = (...args) =>
  execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trimEnd();
const files = (...args) =>
  git('-c', 'core.quotepath=false', ...args)
    .split('\0')
    .filter(Boolean);

export function changedFiles(base) {
  const head = git('rev-parse', 'HEAD');
  const start = base ?? head;
  const from = git('rev-parse', '--verify', '--end-of-options', start + '^{commit}');
  if (git('merge-base', from, head) !== from)
    throw new Error('Rebase onto the release baseline first');
  const changed = [
    ...new Set([
      ...files('diff', '--no-renames', '--name-only', '-z', from, '--'),
      ...files('ls-files', '--others', '--exclude-standard', '-z'),
    ]),
  ].sort();
  return { head, from, changed };
}

async function inputs(file, platform) {
  const { metafile } = await build({
    absWorkingDir: repository,
    bundle: true,
    write: false,
    metafile: true,
    entryPoints: Array.isArray(file) ? file : [file],
    outdir: '.',
    platform,
    format: 'esm',
    packages: 'external',
  });
  return new Set(Object.keys(metafile.inputs));
}

// Trace transitive imports through esbuild. The build engine also reads a few
// inputs as text, so keep these explicit instead of assuming they are imports.
export async function consumers() {
  const links = new Map();
  const add = (file, site) => {
    if (!links.has(file)) links.set(file, new Set());
    links.get(file).add(site);
  };
  const runtime = await inputs(
    'packages/web-platform/browser-cache/runtime/worker.mjs',
    'browser',
  );
  const globalFiles = new Set([
    ...runtime,
    'packages/browser-core/keyboard.js',
    'package-lock.json',
    'package.json',
  ]);
  for (const name of siteNames) {
    for (const file of globalFiles) add(file, name);
    add(sitePath(name) + '/site.config.mjs', name);
    const site = await loadSite(name);
    if (site.config.directoryIndex || site.config.navigation) add(navigationFile, name);
    for (const { path } of await sourceFiles(name)) {
      add(path, name);
      if (!/\.(?:html|css|m?js)$/.test(path)) continue;
      const text = await readFile(join(repository, path), 'utf8');
      for (const [specifier, file] of workspace) {
        if (!text.includes(specifier)) continue;
        for (const dep of await inputs(file, 'browser')) add(dep, name);
      }
    }
  }
  return links;
}

export async function plan(changed) {
  const links = await consumers();
  const targets = new Map();
  function add(name, file) {
    if (!targets.has(name)) targets.set(name, new Set());
    targets.get(name).add(file);
  }
  for (const file of changed) {
    if (
      file.endsWith('.md') ||
      file.includes('/test/') ||
      file.startsWith('tests/') ||
      file.endsWith('.test.mjs')
    )
      continue;
    const sites = links.get(file);
    if (sites) {
      for (const name of sites) add(name, file);
      continue;
    }
    // Deleted assets aren't present in the current import graph.
    const owner = sourceOwner(file);
    if (owner) add(owner, file);
    else for (const name of siteNames) add(name, file);
  }
  return Object.fromEntries(
    [...targets].sort().map(([name, files]) => [name, [...files].sort()]),
  );
}
