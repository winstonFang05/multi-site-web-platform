(() => {
  if (window !== top || window[Symbol.for('wf.keyboard')]) return;
  window[Symbol.for('wf.keyboard')] = true;

  // Some tab bars only re-read the icon when its href changes.
  const lightIcon = document.querySelector(
    'link[rel="icon"][media="(prefers-color-scheme: light)"]',
  );
  const darkIcon = document.querySelector(
    'link[rel="icon"][media="(prefers-color-scheme: dark)"]',
  );
  if (lightIcon && darkIcon) {
    const scheme = matchMedia(darkIcon.media);
    const light = lightIcon.href;
    const dark = darkIcon.href;
    const syncIcon = () => {
      lightIcon.href = scheme.matches ? dark : light;
    };
    darkIcon.remove();
    lightIcon.removeAttribute('media');
    syncIcon();
    scheme.addEventListener('change', syncIcon);
  }

  const home =
    (typeof __WF_HOME_URL__ === 'string' && __WF_HOME_URL__) ||
    document.querySelector('a[data-wf-home]')?.href ||
    location.origin + '/';
  const editable =
    'input:not([type=button],[type=submit],[type=reset]),textarea,select,[role="textbox"],[role="slider"],[role="combobox"],audio,video,iframe';
  const primary = '[role="tablist"],[data-arrow-group]';
  const groups = primary;
  const active =
    '[aria-pressed="true"],[aria-current="page"],[aria-current="true"],[aria-selected="true"],.active';
  const visible = (el) =>
    el.getClientRects().length &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(el).visibility === 'visible';
  function options(group) {
    return [...group.children].filter(
      (el) =>
        el.matches('button[aria-pressed],[role="tab"],[data-arrow-group]>button') &&
        available(el),
    );
  }

  // Snapshot transient UI before its own key handler can dismiss it.
  const reserved = new WeakSet();
  const popovers = CSS.supports('selector(:popover-open)') ? ',:popover-open' : '';
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return;
      if (
        document.fullscreenElement ||
        document.pointerLockElement ||
        [
          ...document.querySelectorAll(
            'dialog[open],[role="dialog"],[aria-modal="true"],#menu[aria-expanded="true"]' +
              popovers,
          ),
        ].some(visible)
      ) {
        reserved.add(event);
      }
    },
    true,
  );

  window.addEventListener('keydown', (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      reserved.has(event)
    )
      return;
    const target = event.target;
    if (
      !(target instanceof Element) ||
      target.isContentEditable ||
      target.closest(editable)
    )
      return;
    if (event.key === 'Escape') {
      if (event.repeat || location.href === home) return;
      if (document.querySelector('[data-wf-editor]:not([hidden])')) return;
      // Let page-specific Escape handlers registered after keyboard.js finish calling preventDefault().
      setTimeout(() => {
        if (event.defaultPrevented) return;
        const link = document.querySelector(
          'a[data-wf-home]:not([target]),a[href="' + home + '"]:not([target])',
        );
        if (link) link.click();
        else location.assign(home);
      }, 0);
      return;
    }
    if (
      document.fullscreenElement ||
      document.pointerLockElement ||
      !getSelection()?.isCollapsed
    )
      return;
    const arrow = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key);
    const digit = /^[1-9]$/.test(event.key);
    const edge = event.key === 'Home' || event.key === 'End';
    if (!arrow && !digit && !edge && event.key !== 'Enter') return;
    const scope =
      [
        ...document.querySelectorAll(
          'dialog[open],[role="dialog"],[aria-modal="true"]' + popovers,
        ),
      ]
        .filter(visible)
        .at(-1) ?? document;
    const idle = target === document.body || target === document.documentElement;
    if (!idle && !scope.contains(target)) return;
    // Only jump within the focused directory or tab strip. Leave document scrolling alone.
    if (edge) {
      const group = target.closest('nav.directory,[role="tablist"],[data-arrow-group]');
      if (!group || !scope.contains(group)) return;
      const directory = group.matches('nav.directory');
      const items = directory
        ? [...group.querySelectorAll('a[href]')].filter(available)
        : options(group);
      if (!items.some((item) => item.contains(target))) return;
      const next = items.at(event.key === 'Home' ? 0 : -1);
      event.preventDefault();
      if (next.contains(target)) return;
      next.focus({ preventScroll: true });
      if (!directory && !event.repeat) next.click();
      if (next.isConnected) next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    if (digit) {
      const link = scope.querySelector(
        'nav.directory a[href][aria-keyshortcuts="' + event.key + '"]',
      );
      if (link && available(link)) {
        event.preventDefault();
        if (!event.repeat) link.click();
      }
      return;
    }
    // Native buttons, links and summaries already dispatch exactly one click.
    if (event.key === 'Enter') {
      if (target.matches(controls) && available(target)) {
        if (event.repeat) event.preventDefault();
        else if (!target.matches(native)) {
          event.preventDefault();
          target.click();
        }
      }
      return;
    }
    const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    if (horizontal && switchGroup(event, target, idle, scope)) return;
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const items = [...scope.querySelectorAll(controls)].filter(available);
    const current = target.closest(controls);
    const next = !current
      ? items.at(forward ? 0 : -1)
      : current.closest('nav.directory')
        ? items[items.indexOf(current) + (forward ? 1 : -1)]
        : nearest(items, current, horizontal, forward);
    if (!next) return;
    event.preventDefault();
    if (next.tabIndex < 0 && !next.hasAttribute('tabindex')) next.tabIndex = -1;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  const native =
    'button,a[href],summary,input[type=button],input[type=submit],input[type=reset]';
  const controls = native + ',[role="button"],[role="link"],[role="tab"]';
  function available(el) {
    return (
      !el.matches(':disabled,[aria-disabled="true"]') &&
      visible(el) &&
      el.checkVisibility?.({ opacityProperty: true }) !== false
    );
  }

  // Prefer controls in the same row/column, then the closest diagonal.
  function nearest(items, current, horizontal, forward) {
    const center = (rect) =>
      horizontal
        ? [rect.x + rect.width / 2, rect.y + rect.height / 2]
        : [rect.y + rect.height / 2, rect.x + rect.width / 2];
    const [x, y] = center(current.getBoundingClientRect());
    let best = Infinity,
      next;
    for (const item of items) {
      const [a, b] = center(item.getBoundingClientRect());
      const distance = (a - x) * (forward ? 1 : -1);
      if (distance < 1) continue;
      const score = distance + 3 * Math.abs(b - y);
      if (score < best) {
        best = score;
        next = item;
      }
    }
    return next;
  }

  function switchGroup(event, target, idle, scope) {
    const group = idle
      ? [...scope.querySelectorAll(primary)].find(
          (el) => visible(el) && options(el).some((item) => item.matches(active)),
        )
      : target.closest(groups);
    if (!group || !scope.contains(group)) return false;
    const items = options(group);
    const index = items.findIndex((item) =>
      idle ? item.matches(active) : item.contains(target),
    );
    if (items.length < 2 || index < 0) return;
    const delta =
      (event.key === 'ArrowRight' ? 1 : -1) *
      (getComputedStyle(group).direction === 'rtl' ? -1 : 1);
    const next = items[(index + delta + items.length) % items.length];
    event.preventDefault();
    next.focus({ preventScroll: true });
    next.click();
    if (next.isConnected) next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }
})();

