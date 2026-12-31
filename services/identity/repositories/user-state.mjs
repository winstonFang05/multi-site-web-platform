export function userStateRepository(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_state (
      person TEXT NOT NULL REFERENCES people(id), key TEXT NOT NULL,
      revision INTEGER NOT NULL, generation INTEGER NOT NULL, value TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(person, key)
    );
  `);
  const listByKey = db.prepare(
    'SELECT key,revision,generation,value,updated_at FROM user_state WHERE person=? AND key=?',
  );
  const listByPrefix = db.prepare(
    'SELECT key,revision,generation,value,updated_at FROM user_state WHERE person=? AND key >= ? AND key < ?',
  );
  const listAll = db.prepare(
    'SELECT key,revision,generation,value,updated_at FROM user_state WHERE person=?',
  );
  const readOne = db.prepare(
    'SELECT revision,generation,value,updated_at FROM user_state WHERE person=? AND key=?',
  );
  const upsertOne =
    db.prepare(`INSERT INTO user_state VALUES (?,?,?,?,?,?) ON CONFLICT(person,key)
    DO UPDATE SET revision=excluded.revision,generation=excluded.generation,value=excluded.value,updated_at=excluded.updated_at`);
  return {
    userStateList(person, { key, prefix } = {}) {
      if (key) return listByKey.all(person, key);
      if (prefix) return listByPrefix.all(person, prefix, prefix + '\uffff');
      return listAll.all(person);
    },
    userStateWrite(person, key, revision, value, reset) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const old = readOne.get(person, key);
        if ((old?.revision ?? 0) !== revision) {
          db.exec('ROLLBACK');
          return {
            conflict: true,
            record: old ?? { revision: 0, generation: 0, value: null, updated_at: 0 },
          };
        }
        const updated_at = Math.floor(Date.now() / 1000);
        const next = {
          revision: revision + 1,
          generation: (old?.generation ?? 0) + (reset ? 1 : 0),
          value,
          updated_at,
        };
        upsertOne.run(person, key, next.revision, next.generation, value, updated_at);
        db.exec('COMMIT');
        return { record: next };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
