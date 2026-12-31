import { build as bundle } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { writePacks } from './packs.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { videoAsset } from './runtime/policy.mjs';
import { digest } from '../cache.mjs';
const MiB = 1024 * 1024;
const policy = { maxPreloadBytes: 16 * MiB, maxAssetBytes: 48 * MiB };
const media = /^(?:audio\/|application\/pdf$)/;
const unsafe = /^\/(?:api|auth|passkey|private|_demo|_browser-cache)(?:\/|$)/;
export function makeBrowserManifest(site, build) {
  const options = site.config.browserCache ?? {};
  const marked = new Set();
  function mark(path) {
    if (marked.has(path) || !build.files[path]) return;
    marked.add(path);
    for (const dependency of build.files[path].dependencies) {
      if (
        /^text\/(?:javascript|css)$|^font\/|^image\//.test(
          build.files[dependency]?.type ?? '',
        )
      )
        mark(dependency);
    }
  }
  for (const path of options.entryPages ?? ['/index.html']) mark(path);
  const assets = [];
  for (const [path, file] of Object.entries(build.files)) {
    if (
      !file.alias ||
      file.policy !== 'private-immutable' ||
      !file.type ||
      unsafe.test(path) ||
      videoAsset(path, file.type) ||
      (options.exclude ?? []).some((prefix) => path.startsWith(prefix))
    )
      continue;
    const priority =
      media.test(file.type) || file.bytes > 384 * 1024
        ? 'P2'
        : marked.has(path)
          ? 'P0'
          : 'P1';
    const group = Object.entries(options.mediaGroups ?? {}).find(([, prefix]) =>
      path.startsWith(prefix),
    )?.[0];
    assets.push({
      source: path,
      url: file.alias.split('/').map(encodeURIComponent).join('/'),
      hash: file.hash,
      bytes: file.bytes,
      type: file.type,
      priority,
      group: priority === 'P2' ? (group ?? 'Large assets') : undefined,
    });
  }
  assets.sort(
    (a, b) =>
      a.priority.localeCompare(b.priority) ||
      a.bytes - b.bytes ||
      a.source.localeCompare(b.source),
  );
  return {
    schema: 1,
    version: digest(JSON.stringify(assets)),
    assets,
    policy,
    build: { reused: build.stats.reused, rebuilt: build.stats.rebuilt },
  };
}
export async function externalEntries(assets, pages, read) {
  const code = new Map(
    assets
      .filter((asset) => /^text\/(javascript|css)$/.test(asset.type))
      .map((asset) => [asset.hash.slice(0, 16), asset]),
  );
  const used = new Set();
  async function visit(text) {
    const children = [];
    for (const [, hash] of text.matchAll(/\.([a-f0-9]{16})\.(?:[cm]?js|css)\b/g)) {
      if (!code.has(hash) || used.has(hash)) continue;
      used.add(hash);
      children.push(read(code.get(hash)).then(visit));
    }
    await Promise.all(children);
  }
  await Promise.all([...pages].map(visit));
  return assets.filter((asset) => {
    const hash = asset.hash.slice(0, 16);
    return !code.has(hash) || used.has(hash);
  });
}

export async function writeBrowserCache(site, output, build) {
  if (site.config.adapter === 'directory') return;
  const manifest = makeBrowserManifest(site, build);
  await bundle({
    entryPoints: [fileURLToPath(new URL('./runtime/worker.mjs', import.meta.url))],
    outfile: join(output, 'worker.js'),
    platform: 'browser',
    target: 'es2022',
    bundle: true,
    minify: true,
    define: {
      __RELEASE__: JSON.stringify(
        Object.fromEntries(manifest.assets.map((item) => [item.url, item])),
      ),
    },
  });
  await writePacks(output, manifest);
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest));
}
