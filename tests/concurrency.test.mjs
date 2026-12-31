import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { keys } from '../packages/contracts/progress.mjs';
import { sessionRepository } from '../services/identity/session-store.mjs';
import { userStateRepository } from '../services/identity/repositories/user-state.mjs';

test(
  'four independent SQLite writers converge across 100 contested lessons',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lesson-writers-'));
    const file = join(root, 'state.sqlite');
    const db = new DatabaseSync(file);
    const workers = [];
    t.after(async () => {
      await Promise.all(workers.map((w) => w.terminate()));
      db.close();
      await rm(root, { recursive: true, force: true });
    });
    const sessions = sessionRepository(db);
    const state = userStateRepository(db);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    for (let n = 0; n < 4; n++) {
      const worker = new Worker(new URL('./sqlite-writer.mjs', import.meta.url), {
        workerData: file,
      });
      workers.push(worker);
      await once(worker, 'message');
    }
    for (let round = 0; round < 100; round++) {
      const person = sessions.invite(sessions.createInvite('Fixture', [])).id;
      const key = round % 2 === 0 ? keys.course : keys.piano;
      const traces = await Promise.all(
        workers.map(async (worker, i) => {
          const completed = [1, 2, 3, 3][(round + i) % 4];
          const reply = once(worker, 'message');
          worker.postMessage({ person, key, completed });
          const [attempts] = await reply;
          assert.ok(JSON.parse(attempts.at(-1).record.value).completed >= completed);
          return attempts;
        }),
      );
      const writes = traces
        .flat()
        .filter((r) => !r.conflict)
        .sort((a, b) => a.record.revision - b.record.revision);
      assert.equal(traces.filter(([r]) => !r.conflict).length, 1);
      let highest = 0;
      for (const [i, { record, base }] of writes.entries()) {
        assert.equal(base, i);
        assert.equal(record.revision, i + 1);
        assert.ok(JSON.parse(record.value).completed > highest);
        highest = JSON.parse(record.value).completed;
      }
      assert.equal(highest, 3);
      for (const r of traces.flat().filter((r) => r.conflict)) {
        assert.ok(r.record.revision > r.base);
        assert.deepEqual(r.record, writes[r.record.revision - 1].record);
      }
      assert.deepEqual(
        { ...state.userStateList(person, { key })[0] },
        { key, ...writes.at(-1).record },
      );
    }
  },
);
