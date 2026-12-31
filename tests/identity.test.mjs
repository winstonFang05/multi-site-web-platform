import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  random,
  sessionRepository,
  now,
  digest,
} from '../services/identity/session-store.mjs';
import { createAuthService } from '../services/identity/auth.mjs';
import { hosts, platform } from '../packages/contracts/platform.mjs';
import { sessionSeconds } from '../packages/contracts/sso-config.mjs';
import { userStateRepository } from '../services/identity/repositories/user-state.mjs';
import { keys, validate } from '../services/identity/state.mjs';
const credential = () => ({ id: random(), publicKey: new Uint8Array([1, 2]), counter: 0 });
function setup(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = { ...sessionRepository(sql), ...userStateRepository(sql) };
  const auth = createAuthService({
    db,
    authHost: hosts.homepage,
    origin: new URL(platform.homeUrl),
    rpID: 'localhost',
    guestSites: { [hosts.course]: true },
    ownerOnly: [hosts.piano],
    localCookie: 'sandbox',
    secure: false,
    sessionSeconds,
  });
  return { sql, db, auth };
}

test('invite binds a single registration and is stored only as a digest', (t) => {
  const { db, sql } = setup(t);
  const invite = db.createInvite('Reader', [hosts.course]);
  assert.equal(sql.prepare('SELECT hash FROM invites').get().hash, digest(invite));
  const person = db.invite(invite);
  assert.equal(db.enroll(person.id, 'Ignored', [hosts.piano], credential()), true);
  assert.equal(db.invite(invite), undefined);
  assert.equal(db.enroll(person.id, 'Ignored', [], credential()), false);
  assert.deepEqual(JSON.parse(db.person(person.id).sites), [hosts.course]);
});

test('expired and revoked invitations cannot be completed', (t) => {
  const { db, sql } = setup(t);
  for (const expire of [true, false]) {
    const token = db.createInvite('Reader', [hosts.course]);
    const { id } = db.invite(token);
    if (expire) sql.prepare('UPDATE invites SET expires=? WHERE person=?').run(now(), id);
    else db.revoke(id);
    assert.equal(db.invite(token), undefined);
    assert.equal(db.enroll(id, 'Reader', [], credential()), false);
  }
});

test('only the first registration can enroll the owner', (t) => {
  const { db } = setup(t);
  const key = credential();
  assert.ok(db.enroll('owner', 'Owner', [], key));
  assert.equal(db.enroll('owner', 'Owner', [], credential()), false);
  assert.equal(db.revoke('owner'), false);
  assert.equal(db.person('owner').credential, key.id);
  assert.equal(db.updateCounter('owner', 0, 2), true);
  assert.equal(db.updateCounter('owner', 0, 1), false);
});

test('session tokens are host-bound and one grant can be consumed only once', (t) => {
  const { db, sql } = setup(t);
  db.enroll('owner', 'Owner', [], credential());
  const { token } = db.signin('owner', hosts.homepage);
  const session = db.session(token, hosts.homepage);
  assert.equal(db.session(token, hosts.course), undefined);
  assert.equal(sql.prepare('SELECT hash FROM sessions').get().hash, digest(token));
  const state = random();
  const code = db.exchange(session, hosts.course, '/', state);
  assert.equal(db.consume(code, hosts.piano, state, hosts.homepage), undefined);
  assert.equal(db.consume(code, hosts.course, random(), hosts.homepage), undefined);
  const grant = db.consume(code, hosts.course, state, hosts.homepage);
  assert.equal(grant.session.person, 'owner');
  assert.equal(grant.target, '/');
  assert.equal(db.consume(code, hosts.course, state, hosts.homepage), undefined);
});

