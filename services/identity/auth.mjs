import { RequestError } from './errors.mjs';
import { clientKey, cookieValue, json, respond, validToken } from './http.mjs';
import { now, random } from './session-store.mjs';

export function createAuthService({
  db,

  origin,
  rpID,
  authHost,

  localCookie,
  secure,

  guestSites,
  ownerOnly,
  sessionSeconds,
}) {
  const pendingPools = {
    authentication: { max: 512, entries: new Map() },
    registration: { max: 128, entries: new Map() },
  };
  const rateWindows = new Map();

  function challengePool(kind) {
    if (kind === 'authentication') return pendingPools.authentication;
    if (kind === 'registration') return pendingPools.registration;
    throw new TypeError('Unknown challenge kind');
  }

  function checkRate(bucket, key, limit, windowSeconds = 60) {
    const time = now();
    if (rateWindows.size > 512) {
      for (const [entryKey, entry] of rateWindows) {
        if (entry.resetAt <= time) rateWindows.delete(entryKey);
      }
    }
    const id = bucket + ':' + key;
    const current = rateWindows.get(id);
    if (!current || current.resetAt <= time) {
      if (rateWindows.size >= 2048) throw new RequestError(429, 'Try again later.');
      rateWindows.set(id, { count: 1, resetAt: time + windowSeconds });
      return;
    }
    if (current.count >= limit)
      throw new RequestError(429, '请求过于频繁，Try again later.');
    current.count += 1;
  }

  function startChallenge(kind, options, person = null) {
    const pool = challengePool(kind);
    const time = now();
    for (const [id, value] of pool.entries)
      if (value.expires <= time) pool.entries.delete(id);
    if (pool.entries.size >= pool.max) throw new RequestError(429, 'Try again later.');
    const id = random();
    pool.entries.set(id, {
      kind,
      challenge: options.challenge,
      expires: time + 180,
      person,
    });
    return { id, options };
  }

  function takeChallenge(id, kind) {
    const pool = challengePool(kind);
    const value = pool.entries.get(id);
    if (value) pool.entries.delete(id);
    if (value?.kind !== kind || value.expires <= now())
      throw new RequestError(400, 'Challenge expired.');
    return value;
  }

  function registrationPerson(invite) {
    if (validToken(invite)) return db.invite(invite);
    // The localhost sandbox is ephemeral. Only the first registration can claim it.
    if (!invite && !db.person('owner'))
      return { id: 'owner', label: 'Sandbox owner', sites: '[]' };
  }

  function cookie(value, seconds) {
    return `${localCookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
  }

  function signedIn(request, host = authHost) {
    return db.session(cookieValue(request, localCookie), host);
  }

  function signIn(response, request, person) {
    const previous = signedIn(request);
    if (previous) db.logout(previous.family);
    const { token } = db.signin(person, authHost);
    respond(response, 200, { signedIn: true }, json, {
      'set-cookie': cookie(token, sessionSeconds),
    });
  }

  function canVisit(session, host) {
    if (!session) return false;

    if (host === authHost || ownerOnly.includes(host) || Object.hasOwn(guestSites, host)) {
      return (
        session.person === 'owner' ||
        (Object.hasOwn(guestSites, host) && JSON.parse(session.sites).includes(host))
      );
    }
    return false;
  }

  function authRoutes({
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
  }) {
    async function verifyKey(credential, challenge, expectedPerson) {
      const record = typeof credential?.id === 'string' && db.credential(credential.id);
      if (!record || (expectedPerson && record.id !== expectedPerson)) {
        throw new RequestError(403, 'Unknown passkey.');
      }
      const result = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: challenge,
        expectedOrigin: origin.origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: record.credential,
          publicKey: record.public_key,
          counter: record.counter,
        },
      });
      if (
        !result.verified ||
        !db.updateCounter(record.id, record.counter, result.authenticationInfo.newCounter)
      ) {
        throw new RequestError(403, 'Passkey verification failed.');
      }
      return record.id;
    }
    const routes = {
      '/api/register/start': async (data, response, request) => {
        const key = clientKey(request);
        checkRate('reg-start', key, key === 'local' ? 30 : 10, 60);
        const person = registrationPerson(data.invite);
        if (!person) throw new RequestError(403, 'Registration unavailable.');
        const options = await generateRegistrationOptions({
          rpName: 'Fieldnotes',
          rpID,
          userName: person.label,
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            residentKey: 'required',
            userVerification: 'required',
          },
          attestationType: 'none',
        });
        respond(response, 200, startChallenge('registration', options, person.id));
      },
      '/api/register/finish': async (data, response, request) => {
        const key = clientKey(request);
        checkRate('reg-finish', key, key === 'local' ? 45 : 15, 60);
        const { challenge, person } = takeChallenge(data.id, 'registration');
        const current = registrationPerson(data.invite);
        if (!current || current.id !== person)
          throw new RequestError(403, 'Invalid invitation.');
        const result = await verifyRegistrationResponse({
          response: data.credential,
          expectedChallenge: challenge,
          expectedOrigin: origin.origin,
          expectedRPID: rpID,
          requireUserVerification: true,
        });
        if (
          !result.verified ||
          !result.registrationInfo ||
          !db.enroll(
            person,
            current.label,
            JSON.parse(current.sites),
            result.registrationInfo.credential,
          )
        ) {
          throw new RequestError(403, 'Registration failed.');
        }

        signIn(response, request, person);
      },
      '/api/login/start': async (_data, response, request) => {
        const key = clientKey(request);
        checkRate('login-start', key, key === 'local' ? 60 : 20, 60);
        if (!db.person('owner')) throw new RequestError(409, 'Register the owner first.');
        const options = await generateAuthenticationOptions({
          rpID,
          userVerification: 'required',
        });
        respond(response, 200, startChallenge('authentication', options));
      },
      '/api/login/finish': async (data, response, request) => {
        const key = clientKey(request);
        checkRate('login-finish', key, key === 'local' ? 90 : 30, 60);
        const { challenge } = takeChallenge(data.id, 'authentication');
        const person = await verifyKey(data.credential, challenge);
        signIn(response, request, person);
      },
      '/api/logout': async (_data, response, request) => {
        const session = signedIn(request);
        if (session) db.logout(session.family);
        respond(response, 200, { signedIn: false }, json, { 'set-cookie': cookie('', 0) });
      },
    };
    return { routes };
  }

  return {
    authRoutes,
    signIn,
    checkRate,
    canVisit,
    signedIn,
  };
}
