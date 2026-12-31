import { openProfile } from './profile.mjs';
import { decodePng, isBlankImage, compareImages } from '../tools/visual.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { keys } from '../packages/contracts/progress.mjs';
import { start } from '../services/server.mjs';
import { siteUrl } from '../packages/contracts/platform.mjs';
import { checkAccessibility } from '../tools/test/accessibility/a11y-contract.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const home = siteUrl('homepage');
const course = siteUrl('course');
const piano = siteUrl('piano');
const errors = [];
const server = await start();
const browser = await chromium.launch({ headless: true });
const output = 'artifacts';
await mkdir(output, { recursive: true });
const results = [];
const open = () => openProfile(browser, errors);

async function assertProgressGuard(page, key) {
  const result = await page.evaluate(async (key) => {
    const path = '/api/user-state';
    const get = async () =>
      (await (await fetch(path + '?key=' + encodeURIComponent(key))).json()).records[0];
    const original = await get();
    async function post(completed, revision = original.revision, reset = false) {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          key,
          revision,
          value: JSON.stringify({ completed }),
          reset,
        }),
      });
      return { status: res.status, body: await res.json() };
    }
    return {
      original,
      lower: await post(1),
      repeat: await post(3),
      stale: await post(2, 0),
      reset: await post(0, original.revision, true),
      after: await get(),
    };
  }, key);
  const { key: actual, ...winner } = result.original;
  assert.equal(key, actual);
  assert.equal(JSON.parse(winner.value).completed, 3);
  for (const response of [result.lower, result.stale]) {
    assert.equal(response.status, 409);
    assert.deepEqual(response.body, { conflict: true, record: winner });
  }
  assert.equal(result.reset.status, 400);
  assert.deepEqual(result.repeat, {
    status: 200,
    body: { unchanged: true, record: winner },
  });
  assert.deepEqual(result.after, result.original);
  console.log('Verified current-revision rollback rejection and idempotent retry for', key);
}

async function matrix(page, name) {
  const session = await page.context().newCDPSession(page);
  // Inject the test auditor through DevTools, without weakening the app CSP.
  const axe = await (
    await import('node:fs/promises')
  ).readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  await session.send('Runtime.evaluate', { expression: axe });
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 960 });
    let light, lightPng;
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const data = await page.evaluate(() => {
        const style = (el) => getComputedStyle(el);
        const icon = document.querySelector('[data-wf-home]');
        return {
          overflow: document.documentElement.scrollWidth > innerWidth,
          canvas: style(document.body).backgroundColor,
          ink: style(document.body).color,
          scheme: style(document.body).colorScheme,
          icon:
            icon &&
            [icon, icon.querySelector('svg')].map((el) => [
              el.offsetWidth || el.getBoundingClientRect().width,
              style(el).backgroundColor,
              style(el).boxShadow,
              style(el).borderTopWidth,
            ]),
          titleHeight: document.querySelector('h1').getBoundingClientRect().height,
        };
      });
      assert.equal(data.overflow, false, name + ' overflow at ' + width);
      if (colorScheme === 'light') light = data;
      else {
        assert.notEqual(data.canvas, light.canvas);
        assert.notEqual(data.ink, light.ink);
      }
      assert.match(data.scheme, /light dark/);
      if (data.icon)
        assert.deepEqual(data.icon, [
          [40, 'rgba(0, 0, 0, 0)', 'none', '0px'],
          [20, 'rgba(0, 0, 0, 0)', 'none', '0px'],
        ]);
      assert.deepEqual(await page.evaluate(checkAccessibility, { colorScheme }), []);
      if (width === 390 || width === 1440) {
        const violations = await page.evaluate(async () =>
          (
            await globalThis.axe.run(document, {
              runOnly: {
                type: 'tag',
                values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
              },
            })
          ).violations.map((v) => [v.id, v.nodes.map((node) => node.target)]),
        );
        assert.deepEqual(violations, [], name + ' ' + colorScheme);
      }
      const png = await page.screenshot({
        path: output + '/' + name + '-' + width + '-' + colorScheme + '.png',
        fullPage: true,
      });
      const image = decodePng(png);
      assert.equal(isBlankImage(image), false);
      if (colorScheme === 'light') lightPng = image;
      else assert.ok(compareImages(image, lightPng).diffRatio > 0.5);
      results.push({ name, width, colorScheme, ...data });
    }
  }
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  await page.setViewportSize({ width: 320, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
  );
  await page.evaluate(() => (document.documentElement.style.fontSize = ''));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1000, height: 720 });
  console.log('Layout, live colors, keyboard targets and contrast:', name);
}

