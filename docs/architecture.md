# Architecture and trade-offs

The interesting boundary is the lifetime of a decision. A compiled module can survive a release. A login can survive a navigation. A decision to show a protected page should last only for the lookup that requested it.

```mermaid
flowchart LR
    Library[Library] -->|WebAuthn| Identity[Identity service]
    Course[Course] --> Gateway
    Piano[Piano] --> Gateway
    Gateway[Worker gateway] -->|live access| Identity
    Gateway -->|static bytes| Binding[Release binding]
    Identity --> SQLite[(SQLite)]
    Course -->|progress| State[State handler]
    Piano -->|progress| State
    State -->|check session| Identity
    State --> SQLite
    Builder[Build graph] --> Binding
    Builder --> Manifest[Asset manifest]
    Manifest --> Cache[Browser cache]
    Cache -->|validate access| Gateway
```

The three hosts use a single loopback listener. [The adapter](../services/server.mjs) dispatches identity and progress requests before passing static requests to the standard Worker module interface. Each site gets its own asset binding. There is no general file server, shared domain session or external identity provider.

## One entry, independent sessions

1. Registration starts a short-lived, bounded challenge. The finish route removes the challenge before invoking the WebAuthn library. A retry must obtain another challenge. Verification binds the expected origin and relying-party ID and requires user verification.
2. The destination creates a random state cookie and redirects to the library. The library checks the current user and the target against a fixed set of sites.
3. SQLite records a digest of a single-use code, its destination, state, session family and expiry. The browser gets the code through a redirect. The destination consumes it with a conditional delete returning the row.
4. Consumption looks up the parent session again. A logout between issue and consumption invalidates the grant. A child token has the same family and absolute expiry as its parent.
5. Logout removes the family. Revoking a guest marks the principal revoked. Future credential and session queries join against active principals. A new anonymous preview is a different principal with fresh local progress.

A single shared cookie would simplify navigation but expose the same credential to every participating host. A self-contained token would reduce database reads but require an additional strategy for immediate revocation. The example pays for a live decision on protected requests.

## A race worth reproducing

Two clients read revision 1. One finishes a second exercise and writes revision 2. The other finishes a third exercise while offline, then submits its old base revision. The repository takes a SQLite write reservation before reading the current revision. A stale write returns the current record with HTTP 409. The client merges the highest completed step and retries against revision 2 only if the server is behind.

A current revision also has to respect the saved milestone. A lower step returns 409. An equal step succeeds without updating the row. The [regression and recovery walkthrough](progress.md) traces both cases through the browser and SQLite.

| Local milestone | Server milestone | Outcome |
| --- | --- | --- |
| 2 | 3 | Adopt 3 without a write |
| 3 | 2 | Write 3 against the latest revision |
| 3 | 3 | An earlier reply may have been lost. No increment is needed. |

The merge is associative, commutative and idempotent. It works because completing a lesson only advances progress. A reset would need a separate generation, and an edited essay would need an entirely different merge policy. The public API rejects resets. A bounded loop limits immediate retries. Local storage preserves the milestone, while connectivity changes trigger another pull or push. An open tab can be stale until the next refresh. There is no push channel.

## Build once, invalidate precisely

[Folder registration](../infra/registry/folders.json) maps a deployment name to a source folder. [Navigation](../apps/homepage/navigation.json) owns display order. The application directory and authorization policy do not change when a label moves.

The builder parses HTML, CSS and JavaScript references, resolves module dependencies, rewrites URLs and hashes the transformed bytes. A shared CSS import participates in the input fingerprint even if the importing file did not change. The browser import map is an explicit allowlist. A failed dependency resolution leaves the previous output intact.

Build reuse is indexed by input identity. On a hit the blob is read and its digest is checked. SQLite locks coordinate concurrent builds with cache maintenance. Retention pins recently published assets so an old document can still request its dependencies. The demo server exposes only the active manifest. The release-cache tests exercise retention and recovery separately.

## Two cache checks

**At the gateway**, a live identity check precedes the response, including conditional requests. A WeakMap scopes reusable content to the release binding. Small files have entry and byte limits. Responses carrying a cookie never enter this cache.

**In the browser**, the service worker embeds a release allowlist. It verifies the stored bytes and checks access for a cache hit. Only lookups from one client queued before dispatch can share an outstanding check. A failed check denies the hit. Packs reduce requests for small assets. The reader checks the envelope and each member before writing. Partial repairs fetch only missing members.

These controls govern future service responses. They cannot erase a screenshot, an already rendered page or bytes a browser already possesses. The demo caches only generic application files. Account state and private documents are excluded. An online check also means a cold offline navigation is deliberately unavailable. An already open lesson can queue an edit.

## Release and recovery

The [workflow](../.github/workflows/verify.yml) checks boundaries, builds all applications, runs unit and browser tests, then packages the local demo. It grants read-only repository access. The package receipt records the Git revision, per-site output identities and every packaged file digest. Verification detects accidental changes against a trusted receipt. It provides no signature or independent attestation.

In a hosted deployment, protect first enrollment, disable anonymous preview, use HTTPS and Secure cookies, keep account data durable, coordinate challenge consumption and rate limiting across replicas, and restrict the identity binding to the gateway. These are deployment responsibilities outside the sandbox.
