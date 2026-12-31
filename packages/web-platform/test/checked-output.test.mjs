import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outputId } from '../checked-output.mjs';

test('the checked build is specific to the site, revision, paths and file bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'checked-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = (name = 'settings', sha = 'a') => outputId(name, sha.repeat(40), root);
  await assert.rejects(id(), /Missing site entry/);
  await writeFile(join(root, 'index.html'), 'home');
  const first = await id();
  assert.equal(await id(), first);
  assert.notEqual(await id('memory'), first);
  assert.notEqual(await id('settings', 'b'), first);
  await mkdir(join(root, 'nested'));
  const path = join(root, 'nested/app.js');
  await writeFile(path, 'one');
  const next = await id();
  assert.notEqual(next, first);
  await writeFile(path, 'two');
  assert.notEqual(await id(), next);
  await symlink(path, join(root, 'link'));
  await assert.rejects(id(), /Unsupported build entry/);
});
