// This file can also run against the original public schema. Collect all
// failures before asserting so a single bad pair cannot hide the pattern.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sessionRepository } from '../services/identity/session-store.mjs';
import { userStateRepository } from '../services/identity/repositories/user-state.mjs';
import { keys } from '../services/identity/state.mjs';

for (const key of Object.values(keys)) {
  test(
    key + ' preserves the highest milestone across every pair of valid submissions',
    (t) => {
      const sql = new DatabaseSync(':memory:');
      t.after(() => sql.close());
      const sessions = sessionRepository(sql);
      const db = userStateRepository(sql);
      const failures = {
        regressions: 0,
        duplicateWrites: 0,
        missedAdvances: 0,
        acceptedStale: 0,
      };
      for (let initial = 0; initial <= 3; initial++) {
        for (let incoming = 0; incoming <= 3; incoming++) {
          const id = sessions.invite(sessions.createInvite('Fixture', [])).id;
          const write = (revision, completed) =>
            db.userStateWrite(id, key, revision, JSON.stringify({ completed }), false);
          const winner = write(0, initial).record;
          if (!write(0, incoming).conflict) failures.acceptedStale++;
          const result = write(winner.revision, incoming);
          const [saved] = db.userStateList(id, { key });
          const actual = JSON.parse(saved.value).completed;
          if (
            incoming < initial &&
            (!result.conflict || actual !== initial || saved.revision !== 1)
          )
            failures.regressions++;
          if (
            incoming === initial &&
            (!result.unchanged || actual !== initial || saved.revision !== 1)
          )
            failures.duplicateWrites++;
          if (
            incoming > initial &&
            (result.conflict ||
              result.unchanged ||
              actual !== incoming ||
              saved.revision !== 2)
          )
            failures.missedAdvances++;
          assert.equal(sql.isTransaction, false);
        }
      }
      assert.deepEqual(failures, {
        regressions: 0,
        duplicateWrites: 0,
        missedAdvances: 0,
        acceptedStale: 0,
      });
    },
  );
}
