import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { parse as parseHTML } from 'parse5';
import postcss from 'postcss';
import values from 'postcss-value-parser';

const assets =
  /[.](?:html?|m?js|css|json|png|jpe?g|webp|avif|gif|ico|svg|woff2?|ttf|mp3|flac|ogg|wav|mp4|webm|pdf|txt)(?:[?#]|$)/i;
const literal = (node) => node?.type === 'Literal' && typeof node.value === 'string';
const attribute = (name, value) =>
  name + '="' + value.replaceAll('&', '&amp;').replaceAll('"', '&quot;') + '"';

export function scriptReferences(code, { offset = 0, inline = false } = {}) {
  const result = [];
  function collect(node, kind, required = true) {
    if (literal(node)) {
      result.push({
        reference: node.value,
        kind,
        required,
        start: node.start + offset,
        end: node.end + offset,
        replacement: (value) => JSON.stringify(value).replaceAll('<', '\\u003c'),
      });
    } else if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
      const value = node.quasis[0].value.cooked;
      collect({ type: 'Literal', value, start: node.start, end: node.end }, kind, required);
    }
  }
  simple(
    parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }),
    {
      ImportDeclaration: (node) => collect(node.source, 'module'),
      ExportNamedDeclaration: (node) => collect(node.source, 'module'),
      ExportAllDeclaration: (node) => collect(node.source, 'module'),
      ImportExpression: (node) => collect(node.source, 'lazy-module'),
      NewExpression(node) {
        if (
          node.callee.name === 'URL' &&
          code.slice(node.arguments[1]?.start, node.arguments[1]?.end) === 'import.meta.url'
        ) {
          collect(node.arguments[0], 'asset');
        }
      },
      CallExpression(node) {
        const target = node.arguments[0];
        if (
          node.callee.name === 'fetch' &&
          literal(target) &&
          (inline || target.value.startsWith('/'))
        ) {
          collect(target, 'request');
        }
      },
      VariableDeclarator(node) {
        if (
          inline &&
          literal(node.init) &&
          /^[.\w-]+\/[\w./-]+(?:[?#][\w=&.-]+)?$/.test(node.init.value) &&
          assets.test(node.init.value)
        ) {
          collect(node.init, 'asset', false);
        }
      },
    },
  );
  return result;
}

export function cssReferences(source, offset = 0, inline = false) {
  const refs = [];
  const wrapper = inline ? 'x{' : '';
  const root = postcss.parse(wrapper + source + (inline ? '}' : ''));
  function scan(text, start, imported = false) {
    const ast = values(text);
    function collect(node) {
      refs.push({
        reference: node.value,
        kind: 'asset',
        required: true,
        start: offset + start - wrapper.length + node.sourceIndex,
        end: offset + start - wrapper.length + node.sourceEndIndex,
        replacement: JSON.stringify,
      });
    }
    if (imported && ast.nodes[0]?.type === 'string') collect(ast.nodes[0]);
    ast.walk((node) => {
      if (
        node.type === 'function' &&
        node.value.toLowerCase() === 'url' &&
        node.nodes.length === 1
      ) {
        const target = node.nodes[0];
        if (target.type === 'string' || target.type === 'word') collect(target);
        return false;
      }
    });
  }
  root.walkDecls((node) => {
    const delimiter = node.raws.between;
    if (delimiter)
      scan(
        node.raws.value?.raw ?? node.value,
        node.source.start.offset + node.prop.length + delimiter.length,
      );
  });
  root.walkAtRules('import', (node) =>
    scan(
      node.raws.params?.raw ?? node.params,
      node.source.start.offset + 1 + node.name.length + node.raws.afterName.length,
      true,
    ),
  );
  return refs;
}

// The URL token can include a comma (e.g. a data URL). Descriptors end at the next comma.
function srcsetReferences(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /[\s,]/.test(text[index])) index++;
    const start = index;
    while (index < text.length && !/\s/.test(text[index])) index++;
    const url = text.slice(start, index).replace(/,+$/, '');
    if (!url) continue;
    tokens.push({ reference: url, start, end: start + url.length });
    if (start + url.length < index) continue;
    while (index < text.length && text[index++] !== ',') {
      /* skip descriptors */
    }
  }
  return tokens;
}

