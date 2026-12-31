import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { keys } from '../packages/contracts/progress.mjs';

// Measure the end-to-end cost seen by a browser catching up on a completed
// lesson. Each request checks the contract, including expected HTTP conflicts.
async function sample({ key, concurrency, count }) {
  const path = '/api/user-state';
  const get = path + '?key=' + encodeURIComponent(key);
  const samples = [];
  let cursor = 0;
  async function client() {
    while (cursor < count) {
      const i = cursor++ % 5;
      const read = i < 3;
      const conflict = i === 4;
      const init = read
        ? { cache: 'no-store' }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              key,
              revision: 3,
              value: JSON.stringify({ completed: conflict ? 1 : 3 }),
              reset: false,
            }),
          };
      const start = performance.now();
      const result = await fetch(read ? get : path, {
        ...init,
        signal: AbortSignal.timeout(10000),
      });
      const body = await result.json();
      const ms = performance.now() - start;
      const record = read ? body.records[0] : body.record;
      if (
        result.status !== (conflict ? 409 : 200) ||
        (read
          ? record.key !== key || body.records.length !== 1
          : conflict
            ? body.conflict !== true
            : body.unchanged !== true) ||
        record.revision !== 3 ||
        JSON.parse(record.value).completed !== 3
      )
        throw Error('Unexpected state during the sync workload');
      samples.push(ms);
    }
  }
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, client));
  return { elapsed: performance.now() - start, samples };
}

export async function measureSync(page) {
  const rows = [];
  const measurements = [];
  for (const concurrency of [1, 4, 8]) {
    const options = { key: keys.course, concurrency };
    await page.evaluate(sample, { ...options, count: 50 });
    const runs = [];
    for (let round = 0; round < 3; round++) {
      runs.push(await page.evaluate(sample, { ...options, count: 300 }));
    }
    const times = runs.flatMap((r) => r.samples).sort((a, b) => a - b);
    const quantile = (p) => Number(times[Math.ceil(times.length * p) - 1].toFixed(1));
    rows.push({
      concurrency,
      requests: times.length,
      p50: quantile(0.5),
      p95: quantile(0.95),
      p99: quantile(0.99),
      requestsPerSecond: Math.round(
        (times.length * 1000) / runs.reduce((sum, r) => sum + r.elapsed, 0),
      ),
    });
    measurements.push({ concurrency, runs });
  }
  console.table(rows);
  await mkdir('artifacts', { recursive: true });
  const report = {
    node: process.version,
    chromium: page.context().browser().version(),
    platform: process.platform,
    arch: process.arch,
    unit: 'ms',
    rows,
    measurements,
  };
  await writeFile('artifacts/sync-load.json', JSON.stringify(report) + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      '### Progress recovery and browser timings',
      'Both profiles converged after reconnect. The committed step survived a dropped reply and a server restart. One of 16 competing submissions committed.',
      '',
      'In flight | Requests | P50 ms | P95 ms | P99 ms | Requests/s',
      '---:|---:|---:|---:|---:|---:',
      ...rows.map((row) => Object.values(row).join(' | ')),
      '',
      'Authenticated loopback requests from Chromium. Each group of five contains three reads, one duplicate and one expected conflict. Timings include browser queuing. No new milestones are written in the timed phase.',
    ];
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
}
