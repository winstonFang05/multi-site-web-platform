# How a current revision lost two completed steps

A lesson was complete. A client sent step 1 with the latest revision, and SQLite replaced step 3 with step 1. The version check worked exactly as designed. It answered “Did another write happen since the read?” The missing question was “Is this transition allowed?”

The initial public snapshot (`9cdbd68`) relied on a browser merge to keep progress moving forward. An older client could submit a valid smaller value. The fix makes the database transaction responsible for both decisions.

## Replay the regression

The [same test](../tests/progress-matrix.test.mjs) ran against the original public snapshot and the corrected repository. For each of two lesson types it starts with each step from 0 to 3, then submits each possible step. Every pair also gets a separate attempt with an obsolete revision.

| Observed failure | Initial snapshot | Corrected |
| --- | ---: | ---: |
| Lower step replaced the saved step | 12 of 12 | 0 of 12 |
| Equal step consumed another revision | 8 of 8 | 0 of 8 |
| Higher step failed to advance | 0 of 12 | 0 of 12 |
| Obsolete revision accepted | 0 of 32 | 0 of 32 |

These are exhaustive transitions for the small lesson model. They give no estimate of how often users encountered the bug.

With Node 24 and the full Git history, run the following from the repository root. The first run should fail once per lesson type. The second should pass. The temporary directory contains only the original public modules and the test.

```sh
baseline=$(mktemp -d)
git archive 9cdbd68 services/identity packages/contracts | tar -xf - -C "$baseline"
mkdir "$baseline/tests"
cp tests/progress-matrix.test.mjs "$baseline/tests/"
node --test "$baseline/tests/progress-matrix.test.mjs"
node --test tests/progress-matrix.test.mjs
```

## What the server promises

The [HTTP handler](../services/identity/state.mjs) checks the principal and site. Both the handler and [repository](../services/identity/repositories/user-state.mjs) validate the [lesson contract](../packages/contracts/progress.mjs). Inside `BEGIN IMMEDIATE`, the repository reads the saved row and applies these rules in order.

| Incoming write | Response | Effect |
| --- | --- | --- |
| Base revision differs | 409 with the current record | None |
| Current revision, lower step | 409 with the current record | None |
| Current revision, same step | 200 with the unchanged record | No new revision or timestamp |
| First write at revision 0, or a higher step at the current revision | 200 with the committed record | One new revision |

A late duplicate can therefore receive 409 even after the original write succeeded. [The client](../packages/browser-core/sync.mjs) compares milestones before deciding to try again. It keeps a single request active through a read and its dependent write. A [delayed-response test](../tests/sync.test.mjs) catches a second race where the first read used to release the next refresh's lock.

## Break the connection twice

After installing dependencies and Chromium as described in the [README](../README.md), stop the demo and run `npm run evidence`. The [recovery test](../tests/recovery.mjs) registers a virtual passkey. Two Chromium contexts share the initial library login in memory, then obtain separate course sessions. Each has independent local storage and connectivity.

```mermaid
sequenceDiagram
    participant A as Online browser
    participant S as SQLite service
    participant B as Offline browser
    Note over A,B: Both start at revision 0
    B->>B: Finish steps 1 and 2 offline
    A->>S: Step 1, base 0
    S-->>A: Committed at revision 1
    B->>S: Reconnect, step 2, base 0
    S-->>B: Conflict, step 1 at revision 1
    B->>S: Step 2, base 1
    S-->>B: Committed at revision 2
    B->>S: Step 3, base 2
    S--xB: Committed at revision 3, reply dropped
    Note over S: Kill process and reopen the database
    B->>S: Retry step 3, base 2
    S-->>B: Conflict, step 3 at revision 3
    A->>S: Reload
    S-->>A: Step 3 at revision 3
```

Chromium intercepts the completed response before the app sees it. The test kills only its child server, reopens the temporary SQLite database, and compares the complete saved row before and after retry. This covers process loss after commit. Power loss, disk failure and multi-region replication are outside the experiment. Normal `npm start` still uses an in-memory database.

Two separate checks exercise contention.

- **HTTP** — 16 submissions share a base revision. One commits. All 15 conflicts must return that same row. A single Node event loop can serialize these requests.
- **SQLite** — [four workers](../tests/concurrency.test.mjs) open independent connections to one WAL database. For 100 fresh lessons, each submits from revision 0 and retries only while ahead. The test reconstructs committed revisions, checks every conflict against the matching commit, and reads the final step from a fifth connection. All 100 ended at step 3.

## Why the rule stops here

Taking the maximum works for sequential completion. It would discard a deliberate reset, and it cannot merge text edits. The API rejects resets. A resettable design would compare a generation first and merge steps only within that generation. The server would need to authorize the generation change and reject delayed writes from earlier generations.

The server accepts a jump to step 3. It tracks a user's stated progress and does not certify that the answers were correct. A graded exam would need server-side answer verification.

[Latency measurements and limitations](experiments.md#5-measure-sync-requests) · [Architecture](architecture.md)
