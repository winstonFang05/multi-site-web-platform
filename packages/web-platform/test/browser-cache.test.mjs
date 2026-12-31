import assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeBrowserManifest } from '../browser-cache/manifest.mjs';
import {
  ALL_ASSETS,
  chooseAssets,
  retainedReleases,
} from '../browser-cache/runtime/storage.mjs';

test('the browser manifest automatically assigns public-facing static assets and excludes live routes', () => {
  const hash = 'a'.repeat(64);
  const core = '/assets/site.css';
  const photo = '/assets/photo.webp';
  const clip = '/media/song.mp3';
  const fixture = (alias, bytes, type) => ({
    alias,
    bytes,
    type,
    hash,
    policy: 'private-immutable',
    dependencies: [],
  });
  const build = {
    stats: { reused: 1, rebuilt: 2 },
    files: {
      '/index.html': { dependencies: [core] },
      [core]: fixture('/assets/site.aaaaaaaaaaaaaaaa.css', 25, 'text/css'),
      [photo]: fixture('/assets/photo.aaaaaaaaaaaaaaaa.webp', 30, 'image/webp'),
      [clip]: fixture('/media/song.aaaaaaaaaaaaaaaa.mp3', 500, 'audio/mpeg'),
      '/movies/intro.mp4': fixture('/movies/intro.aaaaaaaaaaaaaaaa.mp4', 2, 'video/mp4'),
      '/movies/clip.webm': fixture('/movies/clip.aaaaaaaaaaaaaaaa.webm', 1, 'video/webm'),
      '/api/status.json': fixture(
        '/api/status.aaaaaaaaaaaaaaaa.json',
        20,
        'application/json',
      ),
      '/private/profile.json': fixture(
        '/private/profile.aaaaaaaaaaaaaaaa.json',
        38,
        'application/json',
      ),
    },
  };
  const manifest = makeBrowserManifest(
    { config: { browserCache: { mediaGroups: { 曲目: '/media/' } } } },
    build,
  );
  assert.deepEqual(
    manifest.assets.map((asset) => [asset.source, asset.priority]),
    [
      [core, 'P0'],
      [photo, 'P1'],
      [clip, 'P2'],
    ],
  );
  assert.deepEqual(
    chooseAssets(manifest).map((asset) => asset.source),
    [core, photo],
  );
  assert.deepEqual(
    chooseAssets(manifest, '曲目').map((asset) => asset.source),
    [core, photo, clip],
  );
  const limited = {
    ...manifest,
    policy: { maxAssetBytes: 500, maxPreloadBytes: 25 },
    assets: [
      ...manifest.assets,
      { bytes: 501, priority: 'P2', source: '/media/oversize.mp4' },
    ],
  };
  assert.deepEqual(
    chooseAssets(limited).map((asset) => asset.source),
    [core],
  );
  assert.deepEqual(
    chooseAssets(limited, ALL_ASSETS).map((asset) => asset.source),
    [core, photo, clip],
  );
  const now = new Date('2026-12-11').getTime(),
    day = 86400000;
  assert.deepEqual(
    retainedReleases(
      [1, 9, 10, 11].map((age) => ({ age, at: now - age * day })),
      now,
    ).map((record) => record.age),
    [1, 9, 10],
  );
});
