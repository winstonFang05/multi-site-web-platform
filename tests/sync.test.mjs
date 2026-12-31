import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createCloudStore } from '../packages/browser-core/sync.mjs';
import { mergeProgress } from '../packages/contracts/progress.mjs';

const key = 'course:progress:v1';
function harness(t, reply, options = {}) {
  const saved = new Map();
  const calls = [];
  const statuses = [];
  const changes = [];
  const bindings = {
    localStorage: {
      getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value),
    },
    fetch: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, body });
      return reply(body, init);
    },
  };
  for (const [name, value] of Object.entries(bindings)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
  }
  const create = () =>
    createCloudStore({
      key,
      storageKey: 'owner',
      initialValue: { completed: 0 },
      merge: mergeProgress,
      isEmpty: (value) => value.completed === 0,
      onChange: (value) => changes.push(value.completed),
      onStatus: (status) => statuses.push(status.state),
      ...options,
    });
  return { create, saved, calls, statuses, changes };
}
const row = (revision, n) => ({ key, revision, value: JSON.stringify({ completed: n }) });
const read = (...records) => Response.json({ records });
const written = (record, status = 200) => Response.json({ record }, { status });

test('merging milestones is commutative, associative and idempotent', () => {
  for (let x = 0; x <= 3; x++)
    for (let y = 0; y <= 3; y++)
      for (let z = 0; z <= 3; z++) {
        const [a, b, c] = [x, y, z].map((completed) => ({ completed }));
        assert.deepEqual(mergeProgress(a, b), mergeProgress(b, a));
        assert.deepEqual(mergeProgress(a, a), a);
        assert.deepEqual(
          mergeProgress(mergeProgress(a, b), c),
          mergeProgress(a, mergeProgress(b, c)),
        );
      }
});
test('simultaneous initial pulls share only the exact requested key', async (t) => {
  const { create, calls } = harness(t, () => read(row(2, 1)));
  const first = create(),
    second = create();
  await Promise.all([first.pull(), second.pull()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/user-state?key=' + encodeURIComponent(key));
  assert.deepEqual(first.get(), second.get());
});
test('a newer remote milestone wins a stale write without a redundant retry', async (t) => {
  const { create, calls, statuses, saved } = harness(t, (body) =>
    body ? written(row(3, 3), 409) : read(row(1, 1)),
  );
  const store = create();
  await store.pull();
  store.set({ completed: 2 });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.revision, 1);
  assert.deepEqual(store.get(), { completed: 3 });
  assert.equal(JSON.parse(saved.get('owner')).completed, 3);
  assert.equal(statuses.at(-1), 'synced');
});
test('a higher local edit retries using the exact revision from a conflict', async (t) => {
  const { create, calls, statuses } = harness(t, (body) => {
    if (!body) return read();
    if (body.revision === 0) return written(row(1, 1), 409);
    return written(row(2, 3));
  });
  const store = create();
  await store.pull();
  store.set({ completed: 3 });
  await tick();
  assert.deepEqual(
    calls.slice(1).map((call) => call.body.revision),
    [0, 1],
  );
  assert.equal(statuses.at(-1), 'synced');
});
test('an edit made during an in-flight write survives its older acknowledgement', async (t) => {
  const gate = Promise.withResolvers();
  let persisted;
  const { create, calls } = harness(t, (body) => {
    if (!body) return persisted ? read(persisted) : read();
    if (body.revision === 0) return gate.promise;
    persisted = row(2, 2);
    return written(persisted);
  });
  const store = create();
  await store.pull();
  store.set({ completed: 1 });
  store.set({ completed: 2 });
  gate.resolve(written(row(1, 1)));
  await tick();
  assert.deepEqual(
    calls.filter((call) => call.body).map((call) => JSON.parse(call.body.value).completed),
    [1, 2],
  );
  assert.equal(store.get().completed, 2);
});
test('a delayed initial read merges an edit made while the connection is opening', async (t) => {
  const gate = Promise.withResolvers();
  let persisted;
  const { create, calls } = harness(t, (body) => {
    if (!body) return persisted ? read(persisted) : gate.promise;
    persisted = row(2, 2);
    return written(persisted);
  });
  const store = create();
  const first = store.pull();
  store.set({ completed: 2 });
  gate.resolve(read(row(1, 1)));
  await first;
  await tick();
  assert.equal(store.get().completed, 2);
  assert.equal(calls[1].body.revision, 1);
});
test('authorization failures stop cloud writes and preserve the local edit', async (t) => {
  const { create, statuses, calls } = harness(t, () => new Response(null, { status: 403 }));
  const store = create();
  await store.pull();
  store.set({ completed: 1 });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(store.get().completed, 1);
  assert.equal(statuses.at(-1), 'local');
});
test('a lost response followed by a duplicate write converges after retry', async (t) => {
  let committed;
  const { create, statuses } = harness(t, (body) => {
    if (!body) return read();
    if (committed) return written(committed, 409);
    committed = row(1, 1);
    throw new Error('reply lost');
  });
  const store = create();
  await store.pull();
  store.set({ completed: 1 });
  await tick();
  assert.equal(statuses.at(-1), 'offline');
  store.retry();
  await tick();
  assert.equal(statuses.at(-1), 'synced');
});
test('malformed success responses never acknowledge edits', async (t) => {
  let valid = false;
  const { create, statuses } = harness(t, (body) =>
    !body ? read() : valid ? written(row(1, 1)) : Response.json({}),
  );
  const store = create();
  await store.pull();
  store.set({ completed: 1 });
  await tick();
  assert.equal(statuses.at(-1), 'offline');
  valid = true;
  store.retry();
  await tick();
  assert.equal(statuses.at(-1), 'synced');
});

test('a same-revision conflict reconciles a higher server milestone without resubmission', async (t) => {
  const { create, calls, statuses } = harness(t, (body) =>
    body ? written(row(1, 3), 409) : read(row(1, 1)),
  );
  const store = create();
  await store.pull();
  store.set({ completed: 2 });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(store.get().completed, 3);
  assert.equal(statuses.at(-1), 'synced');
});

test('a late local step cannot rewind the UI or manufacture a new revision', async (t) => {
  const { create, calls, statuses } = harness(t, (body) =>
    body ? Response.json({ unchanged: true, record: row(1, 2) }) : read(row(1, 2)),
  );
  const store = create();
  await store.pull();
  store.set({ completed: 1 });
  await tick();
  assert.equal(store.get().completed, 2);
  assert.equal(JSON.parse(calls[1].body.value).completed, 2);
  assert.equal(statuses.at(-1), 'synced');
});

test('a malformed conflict cannot clear an outstanding edit', async (t) => {
  let valid = false;
  const { create, statuses, calls } = harness(t, (body) =>
    !body
      ? read()
      : valid
        ? written(row(1, 1))
        : written({ revision: 22, value: '{' }, 409),
  );
  const store = create();
  await store.pull();
  store.set({ completed: 1 });
  await tick();
  assert.equal(statuses.at(-1), 'offline');
  valid = true;
  store.retry();
  await tick();
  assert.equal(calls.at(-1).body.revision, 0);
  assert.equal(statuses.at(-1), 'synced');
});

test('a queued refresh keeps exclusive ownership while a new edit arrives', async (t) => {
  const first = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  let reads = 0;
  let saved;
  const { create, calls, statuses } = harness(t, (body) => {
    if (!body) {
      reads++;
      if (reads === 1) return first.promise;
      if (reads === 2) return refresh.promise;
      return read(saved);
    }
    saved = row(body.revision + 1, JSON.parse(body.value).completed);
    return written(saved);
  });
  const store = create();
  const pending = store.pull();
  store.set({ completed: 1 });
  store.retry();
  first.resolve(read());
  await tick();
  assert.equal(reads, 2);
  const before = calls.length;
  store.set({ completed: 2 });
  await tick();
  const during = calls.length;
  refresh.resolve(read(row(1, 1)));
  await pending;
  await tick();
  assert.equal(during, before, 'no write can overlap the pending refresh');
  assert.deepEqual(
    calls.filter((c) => c.body).map((c) => c.body.revision),
    [0, 1],
  );
  assert.equal(statuses.at(-1), 'synced');
  assert.equal(store.get().completed, 2);
});
