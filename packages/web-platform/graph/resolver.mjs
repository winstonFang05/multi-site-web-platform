import { readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { versionedAsset } from '../http.mjs';

export const uri = (path) => path.split('/').map(encodeURIComponent).join('/');

export async function scanFiles(root, relative = '') {
  const files = [];
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative + '/' + entry.name;
    if (entry.name.startsWith('.') || /[\\?#%]/.test(entry.name))
      throw new Error('Unsupported path in src/: ' + path);
    if (entry.isDirectory()) files.push(...(await scanFiles(root, path)));
    else if (entry.isFile()) files.push(path);
    else throw new Error('Only regular files can be published: ' + path);
  }
  return files.sort();
}

export function resolveSource(site, files, parent, ref) {
  const reference = ref.reference.trim();
  if (!reference || reference.startsWith('#')) return null;
  if (
    (ref.kind === 'module' || ref.kind === 'lazy-module') &&
    !/^(?:[./]|[a-z]+:)/i.test(reference)
  ) {
    throw new Error(parent + ' requires a browser-resolvable module path: ' + reference);
  }
  const fragment = Object.entries(site.config.fragments ?? {}).find(([prefix]) =>
    parent.startsWith(prefix),
  );
  const baseDocument = fragment?.[1] ?? parent;
  const url = new URL(reference, new URL(uri(baseDocument.slice(1)), site.url));
  const base = site.url.pathname;
  if (url.origin !== site.url.origin || !url.pathname.startsWith(base)) return null;
  const path = '/' + decodeURIComponent(url.pathname.slice(base.length));
  const candidates = [path, path.replace(/\/?$/, '/index.html'), path + '.html'];
  const source =
    candidates.find((key) => files.has(key)) ??
    (versionedAsset(path)
      ? [...files.values()].find((node) => node.alias === path)?.path
      : undefined);
  if (!source) {
    const routes = site.config.runtimeRoutes ?? [];
    if (
      ref.required &&
      !routes.some((prefix) =>
        prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix,
      )
    ) {
      throw new Error(parent + ' references missing resource ' + reference);
    }
    return null;
  }
  return { source, url, reference: fragment ? url.pathname : reference };
}

export function resourceURL(site, parent, resolved, alias) {
  const { url, reference } = resolved;
  const versionQueries = new Set(['v', ...(site.config.legacyVersionQueries ?? [])]);
  const search = url.search
    .slice(1)
    .split('&')
    .filter((part) => part && !versionQueries.has(part.split('=', 1)[0]))
    .join('&');
  const suffix = (search ? '?' + search : '') + url.hash;
  if (/^(?:[a-z]+:|\/\/)/i.test(reference))
    return new URL(uri(alias.slice(1)), site.url).href + suffix;
  if (reference.startsWith('/')) return site.url.pathname + uri(alias.slice(1)) + suffix;
  const relative = uri(posix.relative(posix.dirname(parent), alias));
  return (relative.startsWith('../') ? relative : './' + relative) + suffix;
}