// Shared activation feedback. Observe navigation without intercepting links or history.
(() => {
  const key = Symbol.for('wf.activationFeedback');
  if (window !== top || window[key]) return;
  window[key] = true;
  const controls =
    'a[href],button,input[type=submit],input[type=button],[role=button],[role=link]';
  let activation;
  let pending;

  function clear() {
    if (!pending) return;
    clearTimeout(pending.timer);
    clearTimeout(pending.expiry);
    pending.observer?.disconnect();
    pending.events.abort();
    pending.mask?.cancel();
    pending.indicator?.remove();
    pending = null;
  }

  // Use the existing glyph slot. Never mask a cover, diagram or trailing menu.
  function leadingIcon(target) {
    if (!target) return null;
    const bounds = target.getBoundingClientRect();
    const onlyIcon = !target.innerText?.trim();
    for (const icon of target.querySelectorAll('svg,img')) {
      const rect = icon.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10 || rect.width > 44 || rect.height > 44)
        continue;
      if (
        !onlyIcon &&
        rect.left + rect.width / 2 > bounds.left + Math.min(64, bounds.width / 2)
      )
        continue;
      if (icon.closest(controls) === target) return icon;
    }
    return null;
  }

  function display(job) {
    const { target, events } = job;
    const icon = leadingIcon(target);
    const underline = target && !icon;
    const indicator = document.createElement('div');
    job.indicator = indicator;
    indicator.dataset.wfSpinner = '';
    indicator.setAttribute('role', 'status');
    Object.assign(indicator.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '2147483646',
      width: '20px',
      height: '20px',
      margin: '0',
      padding: '0',
      border: '0',
      borderRadius: '50%',
      color: 'CanvasText',
      background: 'transparent',
      inset: 'auto',
      boxSizing: 'border-box',
    });
    const message = document.createElement('span');
    Object.assign(message.style, {
      position: 'absolute',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      clipPath: 'inset(50%)',
    });
    const wheel = document.createElement('span');
    Object.assign(wheel.style, { display: 'block', width: '20px', height: '20px' });
    for (let i = 0; i < 8; i++) {
      const ray = document.createElement('span');
      Object.assign(ray.style, {
        position: 'absolute',
        top: '0',
        left: '9px',
        width: '2px',
        height: '6px',
        borderRadius: '2px',
        background: 'currentColor',
        opacity: String(0.14 + i * 0.12),
        transformOrigin: '1px 10px',
        transform: 'rotate(' + i * 45 + 'deg)',
      });
      wheel.append(ray);
    }
    if (icon) {
      // A cancellable effect preserves the SVG box, the link's accessible name and its CSS.
      job.mask = icon.animate([{ opacity: 0 }, { opacity: 0 }], {
        duration: 1,
        fill: 'both',
      });
    }
    if (underline) {
      Object.assign(indicator.style, {
        height: '2px',
        borderRadius: '2px',
        background: 'currentColor',
      });
    } else {
      indicator.append(wheel);
    }
    indicator.append(message);
    (target?.closest('dialog[open],[popover]') || document.body).append(indicator);
    message.textContent = job.navigation ? 'Opening page' : 'Working';
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const animate = () => {
      if (underline) {
        indicator.getAnimations().forEach((animation) => animation.cancel());
        if (!motion.matches)
          indicator.animate([{ opacity: 0.4 }, { opacity: 1 }], {
            duration: 650,
            direction: 'alternate',
            iterations: Infinity,
          });
        return;
      }
      wheel.getAnimations().forEach((animation) => animation.cancel());
      if (!motion.matches)
        wheel.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
          duration: 850,
          iterations: Infinity,
          easing: 'steps(8)',
        });
    };
    animate();
    motion.addEventListener('change', animate, { signal: events.signal });

    function place() {
      const rect = (icon || target)?.getBoundingClientRect();
      if (target && (!rect.width || !rect.height || !target.isConnected)) return clear();
      const width = underline ? Math.min(26, rect.width) : 20;
      const x = rect ? rect.left + (rect.width - width) / 2 : (innerWidth - width) / 2;
      const y = underline ? rect.bottom - 3 : rect ? rect.top + (rect.height - 20) / 2 : 42;
      if (target) indicator.style.color = getComputedStyle(icon || target).color;
      indicator.style.width = width + 'px';
      indicator.style.left = x + 'px';
      indicator.style.top = y + 'px';
      // A transformed ancestor can establish a different origin for fixed elements.
      const actual = indicator.getBoundingClientRect();
      if (Math.abs(actual.left - x) > 0.5)
        indicator.style.left = 2 * x - actual.left + 'px';
      if (Math.abs(actual.top - y) > 0.5) indicator.style.top = 2 * y - actual.top + 'px';
    }
    place();
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', place, {
      signal: events.signal,
    });
    for (const type of ['scroll', 'resize'])
      window.addEventListener(type, place, {
        capture: true,
        passive: true,
        signal: events.signal,
      });
  }

  function begin(target, navigation, started = performance.now()) {
    clear();
    const job = (pending = { target, navigation, events: new AbortController() });
    job.timer = setTimeout(
      () => {
        if (target && (!target.isConnected || !target.getClientRects().length))
          return clear();
        if (!navigation && target.ariaBusy !== 'true') return clear();
        display(job);
        if (!navigation) {
          job.observer = new MutationObserver(() => {
            if (
              !target.isConnected ||
              target.ariaBusy !== 'true' ||
              !target.getClientRects().length
            )
              clear();
          });
          job.observer.observe(target, {
            attributes: true,
            attributeFilter: ['aria-busy'],
          });
          job.observer.observe(document.body, { childList: true, subtree: true });
        }
      },
      Math.max(0, Math.ceil(300 - (performance.now() - started))),
    );
    if (navigation) job.expiry = setTimeout(clear, 30000);
  }

  function activate(event) {
    const target = event.submitter || event.target.closest?.(controls);
    if (
      !target ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.button > 0 ||
      target.matches(':disabled,[aria-disabled=true],[download]') ||
      (target.target && target.target !== '_self')
    )
      return;
    const current = (activation = { target, started: performance.now() });
    if (pending?.navigation) clear();
    // Check after dispatch so cancelled links and instant controls stay quiet.
    setTimeout(() => {
      if (activation !== current || current.navigating) return;
      if (target.ariaBusy === 'true' || target.matches('a[href^="#"]')) {
        return begin(target, false, current.started);
      }
      if ((event.defaultPrevented && !current.sound) || !target.matches('a[href]')) return;
      let url;
      try {
        url = new URL(target.href, location.href);
      } catch {
        return;
      }
      if (
        !/^https?:$/.test(url.protocol) ||
        (url.origin === location.origin &&
          url.pathname === location.pathname &&
          url.search === location.search)
      )
        return;
      begin(target, true, current.started);
    }, 0);
  }
  document.addEventListener('click', activate, true);
  document.addEventListener('submit', activate, true);
  document.addEventListener('wf-link-sound', (event) => {
    if (activation?.target === event.target) activation.sound = true;
  });
  window.navigation?.addEventListener('navigate', (event) => {
    if (
      event.hashChange ||
      event.destination.sameDocument ||
      event.downloadRequest != null ||
      !/^https?:/.test(event.destination.url) ||
      event.defaultPrevented
    )
      return;
    const recent =
      activation &&
      performance.now() - activation.started < 250 &&
      event.navigationType !== 'traverse';
    if (recent) activation.navigating = true;
    begin(
      recent ? activation.target : event.sourceElement || null,
      true,
      recent ? activation.started : undefined,
    );
  });
  const reset = () => {
    activation = null;
    clear();
  };
  for (const type of ['pagehide', 'pageshow']) window.addEventListener(type, reset);
  for (const type of ['navigateerror', 'navigatesuccess'])
    window.navigation?.addEventListener(type, () => {
      if (pending?.navigation) reset();
    });
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') reset();
    },
    true,
  );
})();

// Keep browser history and scroll restoration native. Only hint the direction
// when the browser supplies a same-origin navigation and transition.
(() => {
  if (
    window !== top ||
    !window.navigation ||
    !window.PageRevealEvent ||
    window[Symbol.for('wf.travel')]
  )
    return;
  window[Symbol.for('wf.travel')] = true;
  function direction(transition, activation) {
    if (!transition || !activation?.from || !activation.entry) return;
    const delta = activation.entry.index - activation.from.index;
    if (!delta || activation.from.index < 0 || activation.entry.index < 0) return;
    const root = document.documentElement;
    root.dataset.wfTravel = delta < 0 ? 'back' : 'forward';
    transition.finished.finally(() => delete root.dataset.wfTravel).catch(() => {});
  }
  window.addEventListener('pageswap', (e) => direction(e.viewTransition, e.activation));
  window.addEventListener('pagereveal', (e) =>
    direction(e.viewTransition, navigation.activation),
  );
})();