test('logout clears sibling sessions and pending grants while preserving another family', (t) => {
  const { db } = setup(t);
  db.enroll('owner', 'Owner', [], credential());
  const first = db.signin('owner', hosts.homepage);
  const other = db.signin('owner', hosts.homepage);
  const session = db.session(first.token, hosts.homepage);
  const child = db.makeSession('owner', hosts.course, session.family, session.expires);
  const state = random();
  const pending = db.exchange(session, hosts.piano, '/', state);
  db.logout(session.family);
  assert.equal(db.session(child.token, hosts.course), undefined);
  assert.equal(db.session(first.token, hosts.homepage), undefined);
  assert.equal(db.consume(pending, hosts.piano, state, hosts.homepage), undefined);
  assert.ok(db.session(other.token, hosts.homepage));
});

test('denied by default for unknown origins and revoked principals', (t) => {
  const { auth, db } = setup(t);
  const id = db.invite(db.createInvite('Reader', [hosts.course])).id;
  const signed = db.signin(id, hosts.homepage);
  const session = db.session(signed.token, hosts.homepage);
  assert.ok(auth.canVisit(session, hosts.course));
  assert.ok(!auth.canVisit(session, hosts.piano));
  assert.ok(!auth.canVisit(session, hosts.course + '.invalid'));
  const grant = db.exchange(session, hosts.course, '/', 'state');
  assert.ok(db.revoke(id));
  assert.equal(db.session(signed.token, hosts.homepage), undefined);
  assert.equal(db.consume(grant, hosts.course, 'state', hosts.homepage), undefined);
});

test('session and grant expiry are exclusive at the deadline', (t) => {
  const { db, sql } = setup(t);
  db.enroll('owner', 'Owner', [], credential());
  const old = db.makeSession('owner', hosts.course, random(), now());
  assert.equal(db.session(old.token, hosts.course), undefined);
  const { token } = db.signin('owner', hosts.homepage);
  const session = db.session(token, hosts.homepage);
  const grant = db.exchange(session, hosts.course, '/', 'state');
  sql.prepare('UPDATE exchanges SET expires=?').run(now());
  assert.equal(db.consume(grant, hosts.course, 'state', hosts.homepage), undefined);
});

test('an invalid assertion consumes the pending challenge before verification', async (t) => {
  const { db, auth } = setup(t);
  const key = credential();
  db.enroll('owner', 'Owner', [], key);
  let calls = 0,
    body;
  const { routes } = auth.authRoutes({
    generateAuthenticationOptions: async () => ({ challenge: random() }),
    verifyAuthenticationResponse: async (options) => {
      calls++;
      assert.equal(options.expectedOrigin, new URL(platform.homeUrl).origin);
      assert.equal(options.expectedRPID, 'localhost');
      assert.ok(options.requireUserVerification);
      assert.equal(options.expectedChallenge, body.options.challenge);
      return { verified: false };
    },
  });
  const res = {
    writeHead() {},
    end(value) {
      body = JSON.parse(value);
    },
  };
  await routes['/api/login/start']({}, res, { headers: {} });
  const finish = () =>
    routes['/api/login/finish']({ id: body.id, credential: key }, res, { headers: {} });
  await assert.rejects(finish(), { status: 403 });
  await assert.rejects(finish(), { status: 400 });
  assert.equal(calls, 1);
});

test('fixed-window rate limits are scoped to action and caller', (t) => {
  const { auth } = setup(t);
  auth.checkRate('signup', 'one', 1);
  assert.throws(() => auth.checkRate('signup', 'one', 1), { status: 429 });
  auth.checkRate('signup', 'two', 1);
  auth.checkRate('signin', 'one', 1);
});

test('state validation binds the namespace and rejects unbounded or malformed edits', () => {
  const key = keys.course;
  const edit = { key, revision: 0, reset: false, value: JSON.stringify({ completed: 1 }) };
  assert.ok(validate(key, edit));
  for (const bad of [
    { key: keys.piano },
    { revision: -1 },
    { revision: 1.5 },
    { revision: NaN },
    { revision: '1' },
    { reset: true },
    { value: '{}' },
    { value: '{' },
    { value: '{"completed":4}' },
    { value: '{"completed":2,"extra":0}' },
    { value: 'x'.repeat(257) },
  ]) {
    assert.ok(!validate(key, { ...edit, ...bad }), JSON.stringify(bad));
  }
});