async function until(page, selector, part) {
  await page.locator(selector).filter({ hasText: part }).waitFor({ state: 'visible' });
}
async function openFromLibrary(page, digit) {
  await page.locator('nav a[href]').first().waitFor();
  await page.keyboard.press(digit);
  await page.waitForURL(digit === '1' ? course : piano);
  await page.locator('#lesson').waitFor();
}
async function returnHome(page) {
  await page.keyboard.press('Escape');
  await page.waitForURL(home);
  await page.locator('#logout').waitFor();
}
async function run() {
  const owner = await open();
  await owner.goto(home);
  await owner.locator('#passkey').waitFor();
  await matrix(owner, 'library');
  await owner.keyboard.press('ArrowDown');
  assert.equal(await owner.evaluate(() => document.activeElement.id), 'passkey');
  await owner.keyboard.press('Enter');
  await owner.locator('#admin').waitFor();
  await until(owner, '#guests', 'No guests');
  await owner.click('#logout');
  await until(owner, '#passkey', 'Sign In');
  await owner.click('#passkey');
  await owner.locator('#admin').waitFor();
  console.log('Passkey registration, logout and fresh assertion passed');
  await openFromLibrary(owner, '1');
  await until(owner, '#status', 'Progress synced');
  await matrix(owner, 'course');
  await owner.locator('#exercise button').first().click();
  await until(owner, '#feedback', 'stale');
  await owner.keyboard.press('ArrowDown');
  await owner.keyboard.press('Enter');
  await until(owner, '#counter', '1 of 3');
  await until(owner, '#status', 'Progress synced');
  await owner.context().setOffline(true);
  await owner.locator('#exercise button').first().click();
  await until(owner, '#status', 'Sync paused');
  await owner.context().setOffline(false);
  await until(owner, '#status', 'Progress synced');
  await owner.reload();
  await until(owner, '#counter', '2 of 3');
  await owner.locator('#exercise button').last().click();
  await until(owner, '#title', 'All three');
  await until(owner, '#status', 'Progress synced');
  await assertProgressGuard(owner, keys.course);
  console.log('Wrong answer, keyboard, offline edit, reconnect and server readback passed');
  await returnHome(owner);
  await openFromLibrary(owner, '2');
  await until(owner, '#status', 'Progress synced');
  await matrix(owner, 'piano');
  for (const note of ['C', 'F', 'A'])
    await owner.getByRole('button', { name: note, exact: true }).click();
  await until(owner, '#title', 'All three');
  await until(owner, '#status', 'Progress synced');
  await assertProgressGuard(owner, keys.piano);
  await owner.getByLabel('Library').click();
  await owner.click('#invite');
  await owner.locator('#url').waitFor();
  const url = await owner.inputValue('#url');
  const guest = await open();
  await guest.goto(url);
  await guest.click('#passkey');
  await until(guest, '#heading', 'Guest library');
  assert.equal(await guest.locator('nav a:visible').count(), 1);
  const denied = await guest.goto(piano + 'enter');
  assert.equal(denied.status(), 403);
  await guest.goto(home);
  await openFromLibrary(guest, '1');
  await until(guest, '#counter', '0 of 3');
  assert.equal(
    await guest.evaluate(
      async () => (await fetch('/api/user-state?key=course:progress:v1')).status,
    ),
    403,
  );
  console.log('Invited passkey, restricted site and owner-only state boundaries passed');
  const manifest = await guest.evaluate(async () =>
    (await fetch('/_browser-cache/manifest.json')).json(),
  );
  const script = manifest.assets.find((item) => item.type === 'text/javascript').url;
  await guest.route('**/_browser-cache/manifest.json', (r) => r.abort());
  await guest.click('#cache');
  await until(guest, '#download', 'Could not verify');
  await guest.unroute('**/_browser-cache/manifest.json');
  await guest.click('#cache');
  await until(guest, '#download', 'files verified');
  await guest.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await guest.reload();
  await guest.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await guest.click('#cache');
  await until(guest, '#download', 'No new downloads');
  const cached = await guest.evaluate(
    async (path) => (await fetch(path)).headers.get('server-timing'),
    script,
  );
  assert.equal(cached, 'verified-cache');
  await guest.evaluate(async (path) => {
    const cache = await caches.open('demo-web-platform-resource-cache-v1');
    const file = await cache.match(path);
    const bytes = new Uint8Array(await file.arrayBuffer());
    bytes[0] ^= 1;
    await cache.put(path, new Response(bytes, { headers: file.headers }));
  }, script);
  await guest.click('#cache');
  await until(guest, '#download', manifest.assets.length - 1 + ' reused');
  console.log(
    'Preload failure, repair, warm cache and single-file corruption recovery passed',
  );
  await owner.locator('#guests button').first().click();
  await until(owner, '#message', 'revoked');
  const rejected = await guest.evaluate(
    async (path) =>
      Promise.all(
        [path, '/_browser-cache/manifest.json', '/'].map(
          async (url) => (await fetch(url, { cache: 'no-store' })).status,
        ),
      ),
    script,
  );
  assert.deepEqual(rejected, [403, 401, 401]);
  await guest.click('#cache');
  await until(guest, '#status', 'Access ended');
  assert.equal(await guest.locator('#lesson').isVisible(), false);
  console.log('Revocation blocked the populated service worker, manifest and page');
  const preview = await open();
  await preview.goto(home);
  await preview.click('#preview');
  await openFromLibrary(preview, '1');
  await until(preview, '#status', 'Guest progress');
  await preview.locator('#exercise button').nth(1).click();
  await preview.reload();
  await until(preview, '#counter', '1 of 3');
  await returnHome(preview);
  await preview.click('#logout');
  await preview.click('#preview');
  await openFromLibrary(preview, '1');
  await until(preview, '#counter', '0 of 3');
  assert.deepEqual(errors, []);
  await writeFile(output + '/matrix.json', JSON.stringify(results, null, 2));
  console.log(
    results.length + ' viewport/theme combinations and guest partition switch passed',
  );
}

try {
  await run();
} catch (error) {
  for (const context of browser.contexts())
    for (const page of context.pages()) {
      console.error(
        new URL(page.url()).pathname,
        await page
          .locator('body')
          .innerText()
          .catch(() => ''),
      );
    }
  console.error(errors);
  throw error;
} finally {
  await browser.close();
  server.close();
}
