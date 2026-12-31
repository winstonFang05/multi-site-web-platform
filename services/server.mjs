import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as webauthn from '@simplewebauthn/server';
import { hosts, platform, siteUrl, port } from '../packages/contracts/platform.mjs';
import { sessionSeconds } from '../packages/contracts/sso-config.mjs';
import gateway from '../packages/gateway/index.mjs';
import { outputDirectory, loadSite } from '../packages/web-platform/config.mjs';
import { mimeType } from '../packages/web-platform/http.mjs';
import { createAuthService } from './identity/auth.mjs';
import { RequestError } from './identity/errors.mjs';
import { readJson, respond } from './identity/http.mjs';
import { sessionRepository, random, digest } from './identity/session-store.mjs';
import { userStateRepository } from './identity/repositories/user-state.mjs';
import { stateRoute } from './identity/state.mjs';
import { exchange, sessionName } from './identity/exchange.mjs';

// Bind one immutable release per server instance. Never fall back to serving
// files from an arbitrary request path or the source tree.
async function assets(site) {
  const directory = outputDirectory(site);
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json')));
  const entries = new Map([
    ['/', 'index.html'],
    ['/_browser-cache/manifest.json', 'manifest.json'],
    ['/worker.js', 'worker.js'],
  ]);
  for (const item of manifest.assets) entries.set(item.url, decodeURIComponent(item.url));
  for (const pack of manifest.packs ?? []) {
    const url = '/assets/preload.' + pack.hash.slice(0, 16) + '.json';
    entries.set(url, url);
  }
  const files = new Map();
  for (const [path, name] of entries) {
    const bytes = await readFile(join(directory, name));
    files.set(path, {
      bytes,
      headers: {
        'content-type': mimeType(name) + '; charset=utf-8',
        'content-length': String(bytes.length),
      },
    });
  }
  return {
    fetch(request) {
      const file = files.get(new URL(request.url).pathname);
      return file
        ? new Response(file.bytes, { headers: file.headers })
        : new Response(null, { status: 404 });
    },
  };
}

export async function start({ database = ':memory:' } = {}) {
  const sqlite = new DatabaseSync(database);
  const db = { ...sessionRepository(sqlite), ...userStateRepository(sqlite) };
  // Only the recovery experiment reopens a database. Keep its browser storage
  // namespace stable across a process restart and distinct for every new sandbox.
  sqlite.exec(
    'CREATE TABLE IF NOT EXISTS sandbox (id INTEGER PRIMARY KEY CHECK(id=1), partition TEXT NOT NULL)',
  );
  sqlite.prepare('INSERT OR IGNORE INTO sandbox VALUES (1, ?)').run(random());
  const { partition } = sqlite.prepare('SELECT partition FROM sandbox WHERE id=1').get();
  const auth = createAuthService({
    db,
    origin: new URL(platform.homeUrl),
    rpID: 'localhost',
    authHost: hosts.homepage,
    guestSites: { [hosts.course]: true },
    ownerOnly: [hosts.piano],
    localCookie: sessionName,
    secure: false,
    sessionSeconds,
  });
  const { routes } = auth.authRoutes(webauthn);
  const sites = new Map();
  for (const [site, host] of Object.entries(hosts)) {
    const { config } = await loadSite(site);
    if ((config.access === 'public') !== (site === 'homepage'))
      throw Error('Invalid access policy');
    sites.set(host, {
      site,
      ORIGIN: new URL(siteUrl(site)).origin,
      RESTRICTED: config.access !== 'public',
      ASSETS: await assets(site),
      IDENTITY: {
        fetch(check) {
          const user = auth.signedIn(
            { headers: { cookie: check.headers.get('cookie') } },
            host,
          );
          return new Response(null, {
            status: !user ? 401 : auth.canVisit(user, host) ? 204 : 403,
          });
        },
      },
    });
  }
  async function handle(request, response) {
    const binding = sites.get(request.headers.host);
    if (!binding || !request.url.startsWith('/') || request.url.startsWith('//'))
      throw new RequestError(400);
    const { site, ORIGIN } = binding;
    const url = new URL(request.url, ORIGIN);
    if (url.origin !== ORIGIN) throw new RequestError(400);
    const path = url.pathname;
    const context = { db, auth, site, url, request, response };
    if (path === '/api/user-state' && site !== 'homepage') return stateRoute(context);
    if (site === 'homepage' && request.method === 'POST') {
      const body = await readJson(request, ORIGIN);
      if (Object.hasOwn(routes, path)) return routes[path](body, response, request);
      const session = auth.signedIn(request);
      if (path === '/api/visit' && !session) {
        auth.checkRate('preview', 'loopback', 30);
        const id = random();
        sqlite
          .prepare('INSERT INTO people (id,label,sites) VALUES(?,?,?)')
          .run(id, 'Course visitor', JSON.stringify([hosts.course]));
        return auth.signIn(response, request, id);
      }
      if (session?.person !== 'owner') throw new RequestError(403);
      if (path === '/api/invite')
        return respond(response, 200, {
          invite: db.createInvite('Invited reader', [hosts.course]),
        });
      if (path === '/api/revoke') {
        if (typeof body.id !== 'string' || !db.revoke(body.id)) throw new RequestError(404);
        return respond(response, 200, { revoked: true });
      }
      throw new RequestError(404);
    }
    if (request.method !== 'GET') throw new RequestError(405);
    if (path === '/api/session') {
      const session = auth.signedIn(request, url.host);
      const owner = session?.person === 'owner';
      const role = owner ? 'owner' : session ? 'visitor' : null;
      const guests = owner
        ? db
            .guests()
            .filter((row) => !row.revoked)
            .map(({ id, label }) => ({ id, label }))
        : undefined;
      return respond(response, 200, {
        role,
        guests,
        registered: Boolean(db.person('owner')),
        scope: session ? digest(partition + session.person) : undefined,
      });
    }
    if (['/exchange', '/accept', '/enter'].includes(path)) return exchange(context);
    const result = await gateway.fetch(
      new Request(url, { headers: request.headers }),
      binding,
    );
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(Buffer.from(await result.arrayBuffer()));
  }
  const server = createServer((req, res) =>
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      const status = error instanceof RequestError ? error.status : 500;
      respond(res, status, {
        error: status === 500 ? 'Request failed.' : 'Check your access and try again.',
      });
    }),
  );
  server.once('close', () => sqlite.close());
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(port, '127.0.0.1', resolve),
  );
  return server;
}
