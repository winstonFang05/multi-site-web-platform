import { strict as assert } from 'node:assert';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSite } from '../packages/web-platform/build.mjs';
import { outputDirectory, listSites } from '../packages/web-platform/config.mjs';
import { digest } from '../packages/web-platform/cache.mjs';
import { batches } from '../packages/web-platform/browser-cache/runtime/batches.mjs';

const names = await listSites();
const root = await mkdtemp(join(tmpdir(), 'fieldnotes-build-'));
const runs = [];
const previous = process.env.DEMO_BUILD_CACHE;
async function measure(round, phase) {
  const start = performance.now();
  const stats = { round, phase, rebuilt: 0, reused: 0, bytes: 0, transformed: 0 };
  const outputs = [];
  for (const site of names) {
    const { files, stats: current } = await buildSite(site);
    stats.rebuilt += current.rebuilt;
    stats.reused += current.reused;
    stats.bytes += current.bytes;
    stats.transformed += current.transformedBytes;
    outputs.push(files);
  }
  stats.ms = Math.round((performance.now() - start) * 10) / 10;
  stats.output = digest(JSON.stringify(outputs));
  runs.push(stats);
  return stats;
}
try {
  // One warm-up initializes esbuild and the module loader. Fresh cache roots
  // below reset only the build cache. This is not a cold machine benchmark.
  process.env.DEMO_BUILD_CACHE = join(root, 'warmup');
  for (const site of names) await buildSite(site);
  for (let i = 0; i < 5; i++) {
    process.env.DEMO_BUILD_CACHE = join(root, 'pair-' + i);
    const cold = await measure(i, 'empty');
    const warm = await measure(i, 'populated');
    assert.equal(cold.reused, 0);
    assert.equal(cold.rebuilt, warm.reused);
    assert.equal(warm.rebuilt, 0);
    assert.equal(cold.output, warm.output);
  }
  const manifest = JSON.parse(
    await readFile(join(outputDirectory('course'), 'manifest.json')),
  );
  const assets = manifest.assets;
  const transfers = {
    separate: assets.length,
    packed: batches(manifest, assets).length,
    warm: batches(manifest, []).length,
    repair: batches(manifest, assets.slice(0, 1)).length,
  };
  const summary = ['empty', 'populated'].map((phase) => {
    const sample = runs.filter((run) => run.phase === phase).sort((a, b) => a.ms - b.ms);
    const { rebuilt, reused, transformed, bytes, ms } = sample[2];
    return { phase, medianMs: ms, rebuilt, reused, transformed, bytes };
  });
  console.table(summary);
  console.table(transfers);
  await mkdir('artifacts', { recursive: true });
  await writeFile(
    'artifacts/benchmark.json',
    JSON.stringify({ node: process.version, names, summary, transfers, runs }, null, 2),
  );
} finally {
  if (previous === undefined) delete process.env.DEMO_BUILD_CACHE;
  else process.env.DEMO_BUILD_CACHE = previous;
  await rm(root, { recursive: true, force: true });
}
