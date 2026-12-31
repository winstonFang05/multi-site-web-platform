import { createHash, randomBytes } from 'node:crypto';
import { sessionSeconds } from '../../packages/contracts/sso-config.mjs';

export const random = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const now = () => Math.floor(Date.now() / 1000);

export function sessionRepository(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, sites TEXT NOT NULL, revoked INTEGER,
      credential TEXT UNIQUE, public_key BLOB, counter INTEGER
    );
    CREATE TABLE IF NOT EXISTS invites (
      hash TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES people(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES people(id), host TEXT NOT NULL,
      family TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
    CREATE INDEX IF NOT EXISTS sessions_family_host_expiry ON sessions(family,host,expires);
    CREATE TABLE IF NOT EXISTS exchanges (
      hash TEXT PRIMARY KEY, family TEXT NOT NULL, state TEXT NOT NULL, host TEXT NOT NULL,
      target TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);
  const stmts = {
    person: db.prepare('SELECT * FROM people WHERE id=? AND revoked IS NULL'),
    credential: db.prepare('SELECT * FROM people WHERE credential=? AND revoked IS NULL'),
    invite: db.prepare(
      'SELECT p.* FROM invites i JOIN people p ON p.id=i.person WHERE i.hash=? AND i.expires>? AND p.revoked IS NULL AND p.credential IS NULL',
    ),
    insertPerson: db.prepare('INSERT INTO people (id,label,sites) VALUES (?,?,?)'),
    insertInvite: db.prepare('INSERT INTO invites VALUES (?,?,?)'),
    enrollOwner: db.prepare(
      'INSERT OR IGNORE INTO people (id,label,sites,credential,public_key,counter) VALUES (?,?,?,?,?,?)',
    ),
    enrollGuest: db.prepare(
      'UPDATE people SET credential=?,public_key=?,counter=? WHERE id=? AND revoked IS NULL AND credential IS NULL AND EXISTS (SELECT 1 FROM invites WHERE person=? AND expires>?)',
    ),
    updateCounter: db.prepare(
      'UPDATE people SET counter=? WHERE id=? AND counter=? AND revoked IS NULL',
    ),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires<=?'),
    insertSession: db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)'),
    session: db.prepare(
      'SELECT s.*,p.sites FROM sessions s JOIN people p ON p.id=s.person WHERE s.hash=? AND s.host=? AND s.expires>? AND p.revoked IS NULL',
    ),
    pruneExchanges: db.prepare('DELETE FROM exchanges WHERE expires<=?'),
    insertExchange: db.prepare('INSERT INTO exchanges VALUES (?,?,?,?,?,?)'),
    consumeExchange: db.prepare(
      'DELETE FROM exchanges WHERE hash=? AND host=? AND state=? AND expires>? RETURNING *',
    ),
    familySession: db.prepare(
      'SELECT s.*,p.sites FROM sessions s JOIN people p ON p.id=s.person WHERE family=? AND host=? AND expires>? AND p.revoked IS NULL',
    ),
    revoke: db.prepare(
      "UPDATE people SET revoked=? WHERE id=? AND id<>'owner' AND revoked IS NULL",
    ),
    logout: db.prepare('DELETE FROM sessions WHERE family=?'),
    guests: db.prepare(
      "SELECT id,label,sites,revoked,credential IS NOT NULL AS enrolled FROM people WHERE id<>'owner' ORDER BY rowid DESC",
    ),
  };
  let lastSessionPrune = 0;
  let lastExchangePrune = 0;
  return {
    person: (id) => stmts.person.get(id),
    credential: (id) => stmts.credential.get(id),
    invite: (token) => stmts.invite.get(digest(token), now()),
    createInvite(label, sites) {
      const id = random();
      const token = random();
      db.exec('BEGIN IMMEDIATE');
      try {
        stmts.insertPerson.run(id, label, JSON.stringify(sites));
        stmts.insertInvite.run(digest(token), id, now() + 24 * 60 * 60);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return token;
    },
    enroll(id, label, sites, credential) {
      if (id === 'owner') {
        return (
          stmts.enrollOwner.run(
            id,
            label,
            JSON.stringify(sites),
            credential.id,
            credential.publicKey,
            credential.counter,
          ).changes === 1
        );
      }
      return (
        stmts.enrollGuest.run(
          credential.id,
          credential.publicKey,
          credential.counter,
          id,
          id,
          now(),
        ).changes === 1
      );
    },
    updateCounter(id, previous, next) {
      return stmts.updateCounter.run(next, id, previous).changes === 1;
    },
    signin(person, host) {
      const time = now();
      return this.makeSession(person, host, random(), time + sessionSeconds);
    },
    makeSession(person, host, family, expires) {
      const token = random();
      const time = now();
      if (time - lastSessionPrune >= 60) {
        lastSessionPrune = time;
        stmts.pruneSessions.run(time);
      }
      stmts.insertSession.run(digest(token), person, host, family, expires);
      return { token, expires };
    },
    session(token, host) {
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return;
      return stmts.session.get(digest(token), host, now());
    },
    exchange(session, host, target, state) {
      const code = random();
      const time = now();
      if (time - lastExchangePrune >= 60) {
        lastExchangePrune = time;
        stmts.pruneExchanges.run(time);
      }
      stmts.insertExchange.run(
        digest(code),
        session.family,
        state,
        host,
        target,
        time + 45,
      );
      return code;
    },
    consume(code, host, state, authHost) {
      const entry = stmts.consumeExchange.get(digest(code), host, state, now());
      if (!entry) return;
      const session = stmts.familySession.get(entry.family, authHost, now());
      if (session) return { session, target: entry.target };
    },
    revoke(id) {
      return stmts.revoke.run(now(), id).changes === 1;
    },
    logout(family) {
      stmts.logout.run(family);
    },
    guests() {
      return stmts.guests.all().map((row) => ({ ...row, sites: JSON.parse(row.sites) }));
    },
  };
}
