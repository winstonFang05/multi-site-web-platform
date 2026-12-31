import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(
  new URL('../../browser-core/keyboard.js', import.meta.url),
  'utf8',
);

function scenario(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const clock = t.mock.timers;
  const wheel = new Set();
  const window = new EventTarget();
  window.navigation = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    querySelector: () => null,
    body: { append: (element) => wheel.add(element) },
    createElement: () => ({
      dataset: {},
      style: {},
      append() {},
      setAttribute() {},
      getAnimations: () => [],
      getBoundingClientRect() {
        return { left: parseFloat(this.style.left), top: parseFloat(this.style.top) };
      },
      remove() {
        wheel.delete(this);
      },
    }),
  });
  let mutation;
  class MutationObserver {
    constructor(callback) {
      mutation = callback;
    }
    observe() {}
    disconnect() {
      mutation = undefined;
    }
  }
  const location = new URL('https://example.test/');
  runInNewContext(source, {
    window,
    top: window,
    location,
    document,
    AbortController,
    URL,
    MutationObserver,
    CSS: { supports: () => false },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    getComputedStyle: () => ({ color: 'black' }),
    innerWidth: 390,
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
  });
  const item = {
    href: 'https://example.test/next',
    isConnected: true,
    matches: (selector) => selector === 'a[href]' && !!item.href,
    closest: () => null,
    getClientRects: () => [{}],
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({
      left: 16,
      top: 92,
      bottom: 170,
      width: 358,
      height: 78,
    }),
  };
  document.closest = () => item;
  function click(options = {}) {
    document.dispatchEvent(Object.assign(new Event('click'), options));
    clock.tick(1);
  }
  return { clock, wheel, item, click, window, notify: () => mutation?.() };
}

test('fast navigation, modified clicks and instant controls never display feedback', (t) => {
  const { clock, wheel, window, item, click } = scenario(t);
  click();
  clock.tick(298);
  assert.equal(wheel.size, 0);
  window.dispatchEvent(new Event('pagehide'));
  clock.tick(400);
  assert.equal(wheel.size, 0);
  click({ metaKey: true });
  clock.tick(400);
  assert.equal(wheel.size, 0);
  item.href = '';
  click();
  clock.tick(400);
  assert.equal(wheel.size, 0);
});

test('navigation and browser history each show one indicator and clear on cancellation or return', (t) => {
  const { clock, wheel, window, click } = scenario(t);
  click();
  clock.tick(299);
  assert.equal(wheel.size, 1);
  window.navigation.dispatchEvent(new Event('navigateerror'));
  assert.equal(wheel.size, 0);
  window.navigation.dispatchEvent(
    Object.assign(new Event('navigate'), {
      destination: { url: 'https://example.test/previous' },
      navigationType: 'traverse',
    }),
  );
  clock.tick(300);
  assert.equal(wheel.size, 1);
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(wheel.size, 0);
});

test('busy controls clear on completion even when disabled afterwards', (t) => {
  const { clock, item, click, wheel, notify } = scenario(t);
  item.href = '';
  item.ariaBusy = 'true';
  click();
  clock.tick(299);
  assert.equal(wheel.size, 1);
  item.disabled = true;
  item.ariaBusy = 'false';
  notify();
  assert.equal(wheel.size, 0);
});

test('a slow card or back button replaces its glyph in place until navigation ends', (t) => {
  const { clock, item, click, wheel, window } = scenario(t);
  let masked = false;
  item.innerText = '学习中心';
  for (const left of [45, 205]) {
    if (left === 205) {
      item.innerText = '';
      item.getBoundingClientRect = () => ({ left: 195, top: 111, width: 40, height: 40 });
    }
    item.querySelectorAll = () => [
      {
        closest: () => item,
        getBoundingClientRect: () => ({ left, top: 121, width: 20, height: 20 }),
        animate() {
          masked = true;
          return {
            cancel() {
              masked = false;
            },
          };
        },
      },
    ];
    click();
    clock.tick(300);
    const [indicator] = wheel;
    assert.equal(indicator.style.left, left + 'px');
    assert.equal(indicator.style.top, '121px');
    assert.equal(masked, true);
    window.dispatchEvent(new Event('pageshow'));
    assert.equal(masked, false);
    assert.equal(wheel.size, 0);
  }
});
