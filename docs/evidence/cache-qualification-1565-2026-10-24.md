# Hosted cache key model, R2 binding adapter and current-graph reuse (adea-ai/adea#1565)

Branch `claude/1565-cache-qualification-20261024`, cut from `origin/main`
`ae292e50ed024be0ab889e92bdbdc35e781145e2`. The code commit is `8c14c37bf05f7b09e0ab0af22d4da5da083d1a9e`; the
commit that carries this document changes only this document.

Toolchain of every local result below: `bun 1.4.4`, `node 24.21.0`, `vite-plus 1.3.0` (the repository's pins),
`linux-x64`. The sandbox default is Bun 1.4.2 and Node 22, which are not the pins; the pinned versions were installed
into scratch and the toolchain-pin test was run against them.

## 1. What this adds, and what it does not repeat

[cache-reuse-qualification-2026-10-21.md](cache-reuse-qualification-2026-10-21.md) §5 lists the hosted-invalidation
gaps. [ci-cache-reuse-2026-10-22.md](ci-cache-reuse-2026-10-22.md) holds the hosted cold/warm pair. This document
does not restate either. It adds three things, all **local and offline**:

1. an executable model of the hosted prefix-restore keys (§2);
2. a Cloudflare R2 _binding_ adapter for the existing task-cache transport, as source and tests only (§3);
3. a cold/warm measurement on the current graph at the head above (§4).

Hosted runs already recorded as passed (Adea 40105698209, Cloudflare Production 40105698481, Control Plane 40110007656) are not duplicated and are not re-claimed here.

## 2. Hosted prefix-restore key model

`scripts/hosted-cache-key-model.test.ts` (11 tests) renders the cache `key` and `restore-keys` of
`.github/workflows/task-cache-qualification.yml` (it throws on any `${{ }}` expression it does not understand) and
models the documented lookup: exact match first, then the newest entry whose key starts with each restore key in
order. It also models the Code Foundry reader namespace
(`vite-plus-v1-<OS>-<ARCH>-node<v>-bun<ver>-vp<ver>`) at the pinned `runtime_ref` `v1.48.4`.

Properties asserted:

- a changed lockfile, config, Node, Bun, `vite-plus` or platform produces a different namespace, so a prefix restore
  never crosses a toolchain identity;
- the shortest reader restore key (`<namespace>-`) does cross a lockfile change, so the Vite+ client's own input
  fingerprint is what keeps a stale directory safe (covered by the real-client cases in
  `scripts/cache-reuse-qualification.test.ts`);
- run-unique `run_id` / `run_attempt` keys never collide, and a longer hash cannot be matched by a shorter prefix (a
  mutation of the separator makes this test fail);
- `.github/code-foundry.yml` `runtime_ref` equals `v1.48.4`, the value the model is written against.

This is a model of documented behaviour. It is not a hosted observation.

## 3. R2 binding adapter

`scripts/vp-r2-cache-r2-binding.mjs` maps the transport's store contract (`put`, `putIfAbsent`, `get`, `head`,
`delete`) onto the documented Workers R2 API: `put` with a `sha256` the bucket verifies, `putIfAbsent` with
`onlyIf: Headers({ 'If-None-Match': '*' })` where a `null` result means the object was already there, and `null` for
a missing key on `get` / `head`. There is no `copyIfAbsent` (the binding has no server-side copy); the transport
already falls back to `putIfAbsent` for that.

`scripts/vp-r2-cache-r2-binding.test.ts` (23 tests) runs the transport over the adapter against a fake bucket that
follows the documented semantics: publish / lookup / read, conditional promotion, idempotent duplicate, concurrent
publish, a foreign object under the key reported as an integrity failure, eviction and loss as misses with
`fallback: true`, oversized objects refused before the body is read, cancelled operations never starting a call, and
a disabled transport making zero bucket calls.

Cancellation is rechecked after every await that precedes a further bucket or body call. A `get` whose metadata
resolves after the operation was cancelled releases the unread body and never reads it, and a conditional put
refused after the cancel starts no `head` call (it answers `created: false` without the size). Three deferred
fake-bucket tests cover this (plus one control for the uncancelled path); against the previous adapter two of them
fail.

The adapter reports a digest only when the bucket recorded one, so a bucket that did not record a checksum cannot
make a corrupt object look verified.

The adapter is not wired into any build, workflow or the `ADEA_VP_R2_CACHE_ENABLED` switch.

## 4. Current-graph reuse measurement

The repository's own `vp run` graph, run in a disposable worktree at `ae292e50`, with hit and miss counts taken from
the client's own output:

| Run  | Client summary                                                 |
| ---- | -------------------------------------------------------------- |
| Cold | `0/15 cache hit (0%), 17/17 successful` (about 81 s)           |
| Warm | `15/15 cache hit (100%), 17/17 successful, 99.92s saved` (1 s) |

The sha256 manifest of the 1960 build outputs is byte-identical between the two runs (summary digest
`50f6b81665be92e3f24c9b0ffa0fc20bb7a82a03793bfd7e2825cf01dc43313f`). Reuse therefore changed the time, not the
output. Two tasks are `cache disabled` by design and are the 2 of 17 that are not counted.

## 5. Local results

| Check                                                                     | Result           |
| ------------------------------------------------------------------------- | ---------------- |
| Cache suites (8 files: key model, R2 transport, adapter, reuse, contract) | 200 pass, 0 fail |
| `tsc` for the changed scripts                                             | exit 0           |
| `oxlint`                                                                  | exit 0           |

## 6. Not claimed

- **No hosted run** exercised these changes. Hosted lanes skip draft pull requests; nothing here is a hosted result.
- **R2 stays off and unverified live.** No bucket exists to measure `If-None-Match: *` atomicity under concurrent
  writers. The transport does not rely on it alone: what it finds under the final key is validated, and a foreign
  object is an integrity failure.
- No credential, resource, binding, permission, deployment or private exposure was created or changed.
- Auth, session and permission reads stay cache-disabled; nothing here changes that.
- This is not the broader cross-run, R2 or end-to-end acceptance for #1565. It is the local part of it.
