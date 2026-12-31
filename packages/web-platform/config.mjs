import { siteNames, sitePath, sourceMounts } from './site-paths.mjs';
import { scanFiles } from './graph/resolver.mjs';

import { access, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repository = fileURLToPath(new URL('../../', import.meta.url));
const siteName = /^[a-z][a-z0-9-]*$/;
const adapters = new Set(['local', 'directory']);
export const outputDirectory = (name, root = repository) =>
  join(root, root === repository ? sitePath(name) : name, '.site-build');

export async function listSites(root = repository) {
  if (root === repository) return [...siteNames];
  const candidates = await readdir(root, { withFileTypes: true });
  const sites = [];
  for (const entry of candidates) {
    if (!entry.isDirectory() || !siteName.test(entry.name)) continue;
    const source = join(root, entry.name, 'src');
    try {
      await access(source);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    sites.push(entry.name);
  }
  return sites.sort();
}

export async function loadSite(name, root = repository) {
  if (!siteName.test(name ?? '')) throw new Error('Invalid website name');
  const directory = join(root, root === repository ? sitePath(name) : name);
  const configFile = join(directory, 'site.config.mjs');
  const configText = await readFile(configFile, 'utf8');
  const { default: config } = await import(pathToFileURL(configFile));
  if (
    !adapters.has(config.adapter) ||
    !['public', 'passkey', 'private-origin'].includes(config.access)
  ) {
    throw new Error(
      'Select a deployment adapter and authorization policy in ' + configFile,
    );
  }
  const url = new URL(config.url);
  if (
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', 'course.localhost', 'piano.localhost'].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith('/')
  ) {
    throw new Error('Use a canonical HTTPS entry URL for ' + name);
  }
  return { name, directory, url, config, configText };
}

export async function sourceFiles(name) {
  const files = new Map();
  function add(key, path) {
    if (files.has(key)) throw Error('Duplicate source for ' + name + ': ' + key);
    files.set(key, path);
  }
  const directory = sitePath(name) + '/src';
  for (const key of await scanFiles(join(repository, directory))) add(key, directory + key);
  for (const mount of sourceMounts(name)) {
    if (mount.file) add(mount.target, mount.file);
    else
      for (const key of await scanFiles(join(repository, mount.directory))) {
        add(mount.target + key, mount.directory + key);
      }
  }
  return [...files.keys()].sort().map((key) => ({ key, path: files.get(key) }));
}
