# Reproduce the evidence

Use a clean checkout and Node 24. Stop any existing demo first. Run commands from the repository root.

## 1. Trace one dependency

```sh
npm run plan -- --files packages/browser-core/sync.mjs
npm run plan -- --files packages/design-system/tokens.css
npm run plan -- --files apps/homepage/navigation.json
```

The first command selects the two lesson apps through their shared client module. The second selects all three origins. The last selects the directory alone. The planner explains potential impact. Continuous integration still tests all sites.

## 2. Compare builds

```sh
npm run benchmark
```

The benchmark warms the Node process and esbuild, then runs five consecutive pairs. Each pair starts with its own empty cache and immediately rebuilds into the same cache. Both phases include graph analysis, staging and output generation. The operating system page cache is uncontrolled. The fixed order can favor the second run.

| Local run on Node 24.24.0 | Empty cache | Populated cache |
| --- | ---: | ---: |
| Median across five whole builds | 56.6 ms | 40.6 ms |
| Asset transformations | 11 | 0 |
| Reused assets | 0 | 11 |
| Transformed bytes | 104,955 | 0 |

The command writes raw pairs to `artifacts/benchmark.json`. It compares file graphs and content hashes within each pair. The timings are local observations. Hardware, filesystem, load and dependency versions affect them.

For the course, the transfer planner groups four eligible files into one pack, schedules zero asset transfers for a complete cache, and schedules one transfer for a single gap. This counts planned asset requests only. Session checks, manifests and worker installation are additional traffic.

## 3. Revoke access after warming the cache

```sh
npm run check
```

The browser suite uses two virtual authenticators and a separate preview profile. It enrolls an owner, signs out, signs back in, answers questions offline, reconnects and reads persisted progress. A second principal redeems an invitation and is denied the piano app and owner state.

Next the test interrupts a manifest read, retries, corrupts a cached script without changing its size and verifies a one-file repair. After the owner revokes the invitation, the cached script returns 403. The live manifest and page return 401. This distinction follows from the worker denying a failed authorization check and the server dropping the revoked principal.

The same run captures three pages at 320, 390, 768 and 1440 CSS pixels in both themes. It checks live theme changes, contrast, overflow, keyboard paths and blank screenshots. Axe runs at 390 and 1440 pixels. Chromium emulation does not establish compatibility with physical devices or every assistive technology.

## 4. Check the release

```sh
npm run package
npm run verify
```

Run these after the checks, from a clean Git checkout. The destination is unique to the commit. Existing releases are left untouched. The packaged runtime can be moved to another directory. Follow its RUN.md with Node 24. Its dependencies still require an npm installation.

To inspect failure handling, run the targeted suites below. Each creates temporary fixtures and leaves personal files alone.

```sh
node --test tests/sync.test.mjs tests/identity.test.mjs
node --test tests/package.test.mjs tests/archive.test.mjs
node --test packages/web-platform/test/release-cache.test.mjs
```

## 5. Measure sync requests

```sh
npm run evidence
```

The [recovery sequence](progress.md) leaves a completed course at revision 3. The [timing harness](../tests/sync-load.mjs) then runs a fixed mix against that row through the authenticated HTTP endpoint. Each five requests contain three reads, one duplicate submission and one attempted regression. Each response must contain the expected status, step and revision. The expected 409s count as completed requests.

One local run used Node 24.24.0, headless Chromium 160, macOS on ARM64, a single Node process and a temporary SQLite WAL database.

| Maximum in flight | Requests | P50 | P95 | P99 | Requests/s |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 900 | 0.4 ms | 0.5 ms | 0.6 ms | 2,694 |
| 4 | 900 | 0.7 ms | 1.0 ms | 1.2 ms | 5,569 |
| 8 | 900 | 1.4 ms | 1.8 ms | 2.1 ms | 5,580 |

Doubling concurrency from four to eight barely changed throughput in this run and increased P95 by 0.8 ms. The measurements include browser scheduling, socket queuing, loopback HTTP, session lookup and JSON parsing. They cannot isolate the bottleneck. This workload measures reads and retries on one hot record. It excludes successful new writes, login, network distance and other users. Production capacity remains unknown.

Each level warms up with 50 requests, then runs three batches of 300. Each client starts its next request after the previous one completes. Percentiles use the nearest rank across 900 samples. Throughput divides the total count by the sum of batch durations. Short samples and browser clock precision limit comparisons.

The raw durations and environment are in `artifacts/sync-load.json`. CI publishes them as `sync-timings` for seven days and writes a table to the workflow summary. Correctness assertions gate CI. Timings vary by machine.
