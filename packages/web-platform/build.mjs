import { sitePath, sourceMounts, navigationFile } from './site-paths.mjs';
import { renderGroup, renderNavigation } from './navigation.mjs';
import { sourceFiles } from './config.mjs';
import { compileReadAhead } from './read-ahead.mjs';
import { scanFiles, resolveSource, resourceURL, uri } from './graph/resolver.mjs';
import { expandStyles, installModule } from './graph/workspace.mjs';
import { buildSync, transformSync } from 'esbuild';
import { constants } from 'node:fs';
import {
  cp,
  mkdir,
  readFile,
  readdir,
  stat,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assetCacheRoot,
  atomicWrite,
  digest,
  lockAssetCache,
  openAssetCache,
} from './cache.mjs';
import { loadSite, outputDirectory, repository } from './config.mjs';
import {
  applyEdits,
  cssReferences,
  htmlReferences,
  scriptReferences,
} from './references.mjs';
import { retainPublishedAssets } from './releases.mjs';
import { mimeType } from './http.mjs';
import { writeBrowserCache } from './browser-cache/manifest.mjs';

import { platform, siteUrl } from '../contracts/platform.mjs';

const script = /\.[cm]?js$/i;
const stylesheet = /\.css$/i;
const html = /\.html?$/i;
const engine = digest(
  await Promise.all(
    [
      'build.mjs',
      'read-ahead.mjs',
      'graph/resolver.mjs',
      'graph/workspace.mjs',
      'references.mjs',
      'http.mjs',
      '../../package-lock.json',
    ].map((name) => readFile(new URL(name, import.meta.url), 'utf8')),
  ).then(JSON.stringify),
);
async function fileStamp(file) {
  const { dev, ino, ctimeNs, mtimeNs, size } = await stat(file, { bigint: true });
  return [dev, ino, ctimeNs, mtimeNs, size].join(':');
}

async function outputSize(directory) {
  let total = 0;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) total += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return total;
}

const keyboardTemplate = await readFile(
  new URL('../browser-core/keyboard.js', import.meta.url),
  'utf8',
);

const homeLinkPattern = new RegExp(
  `(<a\\b[^>]*\\bhref=["']${platform.homeUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*)(>)`,
  'gi',
);
function stampHomeLinks(markup) {
  return markup.replace(homeLinkPattern, (full, open, close) =>
    /\bdata-wf-home\b/i.test(open) ? full : `${open} data-wf-home=""${close}`,
  );
}
function minifyInlineStyles(markup) {
  return markup.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (full, open, css, close) => {
      if (!css.trim()) return full;
      try {
        return (
          open +
          transformSync(css, { loader: 'css', minify: true, charset: 'utf8' }).code.trim() +
          close
        );
      } catch {
        return full;
      }
    },
  );
}
function minifyInlineScripts(markup) {
  return markup.replace(
    /(<script\b([^>]*)>)([\s\S]*?)(<\/script>)/gi,
    (full, open, attrs, js, close) => {
      if (!js.trim() || /\bsrc\s*=/i.test(attrs)) return full;
      const type = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase();
      if (type && !['module', 'text/javascript', 'application/javascript'].includes(type))
        return full;
      try {
        const code = transformSync(js, {
          loader: 'js',
          minify: true,
          charset: 'utf8',
          target: 'es2022',
          legalComments: 'none',
        }).code.trim();
        if (/<\/script/i.test(code)) return full;
        return open + code + close;
      } catch {
        return full;
      }
    },
  );
}
const sharedShellPath = '/assets/site-shell.js';
// Attach shared styles to the existing style entry before hashing, without a new request or CSP exception.
async function preparePages(site, staging, nodes, useSharedShell) {
  const pages = [];
  for (const node of nodes.values()) {
    if (!html.test(node.path)) continue;
    const file = join(staging, node.path);
    const source = await readFile(file, 'utf8');
    let page = source.includes('@demo/design-system/')
      ? await expandStyles(node, source)
      : source;
    page = stampHomeLinks(
      page
        .replaceAll('{{home}}', platform.homeUrl)
        .replace(/\{\{([a-z][a-z0-9-]*)\}\}/g, (_, name) => siteUrl(name)),
    );
    if (page !== source) await writeFile(file, page);
    let parsed;
    try {
      parsed = htmlReferences(page, site.config.lazyImages !== false, true);
    } catch (error) {
      throw new Error(node.path + ': ' + error.message, { cause: error });
    }
    const { refs, edits, iconOffset } = parsed;
    pages.push({ node, file, page, refs, edits, iconOffset });
    if (/<\/head>/i.test(page)) {
      const inlineShell = !useSharedShell;
      if (inlineShell) {
        // Reuse the page entry on directory pages.
        const entry = refs
          .filter((ref) => ref.scriptEntry)
          .map((ref) => resolveSource(site, nodes, node.path, ref)?.source)
          .find((path) => path && script.test(path) && !path.includes('/vendor/'));
        const host = nodes.get(entry);
        if (host) host.keyboard = true;
      } else {
        node.shell = true;
      }
    }
  }
  return pages;
}

