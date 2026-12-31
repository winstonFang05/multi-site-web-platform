import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { siteUrl } from '../packages/contracts/platform.mjs';
import { keys } from '../packages/contracts/progress.mjs';
import { measureSync } from './sync-load.mjs';
import { openProfile } from './profile.mjs';

const root = await mkdtemp(join(tmpdir(), 'lesson-recovery-'));
const errors = [];
let child, browser;
async function boot() {
  child = fork(new URL('./recovery-server.mjs', import.meta.url), [
    join(root, 'demo.sqlite'),
  ]);
  const result = await Promise.race([once(child, 'message'), once(child, 'exit')]);
  assert.equal(result[0], 'listening', 'The disposable server failed to start');
}
async function stop(signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill(signal);
  const [, received] = await exit;
  assert.equal(received, signal);
}
const synced = (page) => page.locator('#status', { hasText: 'Progress synced' }).waitFor();
const paused = (page) => page.locator('#status', { hasText: 'Sync paused' }).waitFor();
const step = (page, n) => page.locator('#counter', { hasText: n + ' of 3' }).waitFor();
const scope = (page) =>
  page.evaluate(async () => (await (await fetch('/api/session')).json()).scope);
const read = (page, key) =>
  page.evaluate(async (key) => {
    const res = await fetch('/api/user-state?key=' + encodeURIComponent(key));
    if (!res.ok) throw Error('Could not read persisted state');
    return (await res.json()).records[0];
  }, key);

async function recover(owner, peer) {
  for (const page of [owner, peer]) {
    await page.goto(siteUrl('course') + 'enter');
    await synced(page);
    await step(page, 0);
  }
  const originalScope = await scope(peer);
  assert.ok(originalScope);
  await peer.context().setOffline(true);
  await peer.locator('#exercise button').nth(1).click();
  await paused(peer);
  await peer.locator('#exercise button').first().click();
  await step(peer, 2);
  await paused(peer);
  await owner.locator('#exercise button').nth(1).click();
  await synced(owner);
  await step(owner, 1);
  const writes = [];
  peer.on('response', (res) => {
    if (res.url().endsWith('/api/user-state') && res.request().method() === 'POST')
      writes.push([res.request().postDataJSON().revision, res.status()]);
  });
  await peer.context().setOffline(false);
  await synced(peer);
  assert.deepEqual(writes, [
    [0, 409],
    [1, 200],
  ]);
  await owner.reload();
  await synced(owner);
  await step(owner, 2);
  await step(peer, 2);
  const second = await read(owner, keys.course);
  assert.equal(second.revision, 2);
  assert.equal(JSON.parse(second.value).completed, 2);
  console.log(
    'Two profiles converged at step 2 after an offline edit and one rebased write.',
  );

  // Deliver the request all the way to COMMIT, then withhold the reply from the app.
  const cdp = await peer.context().newCDPSession(peer);
  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: siteUrl('course') + 'api/user-state', requestStage: 'Response' },
    ],
  });
  const pausedReply = once(cdp, 'Fetch.requestPaused', {
    signal: AbortSignal.timeout(10000),
  });
  await peer.locator('#exercise button').last().click();
  const [{ requestId, responseStatusCode }] = await pausedReply;
  assert.equal(responseStatusCode, 200);
  const { body, base64Encoded } = await cdp.send('Fetch.getResponseBody', { requestId });
  const { record: committed } = JSON.parse(
    base64Encoded ? Buffer.from(body, 'base64').toString() : body,
  );
  await cdp.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
  await cdp.detach();
  await paused(peer);
  assert.equal(committed?.revision, 3);
  assert.equal(JSON.parse(committed.value).completed, 3);
  await stop('SIGKILL');
  await boot();
  assert.equal(await scope(peer), originalScope);
  await peer.click('#retry');
  await synced(peer);
  assert.deepEqual(writes, [
    [0, 409],
    [1, 200],
    [2, 409],
  ]);
  await owner.reload();
  await synced(owner);
  await step(owner, 3);
  assert.deepEqual(await read(owner, keys.course), { key: keys.course, ...committed });
  console.log(
    'Dropped reply and killed the server. Retry preserved step 3 and revision 3 after restart.',
  );
}

async function race(page) {
  await page.goto(siteUrl('piano') + 'enter');
  await synced(page);
  const results = await page.evaluate(
    async (key) =>
      Promise.all(
        Array.from({ length: 16 }, async (_, i) => {
          const completed = 1 + (i % 3);
          const response = await fetch('/api/user-state', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              key,
              revision: 0,
              value: JSON.stringify({ completed }),
              reset: false,
            }),
          });
          return { status: response.status, completed, data: await response.json() };
        }),
      ),
    keys.piano,
  );
  const winners = results.filter((r) => r.status === 200);
  assert.equal(winners.length, 1);
  const winner = winners[0];
  const { record } = winner.data;
  assert.equal(record.revision, 1);
  assert.equal(JSON.parse(record.value).completed, winner.completed);
  for (const r of results)
    if (r !== winner) {
      assert.equal(r.status, 409);
      assert.deepEqual(r.data, { conflict: true, record });
    }
  assert.deepEqual(await read(page, keys.piano), { key: keys.piano, ...record });
  console.log(
    '16 racing submissions at revision 0 yielded one commit and 15 matching conflicts.',
  );
}

try {
  await boot();
  browser = await chromium.launch({ headless: true });
  const owner = await openProfile(browser, errors);
  await owner.goto(siteUrl('homepage'));
  await owner.click('#passkey');
  await owner.locator('#admin').waitFor();
  // Copy only the sandbox library session in memory. Both contexts perform
  // their own exchange and have separate local storage and network state.
  const other = await browser.newContext({
    storageState: await owner.context().storageState(),
  });
  other.setDefaultTimeout(10000);
  const peer = await other.newPage();
  peer.on('pageerror', (err) => errors.push(err.message));
  await recover(owner, peer);
  await race(owner);
  assert.deepEqual(errors, []);
  await measureSync(peer);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await stop('SIGTERM');
  await rm(root, { recursive: true, force: true });
}
