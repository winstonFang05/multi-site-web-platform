import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { repository } from '../config.mjs';

// Nothing under packages/ is public by default. Never translate arbitrary import paths into files.
export const workspace = new Map([
  ['@demo/design-system/fieldnotes', 'packages/design-system/fieldnotes.css'],
  ['@demo/browser-core/lesson', 'packages/browser-core/lesson.mjs'],
  ['@demo/browser-core/storage', 'packages/web-platform/browser-cache/runtime/storage.mjs'],
  ['@demo/browser-core/preload', 'packages/browser-core/preload.mjs'],
  ['@demo/browser-core/sync', 'packages/browser-core/sync.mjs'],
  ['@demo/design-system/tokens', 'packages/design-system/tokens.css'],
  ['@demo/design-system/layout', 'packages/design-system/layout.css'],
  ['@demo/design-system/header', 'packages/design-system/header.css'],
]);

async function compile(specifier, extension) {
  const file = workspace.get(specifier);
  if (!file?.endsWith(extension))
    throw new Error('Unsupported workspace import ' + specifier);
  const { outputFiles, metafile } = await build({
    absWorkingDir: repository,
    entryPoints: [file],
    write: false,
    bundle: true,
    metafile: true,
    format: 'esm',
    platform: 'browser',
    charset: 'utf8',
    target: 'es2022',
    treeShaking: true,
  });
  const inputs = Object.keys(metafile.inputs);
  if (
    outputFiles.length !== 1 ||
    inputs.some(
      (path) =>
        path !== 'packages/contracts/progress.mjs' &&
        !/^packages\/(?:browser-core|design-system|web-platform\/browser-cache)\//.test(
          path,
        ),
    )
  ) {
    throw new Error('Invalid browser dependency for ' + specifier);
  }
  return { text: outputFiles[0].text, inputs };
}

export async function installModule(specifier, staging, nodes) {
  if (!workspace.has(specifier))
    throw new Error('Unsupported workspace import ' + specifier);
  const path = '/assets/' + specifier.replace('@demo/', 'wf-').replaceAll('/', '-') + '.js';
  if (nodes.get(path)?.specifier === specifier) return path;
  if (nodes.has(path)) throw new Error('Workspace asset collision ' + path);
  const { text, inputs } = await compile(specifier, '.mjs');
  await mkdir(dirname(join(staging, path)), { recursive: true });
  await writeFile(join(staging, path), text, { flag: 'wx' });
  nodes.set(path, {
    path,
    specifier,
    inputs,
    type: 'text/javascript',
    dependencies: new Set(),
    synchronous: new Set(),
  });
  return path;
}

// Inline shared rules at the original cascade position, including inside @layer.
export async function expandStyles(node, source) {
  const pattern = /\/\*\s*(@demo\/[\w/-]+)\s*\*\//g;
  let result = source;
  for (const [marker, specifier] of source.matchAll(pattern)) {
    const { text, inputs } = await compile(specifier, '.css');
    node.inputs = [...new Set([...(node.inputs ?? []), ...inputs])];
    result = result.replace(marker, () => text);
  }
  return result;
}