export function htmlReferences(code, lazyImages, replaceIcons = false) {
  let iconOffset;
  const refs = [],
    edits = [];
  let imageCount = 0;
  let primaryStyle;
  function visit(node) {
    const { tagName: tag, attrs = [], sourceCodeLocation: loc } = node;
    if (tag && loc?.startTag) {
      const attrsByName = Object.fromEntries(attrs.map((item) => [item.name, item.value]));
      const rel = (attrsByName.rel ?? '').toLowerCase().split(/\s+/);
      if (replaceIcons && tag === 'head' && loc.endTag) iconOffset = loc.endTag.startOffset;
      if (replaceIcons && tag === 'title' && node.parentNode?.tagName === 'head')
        iconOffset = loc.startOffset;
      if (
        replaceIcons &&
        tag === 'link' &&
        rel.some((token) =>
          [
            'icon',
            'apple-touch-icon',
            'apple-touch-icon-precomposed',
            'mask-icon',
          ].includes(token),
        )
      ) {
        edits.push({ start: loc.startOffset, end: loc.endOffset, text: '' });
        return;
      }
      if (node.parentNode?.tagName === 'head' && !primaryStyle) {
        if (tag === 'style' && loc.endTag)
          primaryStyle = { offset: loc.endTag.startOffset };
        if (
          tag === 'link' &&
          rel.includes('stylesheet') &&
          attrsByName.href &&
          !attrsByName.integrity
        ) {
          primaryStyle = { reference: attrsByName.href, kind: 'asset' };
        }
      }
      if (tag === 'base')
        throw new Error('Declare the public base path in site.config.mjs');
      for (const { name, value } of attrs) {
        const origin = loc.attrs?.[name];
        if (!origin || Object.hasOwn(attrsByName, 'integrity')) continue;
        if (name === 'srcset' || name === 'imagesrcset') {
          const group = srcsetReferences(value);
          for (const item of group) Object.assign(item, { kind: 'asset', required: true });
          refs.push({
            group,
            start: origin.startOffset,
            end: origin.endOffset,
            original: value,
            replacement: (updated) => attribute(name, updated),
          });
          continue;
        }
        const dataAsset = ['data-chapter-src', 'data-first-track'].includes(name);
        const loadLink =
          tag === 'link' &&
          rel.some((token) =>
            [
              'stylesheet',
              'icon',
              'preload',
              'modulepreload',
              'manifest',
              'prefetch',
            ].includes(token),
          );
        const loadable =
          name === 'src' || name === 'poster' || dataAsset || (name === 'href' && loadLink);
        const navigation = name === 'href' && tag === 'a';
        if (!loadable && !navigation) continue;
        // Expand only explicitly requested static dependencies. A dynamic
        // import remains lazy unless the page also declares it as critical.
        const preloadTree =
          tag === 'link' &&
          rel.includes('modulepreload') &&
          Object.hasOwn(attrsByName, 'data-preload-dependencies') &&
          !attrsByName.media;
        const entry = (tag === 'script' && attrsByName.type === 'module') || preloadTree;
        const kind = entry ? 'entry-module' : loadable ? 'asset' : 'navigation';
        refs.push({
          reference: value,
          kind,
          scriptEntry: tag === 'script' && name === 'src',
          required: loadable || assets.test(value),
          start: origin.startOffset,
          end: origin.endOffset,
          replacement: (updated) => attribute(name, updated),
        });
      }
      if (
        tag === 'script' &&
        !Object.hasOwn(attrsByName, 'src') &&
        (!attrsByName.type ||
          ['module', 'text/javascript', 'application/javascript'].includes(
            attrsByName.type,
          ))
      ) {
        for (const child of node.childNodes ?? []) {
          if (child.nodeName === '#text')
            refs.push(
              ...scriptReferences(child.value, {
                offset: child.sourceCodeLocation.startOffset,
                inline: true,
              }),
            );
        }
      }
      if (tag === 'style') {
        for (const child of node.childNodes ?? []) {
          if (child.nodeName === '#text')
            refs.push(...cssReferences(child.value, child.sourceCodeLocation.startOffset));
        }
      }
      if (loc.attrs?.style) {
        const group = cssReferences(attrsByName.style, 0, true);
        if (group.length)
          refs.push({
            group,
            start: loc.attrs.style.startOffset,
            end: loc.attrs.style.endOffset,
            original: attrsByName.style,
            replacement: (updated) => attribute('style', updated),
          });
      }
      if (
        tag === 'img' &&
        (attrsByName.src || attrsByName.srcset) &&
        imageCount++ > 0 &&
        lazyImages &&
        !Object.hasOwn(attrsByName, 'loading') &&
        attrsByName.fetchpriority !== 'high'
      ) {
        const start =
          loc.startTag.endOffset - (code[loc.startTag.endOffset - 2] === '/' ? 2 : 1);
        edits.push({
          start,
          end: start,
          text: ' loading="lazy"' + (attrsByName.decoding ? '' : ' decoding="async"'),
        });
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content);
  }
  visit(parseHTML(code, { sourceCodeLocationInfo: true }));
  return { refs, edits, primaryStyle, iconOffset };
}

export function applyEdits(source, edits) {
  let end = source.length;
  let output = '';
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (edit.end > end) throw new Error('Overlapping resource edits');
    output = edit.text + source.slice(edit.end, end) + output;
    end = edit.start;
  }
  return source.slice(0, end) + output;
}
