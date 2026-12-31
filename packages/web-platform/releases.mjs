import { mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { atomicWrite, digest, readBlob, readManifest } from './cache.mjs';

const grace = 7 * 24 * 60 * 60 * 1000;
const versionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fullHash = /^[a-f0-9]{64}$/;

async function entries(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function filesFor(manifest, site) {
  if (manifest?.site !== site || !manifest.files || Array.isArray(manifest.files)) {
    throw new Error('Invalid asset manifest for ' + site);
  }
  for (const [source, file] of Object.entries(manifest.files)) {
    const suffix = posix.extname(source);
    if (
      !source.startsWith('/') ||
      posix.normalize(source) !== source ||
      /[\\?#]/.test(source) ||
      !suffix ||
      !fullHash.test(file?.hash) ||
      file.alias !== source.slice(0, -suffix.length) + '.' + file.hash.slice(0, 16) + suffix
    ) {
      throw new Error('Invalid published asset path: ' + source);
    }
  }
  return Object.values(manifest.files);
}

export async function retainedReleases(root, site, now = Date.now()) {
  const folder = join(root, 'releases', site);
  const records = [];
  for (const entry of await entries(folder)) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith('.json') ||
      !versionPattern.test(entry.name.slice(0, -5))
    )
      continue;
    const record = await readManifest(join(folder, entry.name));
    if (
      record?.version + '.json' !== entry.name ||
      !Number.isSafeInteger(record.publishedAt)
    ) {
      throw new Error('Invalid published release manifest: ' + entry.name);
    }
    records.push({ timestamp: record.publishedAt, files: filesFor(record, site) });
  }
  records.sort((a, b) => b.timestamp - a.timestamp);
  return records.filter((record, i) => i < 3 || record.timestamp >= now - grace);
}

export async function retainPublishedAssets(
  root,
  site,
  output,
  current,
  now = Date.now(),
  retired = [],
  retiredPaths = [],
) {
  const known = new Map(Object.values(current).map((file) => [file.alias, file.hash]));
  let retained = 0;
  for (const release of await retainedReleases(root, site, now)) {
    for (const { alias, hash } of release.files) {
      const source = alias.replace(/\.[a-f0-9]{16}(?=\.[^./]+$)/, '');
      if (
        retired.includes(alias) ||
        retiredPaths.some((path) =>
          path.endsWith('/') ? source.startsWith(path) : source === path,
        )
      )
        continue;
      if (known.has(alias)) {
        if (known.get(alias) !== hash)
          throw new Error('Conflicting published asset: ' + alias);
        continue;
      }
      const data = await readBlob(root, hash);
      if (!data) throw new Error('Restore the cache for the published asset: ' + alias);
      const destination = join(output, alias);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, data, { flag: 'wx' });
      known.set(alias, hash);
      retained++;
    }
  }
  return retained;
}

export async function recordPublishedAssets(
  root,
  site,
  version,
  commit,
  output,
  now = Date.now(),
) {
  if (!versionPattern.test(version) || !/^[a-f0-9]{40}$/.test(commit))
    throw new Error('A deployment UUID and exact source commit are required');
  const target = join(root, 'releases', site, version + '.json');
  const previous = await readManifest(target);
  if (previous) {
    if (previous.commit !== commit)
      throw new Error('Deployment is already recorded for another commit');
    return filesFor(previous, site).length;
  }
  const manifest = await readManifest(join(root, 'builds', site + '.json'));
  const files = filesFor(manifest, site);
  for (const file of files) {
    if (
      digest(await readFile(join(output, file.alias))) !== file.hash ||
      !(await readBlob(root, file.hash))
    ) {
      throw new Error('Published build and local cache differ: ' + file.alias);
    }
  }
  await atomicWrite(
    target,
    JSON.stringify({ ...manifest, version, commit, publishedAt: now }) + '\n',
  );
  return files.length;
}

export async function pruneUnreferencedAssets(root, apply, now = Date.now()) {
  const used = new Set();
  for (const site of await entries(join(root, 'releases'))) {
    if (!site.isDirectory()) continue;
    for (const release of await retainedReleases(root, site.name, now)) {
      for (const file of release.files) used.add(file.hash);
    }
  }
  for (const entry of await entries(join(root, 'builds'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const manifest = await readManifest(join(root, 'builds', entry.name));
    for (const file of filesFor(manifest, entry.name.slice(0, -5))) used.add(file.hash);
  }
  const folder = join(root, 'blobs');
  const obsolete = [];
  for (const entry of await entries(folder)) {
    if (!entry.isFile() || !fullHash.test(entry.name) || used.has(entry.name)) continue;
    const path = join(folder, entry.name);
    const info = await stat(path);
    if (info.mtimeMs >= now - grace) continue;
    obsolete.push({ path, bytes: info.size });
    if (apply) await rm(path);
  }
  return {
    count: obsolete.length,
    bytes: obsolete.reduce((sum, file) => sum + file.bytes, 0),
    applied: apply,
  };
}
