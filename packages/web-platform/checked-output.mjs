import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from './cache.mjs';
import { outputDirectory } from './config.mjs';

// Bind Wrangler's nested build to the exact files exercised by the release gate.
export async function outputId(site, commit, root = outputDirectory(site)) {
  if (!/^[a-z][a-z0-9-]*$/.test(site) || !/^[a-f0-9]{40}$/.test(commit))
    throw Error('Invalid release identity');
  if (!(await lstat(root)).isDirectory()) throw Error('Expected a build directory');
  const files = [];
  async function visit(dir) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push([path, digest(await readFile(join(root, path)))]);
      else throw Error('Unsupported build entry: ' + path);
    }
  }
  await visit('');
  if (!files.some(([path]) => path === 'index.html')) throw Error('Missing site entry');
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return digest(JSON.stringify([site, commit, files]));
}
