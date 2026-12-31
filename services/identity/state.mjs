import { RequestError } from './errors.mjs';
import { readJson, respond } from './http.mjs';

import { keys, submittedStep } from '../../packages/contracts/progress.mjs';
export { keys };
export const validate = (key, record) => submittedStep(key, record) !== null;

export async function stateRoute({ db, auth, request, response, url, site }) {
  const key = keys[site];
  const data = request.method === 'POST' ? await readJson(request, url.origin) : null;
  // Resolve the principal after the last await so revocation during a slow
  // upload cannot authorize a later write.
  const session = auth.signedIn(request, url.host);
  if (!session) throw new RequestError(401, 'Sign in again.');
  if (!key || !auth.canVisit(session, url.host) || session.person !== 'owner')
    throw new RequestError(403, 'Local only.');
  if (request.method === 'GET' && url.searchParams.get('key') === key) {
    return respond(response, 200, { records: db.userStateList(session.person, { key }) });
  }
  if (!data || !validate(key, data)) throw new RequestError(400, 'Invalid progress.');
  const result = db.userStateWrite(session.person, key, data.revision, data.value, false);
  return respond(response, result.conflict ? 409 : 200, result);
}
