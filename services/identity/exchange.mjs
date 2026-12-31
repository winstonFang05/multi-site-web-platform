import { hosts, platform, siteUrl } from '../../packages/contracts/platform.mjs';
import { cookieValue, headers, validToken, redirect, respond } from './http.mjs';
import { now, random } from './session-store.mjs';

export const sessionName = 'field_session';
const stateName = 'field_flow';
const cookie = (name, value, seconds) =>
  name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + seconds;

export function exchange({ db, auth, request, response, url, site }) {
  const value = (name) => url.searchParams.get(name);
  const forbidden = () =>
    respond(
      response,
      403,
      'Access expired. Return to the library and try again.',
      'text/plain',
    );
  const send = (target, cookies) => {
    response.writeHead(303, { ...headers, location: target, 'set-cookie': cookies });
    response.end();
  };
  // The destination host sets state before the identity origin issues a grant.
  // Targets are registry entries, never caller-supplied return URLs.
  if (site !== 'homepage' && url.pathname === '/enter') {
    const state = random();
    const next = new URL('/exchange', platform.homeUrl);
    next.search = new URLSearchParams({ site, state });
    return send(next.href, [cookie(stateName, state, 90)]);
  }
  if (site === 'homepage' && url.pathname === '/exchange') {
    const name = value('site');
    if (!['course', 'piano'].includes(name) || !validToken(value('state')))
      return forbidden();
    const session = auth.signedIn(request);
    if (!session) return redirect(response, platform.homeUrl);
    if (!auth.canVisit(session, hosts[name])) return forbidden();
    const code = db.exchange(session, hosts[name], '/', value('state'));
    return redirect(response, siteUrl(name) + 'accept?code=' + code);
  }
  if (site !== 'homepage' && url.pathname === '/accept') {
    const state = cookieValue(request, stateName);
    if (!validToken(value('code')) || !validToken(state)) return forbidden();
    const grant = db.consume(value('code'), url.host, state, hosts.homepage);
    if (!grant || !auth.canVisit(grant.session, url.host)) return forbidden();
    const { person, family, expires } = grant.session;
    const local = db.makeSession(person, url.host, family, expires);
    return send(grant.target, [
      cookie(stateName, '', 0),
      cookie(sessionName, local.token, expires - now()),
    ]);
  }
  return forbidden();
}
