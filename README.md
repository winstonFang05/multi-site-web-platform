# Multi-Site Web Platform

One passkey opens two lessons on separate origins. A guest can preload a course, lose access, and try the same files again. An owner can keep working in an open lesson offline while another browser saves a different step.

**[Read the sync case study](docs/progress.md)** · [Trace a revoked session](docs/architecture.md) · [中文导读](docs/zh.md)

**Node.js 24 · JavaScript · SQLite · WebAuthn · Cloudflare Workers API · Playwright**

<p align="center">
  <img src="docs/images/library.png" width="26%" alt="Library with passkey and guest entry">
  <img src="docs/images/course.png" width="32%" alt="Course on stale writes, showing synced progress">
  <img src="docs/images/piano.png" width="32%" alt="A piano key exercise in dark mode">
</p>

## A bug you can reproduce

A client holding the latest revision could overwrite step 3 with step 1. Running the same 32 transitions on both versions found **12 regressions before the fix and zero after**. Eight redundant revision increments also disappeared. The [transaction](services/identity/repositories/user-state.mjs) now checks both the revision and the proposed step.

Run `npm run evidence` after setup to race four SQLite connections, drop a reply after commit, restart the test server and recover the lesson. Each CI run also reports [browser latency and throughput](docs/experiments.md#5-measure-sync-requests) for 2,700 authenticated loopback requests.

## Run locally

Use Node 24.10+ and a recent Chromium browser. No cloud account, environment file or API key is required.

```sh
npm ci --ignore-scripts
npm start
```

Open [localhost:4177](http://localhost:4177/). **Explore as Guest** opens the course immediately. Choose **Preload Files**, then **Check Again** to compare a first fill with verified reuse. The piano exercise is silent.

The first **Create Passkey** registration owns the sandbox. To try revocation, select **Invite a Reader**, open the link in a second browser profile and register a second passkey. Open the course there. Revoke access from the owner profile and check the files again.

For an isolated run without creating a passkey in your credential manager, stop the local server and use the automated path.

```sh
npx playwright install --only-shell chromium
npm run check
```

## Where to start reading

| Question | Implementation | Evidence |
| --- | --- | --- |
| How does a login cross origins without a shared domain cookie? | [One-use exchange](services/identity/exchange.mjs) and [SQLite sessions](services/identity/session-store.mjs) | [Host binding, expiry and replay tests](tests/identity.test.mjs) |
| What can the edge reuse safely? | [Worker entry](packages/gateway/index.mjs) and [release-scoped cache](packages/gateway/assets.mjs) | [Authorization before 304](tests/gateway.test.mjs) |
| What if two tabs save at once? | [Revision check](services/identity/repositories/user-state.mjs) and [client reconciliation](packages/browser-core/sync.mjs) | [Stale edits and lost replies](tests/sync.test.mjs) |
| What changes when a shared file changes? | [Build graph](packages/web-platform/build.mjs) and [impact planner](packages/web-platform/deployment/plan.mjs) | [Dependency and navigation tests](tests/plan.test.mjs) |
| How does a damaged cache recover? | [Bounded transfers](packages/web-platform/browser-cache/runtime/batches.mjs) and [integrity checks](packages/web-platform/browser-cache/runtime/integrity.mjs) | [Partial repair tests](packages/web-platform/test/complete-preload.test.mjs) |

## Build cache

A local five-pair run rebuilt 11 assets with an empty build cache and reused all 11 on the next build. Median time for the three-site build was **56.6 ms → 40.6 ms**. Each pair produced the same file graph and asset hashes. The [measurement notes](docs/experiments.md) explain what was timed, how to repeat it and why this says little about page latency.

## Scope and provenance

This is a curated, standalone extraction from a nine-application web platform. The public example has **three origins**. It retains the shared builder, browser runtime, session repository, WebAuthn verification flow and selected regression suites. Fieldnotes, its two activities and the loopback service adapters are specific to this example. Development included AI-assisted coding.

The Worker entry runs against local bindings. SQLite holds account state in memory. Stopping the process discards the accounts, but browser storage and passkeys may remain. Use a disposable profile. Keep the server on loopback. The open first-registration flow and guest preview are deliberately local. This repository has independent history and no upstream synchronization.

[Architecture and trade-offs](docs/architecture.md) · [Repeatable experiments](docs/experiments.md)
