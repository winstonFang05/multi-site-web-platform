import { parse, serializeOuter } from 'parse5';

function* elements(node, tag) {
  for (const child of node.childNodes ?? []) {
    if (child.tagName === tag) yield child;
    yield* elements(child, tag);
  }
}

function marked(html, tag, attribute) {
  const nodes = new Map();
  for (const node of elements(parse(html, { sourceCodeLocationInfo: true }), tag)) {
    const marker = node.attrs.find((attr) => attr.name === attribute);
    if (!marker) continue;
    const id = marker.value;
    if (
      !/^[a-z][a-z0-9-]*$/.test(id) ||
      nodes.has(id) ||
      !node.sourceCodeLocation?.endTag
    ) {
      throw Error('Invalid or duplicate ' + attribute + ': ' + id);
    }
    nodes.set(id, node);
  }
  return nodes;
}

// Keep scripts, whitespace and unrelated markup byte-for-byte intact.
function replaceNodes(html, nodes, replacements) {
  let offset = 0,
    result = '',
    index = 0;
  for (const { sourceCodeLocation: loc } of nodes) {
    result += html.slice(offset, loc.startOffset) + replacements[index++];
    offset = loc.endOffset;
  }
  return result + html.slice(offset);
}

export function renderNavigation(html, groups, applications) {
  const cards = marked(html, 'a', 'data-nav-id');
  const positions = [...cards.values()];
  if (!cards.size || groups.length !== cards.size)
    throw Error('Check navigation card count');
  const assigned = new Set();
  const ordered = groups.map(({ id, label, apps }, index) => {
    const card = cards.get(id);
    if (
      !card ||
      typeof label !== 'string' ||
      !label.trim() ||
      !Array.isArray(apps) ||
      !apps.length
    ) {
      throw Error('Invalid navigation group: ' + id);
    }
    cards.delete(id);
    for (const app of apps) {
      if (!applications.has(app) || assigned.has(app))
        throw Error('Unknown or repeated navigation app: ' + app);
      assigned.add(app);
    }
    const titles = [...elements(card, 'strong')];
    if (titles.length !== 1) throw Error('Check navigation title: ' + id);
    titles[0].childNodes = [{ nodeName: '#text', value: label, parentNode: titles[0] }];
    const shortcut = card.attrs.find((attr) => attr.name === 'aria-keyshortcuts');
    if (shortcut) shortcut.value = String(index + 1);
    else card.attrs.push({ name: 'aria-keyshortcuts', value: String(index + 1) });
    return serializeOuter(card);
  });
  return replaceNodes(html, positions, ordered);
}

export async function renderGroup(html, groups, group, readCard) {
  const current = groups.find((item) => item.id === group);
  if (!current) throw Error('Unknown navigation group: ' + group);
  const slots = marked(html, 'template', 'data-nav-slot');
  if (!slots.size) throw Error('Missing navigation slot: ' + group);
  const cards = await Promise.all(
    [...slots.keys()].map((app) => (current.apps.includes(app) ? readCard(app) : '')),
  );
  return replaceNodes(html, slots.values(), cards);
}
