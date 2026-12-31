// Produce a portable, offline demo release. The identity service and the
// gateway remain mandatory. Uploading site output to a static host is unsafe.
import {
  mkdir,
  readFile,
  writeFile,
  mkdtemp,
  rename,
  rm,
  cp,
  readdir,
  lstat,
} from 'node:fs/promises';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { siteNames, sitePath } from '../packages/web-platform/site-paths.mjs';
import { digest } from '../packages/web-platform/cache.mjs';
import { outputId } from '../packages/web-platform/checked-output.mjs';
import { git } from '../packages/web-platform/deployment/plan.mjs';

async function inventory(root) {
  const files = {};
  async function visit(dir) {
    for (const item of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(dir, item.name);
      const key = relative(root, path);
      if (item.isDirectory()) await visit(path);
      else if (!item.isFile()) throw Error('Unsupported release entry ' + key);
      else if (key !== 'receipt.json') files[key] = digest(await readFile(path));
    }
  }
  await visit(root);
  return files;
}

export async function verify(root, expectedCommit) {
  if (!/^[a-f0-9]{40}$/.test(expectedCommit)) throw Error('Missing release revision');
  if (!(await lstat(root)).isDirectory()) throw Error('Missing release directory');
  const receipt = JSON.parse(await readFile(join(root, 'receipt.json')));
  if (receipt.schema !== 1 || receipt.commit !== expectedCommit)
    throw Error('Unexpected commit');
  const files = await inventory(root);
  if (JSON.stringify(files) !== JSON.stringify(receipt.files))
    throw Error('File set or content changed');
  for (const site of siteNames) {
    const dir = join(root, sitePath(site), '.site-build');
    const actual = await outputId(site, expectedCommit, dir);
    if (receipt.sites[site] !== actual) throw Error('Build does not match ' + site);
  }
  return receipt;
}

export async function assemble(destination, commit) {
  const target = resolve(destination);
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), '.stage-'));
  try {
    const receipt = { schema: 1, commit, sites: {} };
    for (const site of siteNames) {
      const dir = sitePath(site);
      const output = join(dir, '.site-build');
      receipt.sites[site] = await outputId(site, commit, output);
      await cp(output, join(stage, output), { recursive: true });
      await cp(join(dir, 'site.config.mjs'), join(stage, dir, 'site.config.mjs'));
    }
    const entries = [
      'services',
      'infra/registry',
      'packages/gateway',
      'packages/contracts',
      'packages/web-platform/config.mjs',
      'packages/web-platform/http.mjs',
      'packages/web-platform/graph/resolver.mjs',
      'packages/web-platform/site-paths.mjs',
      'package.json',
      'package-lock.json',
    ];
    for (const path of entries)
      await cp(path, join(stage, path), {
        recursive: true,
        filter: (path) => !path.endsWith('.test.mjs'),
      });
    await writeFile(
      join(stage, 'RUN.md'),
      'Use Node 24. Run `npm ci --omit=dev --ignore-scripts` and then `node services/main.mjs`. Use localhost only.\n',
    );
    receipt.files = await inventory(stage);
    await writeFile(join(stage, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    await verify(stage, commit);
    await rename(stage, target);
    return receipt;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const commit = git('rev-parse', 'HEAD');
  if (git('status', '--porcelain'))
    throw Error('Commit all source changes before packaging');
  const dest = join('artifacts', 'release-' + commit);
  const receipt =
    process.argv[2] === 'verify'
      ? await verify(dest, commit)
      : await assemble(dest, commit);
  console.log('Verified', Object.keys(receipt.files).length, 'files in', dest);
}
