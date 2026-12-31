import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildSite } from '../build.mjs';
import { compileReadAhead, installReadAhead } from '../read-ahead.mjs';

function browser() {
  let now = 0;
  const events = {},
    timers = new Map(),
    connection = {};
  const addEventListener = (name, fn) => {
    events[name] = fn;
  };
  const window = { addEventListener },
    document = { addEventListener };
  window.top = window;
  const navigator = { connection };
  runInNewContext('(' + installReadAhead + ')([])', {
    window,
    document,
    navigator,
    AbortController,
    Date: { now: () => now },
    setTimeout(fn, delay) {
      timers.set(fn, now + delay);
      return fn;
    },
    clearTimeout(fn) {
      timers.delete(fn);
    },
  });
  async function tick(ms) {
    now += ms;
    for (const [fn, due] of timers) if (due <= now && timers.delete(fn)) fn();
    await new Promise((resolve) => setImmediate(resolve));
  }
  return {
    ...window[Symbol.for('wf.readAhead')],
    events,
    tick,
    connection,
    navigator,
    document,
  };
}

test('new directory site opts in through config and tracks revised assets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ahead-'));
  const prior = process.env.DEMO_BUILD_CACHE;
  process.env.DEMO_BUILD_CACHE = join(root, 'cache');
  t.after(async () => {
    if (prior === undefined) delete process.env.DEMO_BUILD_CACHE;
    else process.env.DEMO_BUILD_CACHE = prior;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, 'sample');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(
    join(dir, 'site.config.mjs'),
    `export default { adapter:"directory", access:"private-origin", url:"https://sample.invalid/demo/",
      readAhead:{"/app.js":[{kind:"next",path:"/next.js"}]} };`,
  );
  await writeFile(
    join(dir, 'src/index.html'),
    '<!doctype html><script type="module" src="./app.js"></script>',
  );
  await writeFile(join(dir, 'src/app.js'), 'export const value = 1;');
  let previous;
  for (const n of [1, 2]) {
    await writeFile(join(dir, 'src/next.js'), 'export const item = ' + n);
    const { files } = await buildSite('sample', root);
    const entry = files['/app.js'].alias;
    const text = await readFile(join(dir, '.site-build', entry), 'utf8');
    assert.ok(text.includes('/demo' + files['/next.js'].alias));
    assert.notEqual(entry, previous);
    previous = entry;
  }
});

test('compiler refuses unsafe paths, unversioned assets and excessive bytes', async () => {
  for (const path of [
    '//remote/a.js',
    '/api/edit.js',
    '/../x.js',
    '/a.js?q',
    '/a.html',
    '/big.js',
    '/plain.js',
  ]) {
    const nodes = new Map([[path, { bytes: path === '/big.js' ? 131073 : 1 }]]);
    await assert.rejects(
      compileReadAhead(
        [{ path, kind: 'next' }],
        { dependencies: new Set() },
        nodes,
        async () => (path === '/plain.js' ? path : '/ok.123.js'),
        '/',
      ),
      /local static|versioned|page budget/,
    );
  }
});

test('idle after load, single flight, serial queue and foreground priority', async () => {
  const b = browser(),
    seen = [];
  let done;
  b.queue(
    'a',
    () =>
      new Promise((resolve) => {
        seen.push('a');
        done = resolve;
      }),
  );
  b.queue('a', () => seen.push('duplicate'));
  b.queue('b', () => seen.push('b'));
  b.queue('c', () => seen.push('c'));
  await b.tick(500);
  b.events.load();
  await b.tick(399);
  assert.deepEqual(seen, []);
  await b.tick(1);
  const pending = b.take('a');
  assert.equal(b.take('b'), undefined);
  await b.tick(100);
  assert.deepEqual(seen, ['a']);
  done(9);
  assert.equal(await pending, 9);
  await b.tick(40);
  assert.deepEqual(seen, ['a', 'c']);
});

test('hidden, prerendering, offline, save-data and 2G defer speculative work', async () => {
  for (const [object, key, value] of [
    ['document', 'hidden', true],
    ['document', 'prerendering', true],
    ['navigator', 'onLine', false],
    ['connection', 'saveData', true],
    ['connection', 'effectiveType', 'slow-2g'],
  ]) {
    const b = browser();
    let calls = 0;
    b[object][key] = value;
    b.queue('x', () => ++calls);
    b.events.load();
    await b.tick(500);
    assert.equal(calls, 0);
    delete b[object][key];
    b.events.visibilitychange();
    await b.tick(40);
    assert.equal(calls, 1);
  }
});

test('expired or invalidated responses are never reused', async () => {
  const b = browser();
  b.events.load();
  b.queue('x', () => 1, 50);
  await b.tick(400);
  await b.tick(50);
  assert.equal(b.take('x'), undefined);
  b.queue('x', () => 2, 50);
  await b.tick(400);
  b.discard('x');
  assert.equal(b.take('x'), undefined);
});

test('errors release the queue and pagehide cancels outstanding reads', async () => {
  const b = browser();
  let signal;
  b.queue('bad', () => {
    throw Error();
  });
  b.queue('next', (s) => {
    signal = s;
  });
  b.events.load();
  await b.tick(400);
  assert.equal(b.take('bad'), undefined);
  await b.tick(40);
  b.events.pagehide();
  assert.ok(signal.aborted);
  assert.equal(b.take('next'), undefined);
});

test('reconnecting in place resumes exactly one deferred fetch without a tab switch', async () => {
  const b = browser();
  let calls = 0;
  b.navigator.onLine = false;
  b.queue('next', () => ++calls);
  b.events.load();
  await b.tick(500);
  assert.equal(calls, 0);
  b.navigator.onLine = true;
  b.events.online();
  b.events.online();
  await b.tick(40);
  await b.tick(1000);
  assert.equal(calls, 1);
});
