import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPreloadProgress,
  currentJob,
  jobKey,
  resumable,
  storeJob,
} from '../../browser-core/preload.mjs';

function replace(t, name, value) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() =>
    prior ? Object.defineProperty(globalThis, name, prior) : delete globalThis[name],
  );
}

test('progress shares the v1 snapshot, expires stale work and keeps unfinished repairs', (t) => {
  const values = new Map();
  replace(t, 'localStorage', {
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
  });
  values.set(jobKey, 'not json');
  assert.equal(currentJob(), undefined);
  storeJob({ started: Date.now() - 7 * 86400000, done: false });
  assert.equal(currentJob(), undefined);
  const repair = { id: 'old', started: Date.now(), done: true, failed: true };
  storeJob(repair);
  assert.deepEqual(currentJob(), repair);
  assert.ok(resumable(currentJob()));
  storeJob({ ...repair, failed: false });
  assert.ok(!resumable(currentJob()));
});

test('inline and floating meters animate once, never rewind, and finish warm verification immediately', (t) => {
  const motion = { matches: false },
    frames = new Map();
  replace(t, 'matchMedia', () => motion);
  replace(t, 'requestAnimationFrame', (fn) => {
    frames.set(fn, fn);
    return fn;
  });
  replace(t, 'cancelAnimationFrame', (id) => frames.delete(id));
  const tick = () => {
    const work = [...frames.values()];
    frames.clear();
    for (const advance of work) advance(performance.now() + 200);
  };
  let shown,
    completions = 0;
  const progress = createPreloadProgress(
    (value) => {
      shown = value;
    },
    null,
    () => completions++,
  );
  progress.update({ id: 'first', percent: 45 });
  const [frame] = frames.values();
  progress.update({ id: 'first', percent: 45 });
  assert.deepEqual([...frames.values()], [frame]);
  tick();
  assert.equal(shown, 45);
  progress.update({ id: 'first', percent: 4 });
  assert.equal(shown, 45);
  progress.update({ id: 'first', percent: 100, done: true, report: { complete: false } });
  tick();
  assert.equal(shown, 99);
  progress.update({ id: 'first', done: true, received: 1, report: { complete: true } });
  progress.update({ started: 123, percent: 0 });
  tick();
  assert.equal(completions, 0);
  assert.equal(shown, 0);
  progress.update({ started: 123, failed: false, done: true, received: 0 });
  assert.equal(shown, 100);
  assert.equal(completions, 1);
  assert.equal(frames.size, 0);
  motion.matches = true;
  progress.update({ id: 'second', percent: 61 });
  assert.equal(shown, 61);
  assert.equal(frames.size, 0);
});
