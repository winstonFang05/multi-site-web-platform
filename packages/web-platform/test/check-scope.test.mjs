import { test } from 'node:test';
import assert from 'node:assert/strict';
import { affectedSites } from '../../../tools/test/check-scope.mjs';

const scope = (...paths) => affectedSites(paths, ['course', 'homepage', 'piano']);
test('local checks deduplicate site owners and include both sides of moves', () => {
  assert.deepEqual(scope('apps/homepage/src/index.html'), ['homepage']);
  assert.deepEqual(
    scope('apps/homepage/src/a.js', 'apps/courses/src/a.js', 'apps/homepage/src/b.css'),
    ['course', 'homepage'],
  );
});
test('ambiguous, shared, empty and repository-wide changes keep full checks', () => {
  assert.equal(scope(), null);
  for (const file of [
    'other/src/a',
    'apps/courses/site.config.mjs',
    'apps/courses/site-old/a',
    'packages/design-system/header.css',
    'tools/test/check-all.mjs',
  ]) {
    assert.equal(scope('apps/homepage/src/index.html', file), null);
  }
  assert.equal(
    scope('apps/courses/src/a', 'apps/piano/src/a', 'apps/homepage/src/a'),
    null,
  );
});