test('optimistic writes return the winning record on stale revisions and release the lock', (t) => {
  const { db, sql } = setup(t);
  db.enroll('owner', 'Owner', [], credential());
  const write = (revision, n) =>
    db.userStateWrite(
      'owner',
      keys.course,
      revision,
      JSON.stringify({ completed: n }),
      false,
    );
  const first = write(0, 1);
  assert.equal(first.record.revision, 1);
  assert.deepEqual({ ...write(0, 2).record }, first.record);
  assert.equal(write(0, 3).conflict, true);
  assert.equal(write(1, 2).record.revision, 2);
  assert.equal(sql.isTransaction, false);
  assert.deepEqual(db.userStateList('owner', { key: keys.piano }), []);
  assert.equal(db.userStateList('owner', { prefix: 'course:' }).length, 1);
  assert.equal(db.userStateList('owner').length, 1);
});

test('a rejected database write rolls back completely', (t) => {
  const { db, sql } = setup(t);
  assert.throws(() =>
    db.userStateWrite('unknown', keys.course, 0, '{"completed":1}', false),
  );
  assert.equal(sql.isTransaction, false);
  assert.deepEqual(db.userStateList('unknown'), []);
});

for (const key of Object.values(keys)) {
  test(key + ' rejects 3 → 1 even with the current revision', (t) => {
    const { db, sql } = setup(t);
    db.enroll('owner', 'Owner', [], credential());
    const write = (revision, completed) =>
      db.userStateWrite('owner', key, revision, JSON.stringify({ completed }), false);
    const winner = write(0, 3).record;
    const before = sql.prepare('SELECT total_changes() AS count').get().count;
    const stale = write(1, 1);
    assert.equal(stale.conflict, true);
    assert.deepEqual({ ...stale.record }, winner);
    assert.equal(sql.prepare('SELECT total_changes() AS count').get().count, before);
    assert.equal(sql.isTransaction, false);
    assert.deepEqual({ ...db.userStateList('owner', { key })[0] }, { key, ...winner });
  });

  test(
    key + ' preserves the highest milestone across every pair of valid submissions',
    (t) => {
      const { db, sql } = setup(t);
      for (let initial = 0; initial <= 3; initial++) {
        for (let incoming = 0; incoming <= 3; incoming++) {
          const id = db.invite(db.createInvite('Fixture', [])).id;
          const write = (revision, completed) =>
            db.userStateWrite(id, key, revision, JSON.stringify({ completed }), false);
          const winner = write(0, initial).record;
          assert.equal(write(0, incoming).conflict, true);
          const result = write(winner.revision, incoming);
          assert.equal(!!result.conflict, incoming < initial);
          assert.equal(!!result.unchanged, incoming === initial);
          const [saved] = db.userStateList(id, { key });
          assert.equal(JSON.parse(saved.value).completed, Math.max(initial, incoming));
          assert.equal(saved.revision, incoming > initial ? 2 : 1);
          assert.equal(sql.isTransaction, false);
        }
      }
    },
  );
}

test('a write cannot bypass validation through the repository or the reset flag', (t) => {
  const { db, sql } = setup(t);
  db.enroll('owner', 'Owner', [], credential());
  for (const value of ['null', '{}', 'bad', '{"completed":-1}', '{"completed":4}']) {
    assert.throws(() => db.userStateWrite('owner', keys.course, 0, value, false));
  }
  assert.throws(() => db.userStateWrite('owner', keys.course, 0, '{"completed":0}', true));
  assert.equal(sql.isTransaction, false);
  assert.deepEqual(db.userStateList('owner'), []);
});
