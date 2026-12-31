import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { assemble, verify } from '../tools/package.mjs';
const commit = 'a'.repeat(40);
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'demo-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = join(dir, 'snapshot');
  const receipt = await assemble(dest, commit);
  return { receipt, dest };
}
test('offline packages include the required runtime and omit caches and fixtures', async (t) => {
  const { receipt, dest } = await setup(t);
  assert.deepEqual(await verify(dest, commit), receipt);
  assert.ok(receipt.files['services/main.mjs']);
  assert.ok(receipt.files['packages/gateway/index.mjs']);
  assert.ok(
    Object.keys(receipt.files).every(
      (name) =>
        !name.includes('node_modules') &&
        !name.endsWith('.test.mjs') &&
        !name.includes('.cache'),
    ),
  );
  await assert.rejects(verify(dest, 'b'.repeat(40)), /commit/);
});
test('two releases cannot claim the same directory', async (t) => {
  const { dest } = await setup(t);
  await assert.rejects(assemble(dest, commit));
  await verify(dest, commit);
});
test('a changed build or unexpected file invalidates a receipt', async (t) => {
  const { dest } = await setup(t);
  const main = join(dest, 'services/main.mjs');
  const saved = await readFile(main);
  await writeFile(main, 'changed');
  await assert.rejects(verify(dest, commit), /content changed/);
  await writeFile(main, saved);
  await writeFile(join(dest, 'extra.txt'), 'unexpected');
  await assert.rejects(verify(dest, commit), /content changed/);
});
test('symbolic links are never followed by the receipt verifier', async (t) => {
  const { dest } = await setup(t);
  await symlink(dest, join(dest, 'loop'));
  await assert.rejects(verify(dest, commit), /Unsupported/);
});