export async function buildSite(name, root = repository) {
  const start = performance.now();
  const site = await loadSite(name, root);
  const source = join(site.directory, 'src');
  const output = outputDirectory(name, root);
  const staging = output + '-' + crypto.randomUUID();
  const sources =
    root === repository
      ? new Map((await sourceFiles(name)).map(({ key, path }) => [key, path]))
      : null;
  const keys = sources ? [...sources.keys()] : await scanFiles(source);
  const sourceFile = (key) => (sources ? join(root, sources.get(key)) : join(source, key));
  const nodes = new Map(
    keys.map((key) => [
      key,
      {
        path: key,
        type: mimeType(key),
        policy: html.test(key) ? 'revalidate' : 'stable',
        dependencies: new Set(),
        synchronous: new Set(),
      },
    ]),
  );
  if (!nodes.has('/index.html')) throw new Error(name + ' must contain src/index.html');
  const unlock = await lockAssetCache(assetCacheRoot(), name);
  try {
    const cache = await openAssetCache(name);
    const fingerprint = digest(JSON.stringify([engine, site.configText]));
    const stats = {
      reused: 0,
      rebuilt: 0,
      html: 0,
      bytes: 0,
      sourceBytes: 0,
      hashBytes: 0,
      reusedSourceBytes: 0,
      cacheHitBytes: 0,
      transformedBytes: 0,
    };
    const stamps = new Map();
    for (const key of keys) {
      const file = sourceFile(key);
      const size = (await stat(file)).size;
      stats.sourceBytes += size;
      if (size >= 256 * 1024 && /\.(?:flac|webp|png|pdf|mp3|woff2)$/.test(key)) {
        stamps.set(key, await fileStamp(file));
      }
    }
    await cp(source, staging, { recursive: true, mode: constants.COPYFILE_FICLONE });

    if (sources)
      for (const mount of sourceMounts(name)) {
        if (mount.navigation) {
          const template = await readFile(join(root, mount.file), 'utf8');
          const groups = JSON.parse(await readFile(join(root, mount.navigation), 'utf8'));
          const apps = new Set(
            (await readdir(join(root, 'apps'), { withFileTypes: true }))
              .filter((entry) => entry.isDirectory())
              .map((entry) => entry.name),
          );
          await writeFile(
            join(staging, mount.target),
            renderNavigation(template, groups, apps),
            { flag: 'wx' },
          );
          continue;
        }
        await cp(join(root, mount.file ?? mount.directory), join(staging, mount.target), {
          recursive: true,
          force: false,
          errorOnExist: true,
          mode: constants.COPYFILE_FICLONE,
        });
      }
    if (site.config.navigation) {
      const { group, page } = site.config.navigation;
      if (!/^(?:[a-z0-9-]+\/)*index\.html$/.test(page))
        throw Error('Invalid navigation page');
      const path = join(staging, page);
      const groups = JSON.parse(await readFile(join(root, navigationFile), 'utf8'));
      const html = await renderGroup(await readFile(path, 'utf8'), groups, group, (app) =>
        readFile(join(site.directory, 'content/navigation', app + '.html'), 'utf8'),
      );
      await writeFile(path, html);
    }
    if (site.config.directoryIndex) {
      const file = join(staging, 'index.html');
      const groups = JSON.parse(await readFile(join(root, navigationFile), 'utf8'));
      await writeFile(
        file,
        renderNavigation(
          await readFile(file, 'utf8'),
          groups,
          new Set(await readdir(join(root, 'apps'))),
        ),
      );
    }

    const keyboard =
      'const __WF_HOME_URL__=' + JSON.stringify(platform.homeUrl) + ';' + keyboardTemplate;
    const useSharedShell =
      site.config.adapter !== 'directory' &&
      site.config.delivery !== 'native-query' &&
      !nodes.has(sharedShellPath);
    if (useSharedShell) {
      await mkdir(dirname(join(staging, sharedShellPath)), { recursive: true });
      await writeFile(join(staging, sharedShellPath), keyboard, { flag: 'wx' });
      nodes.set(sharedShellPath, {
        path: sharedShellPath,
        type: mimeType(sharedShellPath),
        dependencies: new Set(),
        synchronous: new Set(),
      });
    }
    const plans = site.config.readAhead ?? {};
    for (const entry of Object.keys(plans)) {
      if (!nodes.has(entry) || !script.test(entry))
        throw Error('Missing readAhead entry ' + entry);
    }
    const active = new Set();
    // Keep validation and path generation together for the configured map.
    async function assetMapEdit(node, text, map) {
      const { path } = node;
      const marker = '/* web-platform:' + map.name + ' */ null';
      const start = text.indexOf(marker);
      if (start < 0 || text.indexOf(marker, start + 1) >= 0)
        throw new Error(path + ' needs one ' + marker);
      const paths = keys.filter(
        (file) =>
          posix.dirname(file) + '/' === map.directory && file.endsWith(map.extension),
      );
      if (paths.length !== map.count)
        throw new Error(path + ' expected ' + map.count + ' files in ' + map.directory);
      const versioned = {};
      for (const file of paths) {
        node.dependencies.add(file);
        const alias = await hashNode(file);
        versioned[posix.basename(file, map.extension)] = resourceURL(
          site,
          path,
          {
            reference: './',
            url: new URL(uri(file.slice(1)), site.url),
          },
          alias,
        );
      }
      return { start, end: start + marker.length, text: JSON.stringify(versioned) };
    }

    async function hashNode(path) {
      const node = nodes.get(path);
      if (node.alias) return node.alias;
      if (active.has(path))
        throw new Error('Cyclic resource dependency: ' + [...active, path].join(' → '));
      active.add(path);
      try {
        const stamp = stamps.get(path);
        const old = cache.previous[path];
        if (stamp && stamp !== (await fileStamp(sourceFile(path))))
          throw new Error('Source changed during build: ' + path);
        // Metadata skips one input read only. The content-addressed blob is always SHA-256 checked.
        const prior =
          stamp && stamp === old?.stamp && old.sourceHash === old.hash
            ? old.sourceHash
            : null;
        let original = prior ? null : await readFile(join(staging, path));
        const sourceHash = prior ?? digest(original);
        if (original) stats.hashBytes += original.length;
        for (const dependency of node.dependencies) await hashNode(dependency);
        const edits = [];
        let text;
        if (script.test(path) || stylesheet.test(path)) {
          text = original.toString('utf8');
          if (stylesheet.test(path)) text = await expandStyles(node, text);
          if (Object.hasOwn(plans, path)) {
            const code = await compileReadAhead(
              plans[path],
              node,
              nodes,
              hashNode,
              site.url.pathname,
            );
            edits.push({ start: 0, end: 0, text: code });
          }
          if (node.keyboard)
            edits.push({ start: text.length, end: text.length, text: '\n;' + keyboard });
          if (node.sharedStyles)
            edits.push({
              start: text.length,
              end: text.length,
              text: '\n' + node.sharedStyles,
            });
          const refs = script.test(path) ? scriptReferences(text) : cssReferences(text);
          for (const ref of refs) {
            const edit = await rewrite(path, ref);
            if (edit) edits.push(edit);
          }
          for (const map of site.config.assetMaps ?? []) {
            if (map.file === path) edits.push(await assetMapEdit(node, text, map));
          }
        }
        const bundleEntry = site.config.bundleModules?.includes(path);
        if (bundleEntry) node.synchronous.clear();
        const dependencies = [...node.dependencies]
          .sort()
          .map((key) => [key, nodes.get(key).hash]);
        // Shared CSS may change without changing the importing file or its URL edits.
        const contentHash =
          stylesheet.test(path) && node.inputs?.length ? digest(text) : sourceHash;
        const inputHash = digest(
          JSON.stringify([fingerprint, path, contentHash, dependencies, edits]),
        );
        const { bytes, hash, reused } = await cache.resolve(path, inputHash, async () => {
          if (!original) {
            original = await readFile(join(staging, path));
            if (digest(original) !== prior)
              throw new Error('Binary input changed: ' + path);
            stats.hashBytes += original.length;
          }
          // Compact first-party browser code after URL rewriting, before hashing.
          // Cache hits skip parsing the same output a second time.
          const source = edits.length ? applyEdits(text, edits) : (text ?? original);
          // Course modules preserve source-level dependency revisions and imports.
          if (
            text === undefined ||
            (site.config.adapter === 'directory' && !site.config.compactNative) ||
            path.includes('/vendor/')
          )
            return source;
          if (bundleEntry) {
            // Keep import.meta.url and the lazy shard URLs relative to the
            // original module directory. Only bundle static imports.
            const external = scriptReferences(source)
              .filter((ref) => ref.kind === 'lazy-module')
              .map((ref) => ref.reference);
            return buildSync({
              stdin: {
                contents: source,
                resolveDir: dirname(join(staging, path)),
                sourcefile: path,
              },
              bundle: true,
              write: false,
              format: 'esm',
              platform: 'browser',
              target: 'es2022',
              minify: true,
              charset: 'utf8',
              legalComments: 'inline',
              external,
            }).outputFiles[0].contents;
          }
          const loader = stylesheet.test(path) ? 'css' : 'js';
          if (site.config.minifyScripts === false && loader === 'js') return source;
          return transformSync(source, {
            loader,
            minify: true,
            charset: 'utf8',
            target: 'es2022',
            legalComments: 'inline',
            sourcefile: path,
          }).code;
        });
        const ext = posix.extname(path);
        const alias = path.slice(0, -ext.length) + '.' + hash.slice(0, 16) + ext;
        if (nodes.has(alias))
          throw new Error('Source file conflicts with generated asset: ' + alias);
        await writeFile(join(staging, alias), bytes, { flag: 'wx' });
        // The native server hashes the unaliased files for its own ?v= URLs.
        if (
          site.config.delivery === 'native-query' &&
          site.config.compactNative &&
          text !== undefined
        ) {
          await writeFile(join(staging, path), bytes);
        }
        cache.files[path] = {
          inputHash,
          hash,
          alias,
          stamp,
          sourceHash: stamp ? sourceHash : undefined,
        };
        if (reused) stats.cacheHitBytes += bytes.length;
        if (prior && reused) stats.reusedSourceBytes += bytes.length;
        if (!reused && text !== undefined) stats.transformedBytes += bytes.length;
        const policy =
          site.config.delivery === 'native-query'
            ? 'private-origin-version'
            : 'private-immutable';
        Object.assign(node, { alias, hash, bytes: bytes.length, policy });
        stats[reused ? 'reused' : 'rebuilt']++;
        stats.bytes += bytes.length;
        return alias;
      } finally {
        active.delete(path);
      }
    }

    async function rewrite(path, ref) {
      if (
        ref.reference.startsWith('@demo/') &&
        ['module', 'lazy-module'].includes(ref.kind)
      ) {
        if (site.config.delivery === 'native-query')
          throw new Error('Native delivery needs browser-resolvable paths');
        const source = await installModule(ref.reference, staging, nodes);
        ref = { ...ref, reference: './' + posix.relative(posix.dirname(path), source) };
      }
      const resolved = resolveSource(site, nodes, path, ref);
      if (!resolved) return null;
      const node = nodes.get(path);
      const target = nodes.get(resolved.source);
      node.dependencies.add(target.path);
      if (['entry-module', 'module'].includes(ref.kind)) node.synchronous.add(target.path);
      if (!target.type || html.test(target.path)) return null;
      const alias = await hashNode(target.path);
      if (site.config.delivery === 'native-query') return null;
      const value = resourceURL(site, path, resolved, alias);
      return {
        start: ref.start,
        end: ref.end,
        text: ref.replacement ? ref.replacement(value) : value,
      };
    }

    if (site.config.prepare) {
      const { default: prepare } = await import(
        pathToFileURL(join(site.directory, site.config.prepare))
      );
      const derived = await prepare(staging, async (path) => {
        const node = nodes.get('/' + path);
        if (!node?.type || script.test(path) || html.test(path) || stylesheet.test(path)) {
          throw new Error('Expected existing binary media: ' + path);
        }
        return (await hashNode(node.path)).slice(1);
      });
      for (const [path, dependencies] of Object.entries(derived ?? {})) {
        const node = nodes.get(path);
        if (!node || dependencies.some((dependency) => !nodes.has(dependency)))
          throw new Error('Unknown derived resource for ' + path);
        for (const dependency of dependencies) node.dependencies.add(dependency);
      }
    }

    const pages = await preparePages(site, staging, nodes, useSharedShell);
    for (const { path, type } of nodes.values()) {
      if (type && !html.test(path)) await hashNode(path);
    }
    const shellAlias = useSharedShell ? nodes.get(sharedShellPath)?.alias : null;
    for (const { node, file, page, refs, edits, iconOffset } of pages) {
      if (iconOffset != null)
        edits.push({
          start: iconOffset,
          end: iconOffset,
          text: '<link rel="icon" href="data:,">',
        });
      for (const ref of refs) {
        if (!ref.group) {
          const edit = await rewrite(node.path, ref);
          if (edit) edits.push(edit);
          continue;
        }
        const group = [];
        for (const item of ref.group) {
          const edit = await rewrite(node.path, item);
          if (edit) group.push(edit);
        }
        if (group.length)
          edits.push({
            start: ref.start,
            end: ref.end,
            text: ref.replacement(applyEdits(ref.original, group)),
          });
      }
      const preloads = new Set();
      function gather(key) {
        for (const dependency of nodes.get(key).synchronous) {
          if (preloads.has(dependency)) continue;
          preloads.add(dependency);
          gather(dependency);
        }
      }
      for (const entry of node.synchronous) {
        if (!site.config.initialPages?.[node.path]?.includes(entry)) gather(entry);
      }
      const explicit = new Set(
        refs
          .filter((ref) => !ref.group)
          .map((ref) => resolveSource(site, nodes, node.path, ref)?.source),
      );
      const hints = [...preloads]
        .filter((key) => !explicit.has(key) && nodes.get(key).alias)
        .slice(0, 16);
      const end = page.toLowerCase().lastIndexOf('</head>');
      const headTags = [];
      if (node.shell && shellAlias) {
        node.dependencies.add(sharedShellPath);
        const shellHref = site.url.pathname + uri(shellAlias.slice(1));
        const entryList = site.config.initialPages?.[node.path];
        const deferredShell =
          Array.isArray(entryList) &&
          entryList.some((item) => script.test(item)) &&
          site.config.adapter !== 'directory' &&
          site.config.browserCache !== false;
        if (!deferredShell) {
          headTags.push('<script type="module" src="' + shellHref + '"></script>\n');
        }
      }
      if (hints.length && site.config.delivery !== 'native-query') {
        for (const key of hints) {
          headTags.push(
            '<link rel="modulepreload" href="' +
              site.url.pathname +
              uri(nodes.get(key).alias.slice(1)) +
              '">\n',
          );
        }
      }
      if (headTags.length && end >= 0) {
        edits.push({ start: end, end, text: headTags.join('') });
      }
      let published = minifyInlineStyles(applyEdits(page, edits));
      if (
        site.config.minifyScripts !== false &&
        (site.config.adapter !== 'directory' || site.config.compactNative)
      ) {
        published = minifyInlineScripts(published);
      }
      if (published !== page) await writeFile(file, published);
      node.hash = digest(published);
      node.bytes = Buffer.byteLength(published);
      stats.html++;
    }
    for (const node of nodes.values()) {
      if (node.hash) continue;
      const data = await readFile(join(staging, node.path));
      node.hash = digest(data);
      node.bytes = data.length;
    }
    const retained = await retainPublishedAssets(
      cache.root,
      name,
      staging,
      cache.files,
      Date.now(),
      site.config.retiredAssetAliases,
      site.config.retiredAssetPaths,
    );
    const manifest = {
      schema: 1,
      site: name,
      origin: site.url.href,
      engine: fingerprint,
      stats: { ...stats, retained, milliseconds: Math.round(performance.now() - start) },
      files: Object.fromEntries(
        [...nodes].map(([key, node]) => [
          key,
          {
            hash: node.hash,
            bytes: node.bytes,
            alias: node.alias,
            policy: node.policy,
            type: node.type,
            dependencies: [...node.dependencies].sort(),
            inputs: node.inputs,
          },
        ]),
      ),
    };
    await writeBrowserCache(site, staging, manifest, root);
    manifest.stats.outputBytes = await outputSize(staging);
    manifest.stats.milliseconds = Math.round(performance.now() - start);
    manifest.stats.peakRSS = process.resourceUsage().maxRSS * 1024;
    await rm(output, { recursive: true, force: true });
    await rename(staging, output);
    await cache.save();
    await atomicWrite(
      join(cache.root, 'reports', name + '.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );
    return manifest;
  } finally {
    try {
      await rm(staging, { recursive: true, force: true });
    } finally {
      await unlock();
    }
  }
}
