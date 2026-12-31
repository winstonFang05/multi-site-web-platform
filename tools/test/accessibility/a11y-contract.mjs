// Pure-JS WCAG 2.2 AA contrast & accessibility contract evaluated inside the live browser DOM.
// Zero external dependencies so it runs inside offline macOS Seatbelt CI sandboxes.

export function parseRgba(value) {
  if (!value || value === 'transparent') return [0, 0, 0, 0];
  const match = value.match(
    /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[\s,/]+([0-9.]+%?))?\s*\)$/i,
  );
  if (!match) return null;
  let alpha = 1;
  if (match[4] !== undefined) {
    alpha = match[4].endsWith('%') ? parseFloat(match[4]) / 100 : parseFloat(match[4]);
  }
  return [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Math.max(0, Math.min(1, alpha)),
  ];
}

export function blendRgba(fg, bg) {
  const a = fg[3];
  if (a >= 0.999) return [fg[0], fg[1], fg[2], 1];
  const outA = a + bg[3] * (1 - a);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
    (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
    (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
    outA,
  ];
}

export function relativeLuminance([r, g, b]) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// Browser-evaluated audit function (self-contained so page.evaluate serializes it cleanly).
export function checkAccessibility({ colorScheme = 'light', strictContrast = true } = {}) {
  const issues = [];
  const parse = (value) => {
    if (!value || value === 'transparent') return [0, 0, 0, 0];
    const m = value.match(
      /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[\s,/]+([0-9.]+%?))?\s*\)$/i,
    );
    if (!m) return null;
    let a = 1;
    if (m[4] !== undefined)
      a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return [Number(m[1]), Number(m[2]), Number(m[3]), Math.max(0, Math.min(1, a))];
  };
  const blend = (fg, bg) => {
    const a = fg[3];
    if (a >= 0.999) return [fg[0], fg[1], fg[2], 1];
    const outA = a + bg[3] * (1 - a);
    if (outA <= 0) return [0, 0, 0, 0];
    return [
      (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
      (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
      (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
      outA,
    ];
  };
  const luminance = ([r, g, b]) => {
    const c = (v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
  };
  const ratio = (fg, bg) => {
    const l1 = luminance(fg);
    const l2 = luminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('[hidden], [aria-hidden="true"], template, noscript')) return false;
    const style = getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity) < 0.05
    )
      return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    // Visually hidden sr-only clip pattern should not fail visual contrast.
    if (rect.width <= 2 && rect.height <= 2 && style.overflow === 'hidden') return false;
    return true;
  };

  const effectiveBackground = (el) => {
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const style = getComputedStyle(cur);
      if (style.backgroundImage && style.backgroundImage !== 'none') return null; // Gradient/image background skipped for solid contrast math
      const parsed = parse(style.backgroundColor);
      if (parsed && parsed[3] > 0) {
        const op = parseFloat(style.opacity);
        layers.push([
          parsed[0],
          parsed[1],
          parsed[2],
          parsed[3] * (Number.isFinite(op) ? op : 1),
        ]);
        if (parsed[3] >= 0.999 && (!Number.isFinite(op) || op >= 0.999)) break;
      }
      cur = cur.parentElement;
    }
    let base = colorScheme === 'dark' ? [18, 18, 18, 1] : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) {
      base = blend(layers[i], base);
    }
    return base;
  };

  const effectiveOpacity = (el) => {
    let op = 1;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const v = parseFloat(getComputedStyle(cur).opacity);
      if (Number.isFinite(v)) op *= v;
      cur = cur.parentElement;
    }
    return op;
  };

  const accessibleName = (el) => {
    const label = el.getAttribute('aria-label')?.trim();
    if (label) return label;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() || '')
        .join(' ')
        .trim();
      if (text) return text;
    }
    if (el.id) {
      const forLabel = document
        .querySelector(`label[for="${CSS.escape(el.id)}"]`)
        ?.textContent?.trim();
      if (forLabel) return forLabel;
    }
    const parentLabel = el.closest('label')?.textContent?.trim();
    if (parentLabel) return parentLabel;
    const title = el.getAttribute('title')?.trim();
    if (title) return title;
    const imgAlt = [...el.querySelectorAll('img[alt]')]
      .map((img) => img.getAttribute('alt')?.trim())
      .filter(Boolean)
      .join(' ');
    if (imgAlt) return imgAlt;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) return text;
    if (
      el.tagName === 'INPUT' &&
      ['button', 'submit', 'reset'].includes(el.type) &&
      el.value?.trim()
    )
      return el.value.trim();
    return '';
  };

  // 1. Document language & title
  if (!document.documentElement.getAttribute('lang')?.trim()) {
    issues.push('a11y: missing html[lang]');
  }
  if (!document.title?.trim()) {
    issues.push('a11y: missing document <title>');
  }

  // 2. Visible interactive controls must have accessible names
  for (const el of document.querySelectorAll(
    'a[href], button, input:not([type="hidden"]), select, textarea',
  )) {
    if (!isVisible(el)) continue;
    if (!accessibleName(el)) {
      const id = el.id
        ? '#' + el.id
        : el.className
          ? '.' + String(el.className).trim().split(/\s+/)[0]
          : '';
      issues.push(`a11y: unnamed interactive ${el.tagName.toLowerCase()}${id}`);
    }
  }

  // 3. Visible images must declare alt (empty alt="" is allowed for decorative images)
  for (const img of document.querySelectorAll('img')) {
    if (!isVisible(img)) continue;
    if (!img.hasAttribute('alt')) {
      issues.push(
        `a11y: <img> missing alt attribute (${img.getAttribute('src') || 'inline'})`,
      );
    }
  }

  // 4. Heading order (no skipped levels like h1 -> h3 on visible headings)
  const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(
    isVisible,
  );
  let prevLevel = 0;
  for (const h of headings) {
    const level = Number(h.tagName[1]);
    if (prevLevel > 0 && level > prevLevel + 1) {
      issues.push(
        `a11y: heading level skipped from h${prevLevel} to h${level} ("${(h.textContent || '').trim().slice(0, 30)}")`,
      );
      break;
    }
    prevLevel = level;
  }

  // 5. WCAG 2.2 AA Text Contrast (>= 4.5:1 normal text, >= 3.0:1 large text)
  if (strictContrast) {
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue?.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el || seen.has(el)) continue;
      if (!isVisible(el)) continue;
      // Disabled controls are exempt under WCAG 2.2 SC 1.4.3 (incidental/inactive UI).
      if (el.matches(':disabled') || el.closest(':disabled, [aria-disabled="true"]'))
        continue;
      seen.add(el);

      const style = getComputedStyle(el);
      const fgRaw = parse(style.color);
      const bg = effectiveBackground(el);
      if (!fgRaw || !bg) continue;
      const op = effectiveOpacity(el);
      const fg = blend([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * op], bg);
      const cr = ratio(fg, bg);
      const fontSize = parseFloat(style.fontSize) || 16;
      const weight = Number(style.fontWeight) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
      const minRatio = isLarge ? 3.0 : 4.5;
      if (cr < minRatio - 0.05) {
        const tag =
          el.tagName.toLowerCase() +
          (el.id
            ? '#' + el.id
            : el.className && typeof el.className === 'string'
              ? '.' + el.className.trim().split(/\s+/)[0]
              : '');
        issues.push(
          `contrast: ${tag} "${text.slice(0, 24)}" ratio ${cr.toFixed(2)}:1 < ${minRatio}:1 (${Math.round(fontSize)}px)`,
        );
        if (issues.filter((i) => i.startsWith('contrast:')).length >= 8) break;
      }
    }
  }

  return issues;
}
