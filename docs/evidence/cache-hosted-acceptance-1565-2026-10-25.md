# Hosted cross-run cache acceptance, leak scan and consumer inventory (adea-ai/adea#1565)

Cut from `origin/main` `2f3bfcdea202b135ad94dea535e4a9f646567f51` ("fix(web): reconcile octy-web strict deploy
(#1618)"). This document changes only this document. It adds nothing to any workflow, script or cache key.

It completes the evidence for the acceptance list in the issue and does not restate
[cache-reuse-qualification-2026-10-21.md](cache-reuse-qualification-2026-10-21.md),
[ci-cache-reuse-2026-10-22.md](ci-cache-reuse-2026-10-22.md) or
[cache-qualification-1565-2026-10-24.md](cache-qualification-1565-2026-10-24.md). The local toolchain is the
repository pin: `bun 1.4.4`, `node 24.21.0`, `vite-plus 1.3.0`, `linux-x64`.

## 1. Hosted cross-run reuse, from five consecutive default-branch runs

`.github/workflows/task-cache-qualification.yml` runs on every default-branch push that touches the build graph.
Each run restores the previous run's cache by prefix, then does three real builds of the repository's own graph: a
cold baseline in an empty cache directory, a **restored** pass (outputs cleared, so it measures only what the
restored cache replays), and a **warm** pass. It compares the output manifests byte for byte and fails if they
differ. The numbers below are read from the job logs of the five most recent runs on `main`. No run was dispatched,
re-run or modified for this document.

| Run (head)               | Restored from                         | Restored pass | Warm pass | What changed since the restored run                                            |
| ------------------------ | ------------------------------------- | ------------- | --------- | ------------------------------------------------------------------------------ |
| 40110636580 (`ae292e50`) | run 40105698209                       | 0/15          | 15/15     | release commit: version bump in 20 `package.json` files (root, apps, packages) |
| 40127027819 (`148a4cd6`) | run 40110636580                       | 4/15          | 15/15     | 10 files in `apps/desktop`, 4 in `packages/types`, `packages/db`, others       |
| 40144533030 (`35d4d8a9`) | run 40127027819                       | 0/15          | 15/15     | 8 files in `apps/web`, `packages/spatial`, `packages/db`                       |
| 40145978303 (`a4dce16f`) | run 40144533030                       | 14/15         | 15/15     | 4 files, all in `apps/web`                                                     |
| 40149889753 (`2f3bfcde`) | none: `Cache not found` for both keys | 0/15          | 15/15     | `bun.lock` changed (and 9 files under `apps/web` and `packages/data`)          |

What this shows, and the one thing it does not:

- **The cache is restored across runs.** Four of five runs report `Cache restored from key:` naming the previous
  run's entry (`…-<run_id>-1`), so the prefix restore is the reuse path, as the key model predicted.
- **Reuse is exactly as wide as the unchanged part of the graph.** A change confined to `apps/web` (run 40145978303) replays 14 of 15 tasks and rebuilds only the application. A change to a package every other package
  depends on (`packages/types`, `packages/spatial`) or to every package's own manifest (the release commit)
  rebuilds nearly everything, because the task fingerprints include those inputs.
- **A lockfile change is an invalidation, not a stale hit.** In run 40149889753 the `bun.lock` hash is part of both
  the primary key and the restore key. Neither matched (`Cache not found for input keys`), the restored pass
  rebuilt from source (0/15), and the outputs were still byte-identical to the cold baseline. The same hash had
  been in the key for the four earlier runs.
- **Every run, restored or not, ends with the warm pass at 15/15 and byte-identical manifests**, and the job
  saves a new entry under its own run id. Per-run cost of the whole qualification step: 85 s, 113 s, 134 s, 60 s
  and 92 s respectively.
- **Not shown here:** a hosted run that restores a cache for an unchanged head. The workflow asserts that case
  itself (`Fresh runner restored all production tasks for the same head`) when the recorded head equals the
  current one, and none of the five runs had a repeated head, so that branch was not exercised. It is covered
  locally by the real-client cases in `scripts/cache-reuse-qualification.test.ts`.

## 2. Credential and private-artifact leak scan on the real cache

Command (disposable cache directory, real graph, current `main`, pinned toolchain):

```
env VITE_CACHE_PATH=/tmp/claude-0/leak/cache \
  GITHUB_TOKEN=CANARY-<24 hex>-gh CLOUDFLARE_API_TOKEN=CANARY-…-cf R2_ACCESS_KEY_ID=CANARY-…-r2id \
  R2_SECRET_ACCESS_KEY=CANARY-…-r2sec ADEA_R2_SECRET=CANARY-…-adear2 \
  DATABASE_URL=postgres://u:CANARY-…-db@localhost/x OPENAI_API_KEY=CANARY-…-oai \
  AWS_SECRET_ACCESS_KEY=CANARY-…-aws  bun run build
```

Result: `vp run: 0/15 cache hit (0%), 17/17 successful`. The cache directory held 18 files: one SQLite database
(`cache.db`, tables `cache_entries` and `task_fingerprints`, 30 rows) and 15 output archives named `<uuid>.tar.zst`,
plus a summary file and a lock file.

**Method, including a correction.** The task outputs are Zstandard-compressed tar archives, so a plain search of the
raw bytes cannot see inside them, neither their contents nor their member names. A first pass that searched only
raw bytes (and a control made by appending plain text to a file) is therefore **not** accepted as evidence: a control
archive with the canary planted inside it produced 0 raw-byte hits. The accepted scan reads the archives themselves
and never writes a member to disk, so an unsafe member path cannot be followed:

1. each of the 15 `.tar.zst` archives was decompressed to a plain tar (`node:zlib` `zstdDecompressSync`, Node
   24.21.0; the sandbox has no `zstd` binary), and the tar was read member by member in memory with Python
   `tarfile` (the scanner is in the appendix);
2. for every member it checked the **name** (and a link's target) for the canary, for absolute paths and `..`
   components, for links and special files, and for names that look like environment files, `.npmrc`, keys,
   certificates or secrets, and it searched the **contents** for the canary and for GitHub, AWS, Slack and
   OpenAI-style key shapes and PEM private-key headers;
3. result over 15 of 15 archives, 1960 members (the 1960 files the build manifest lists), 16,064,919 bytes of
   content: canary in a member name **0**, canary in content **0**, absolute or `..` paths **0**, links **0**,
   special files **0**, secret-looking names **0**. The one key-shape match is
   `apps/web/dist/server/start-assets/router-*.js`, and it is source text, not a key: a comment and a regular
   expression that mention the string `-----BEGIN PRIVATE KEY-----`;
4. the SQLite database was opened read-only and every cell of both tables (`cache_entries`, `task_fingerprints`, 30
   rows) was searched for the canary: **0**; the build log was also searched: **0**;
5. positive control through the same pipeline: a valid zstd-compressed tar with the canary **inside a member name**
   and **inside a member's content**, plus `../escape.txt`, `/abs/escape.txt`, `dir/.env` and a symlink. Searching
   its raw compressed bytes gave 0 hits. The scanner reported canary-in-name 1, canary-in-content 1, unsafe paths 2,
   secret-looking names 1 and links 1. So the zero above is a real zero, for names as well as contents.

Limits of this scan: it covers a cache built locally on the pinned toolchain from the same graph, not the bytes
GitHub holds, and a canary can only show that environment variables are not copied into entries; it is not a proof
that no source file contains a secret (the entries hold build outputs of tracked source).

The hosted workflows save the paths listed in §3, and pull requests only restore. The hosted cache contents were
not downloaded, and this scan does not claim to have inspected them.

## 3. Cache consumers and their keys

| Consumer                                                          | Cache                                                                                                                                                                                                      | Key / scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Written by                                                                                                                                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `task-cache-qualification.yml`                                    | `node_modules/.vite/task-cache`                                                                                                                                                                            | `production-tasks-v2-<os>-<arch>-node-bun-vp-<hash(bun.lock, vite.config.ts)>-<run_id>-<attempt>`, restore key without the run suffix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | restored by every run; **saved on default-branch pushes and on `workflow_dispatch` on the default branch** (`success() && event != pull_request && ref == default branch`); pull requests only restore |
| same workflow, validation readers                                 | same path plus nested `**/node_modules/.vite/task-cache`                                                                                                                                                   | `vite-plus-v1-…-qualified-<hash>-<run_id>-<attempt>` in the Code Foundry reader namespace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **saved on default-branch pushes only** (`event == push && ref == default branch`); a manual dispatch seeds the first cache above but not this one                                                     |
| Code Foundry validation (reusable workflow, `@v1.48.4`)           | Vite+ task cache via its setup action                                                                                                                                                                      | namespace `vite-plus-v1-<os>-<arch>-node<v>-bun<v>-vp<v>`; restore keys widen as far as the namespace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | reader; saved by the qualification job                                                                                                                                                                 |
| `vite-plus-proof.yml`                                             | the explicit path `$RUNNER_TEMP/adea-vite-plus-proof-cache-orch-r5-v1.48.4` (set as `VITE_CACHE_PATH` before the Code Foundry setup action; the workflow asserts the setup action's path list contains it) | the setup action's own key and save flag, saved by the pinned `vite-plus-cache-save` action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | opt-in proof lane: pushes to its own branch (`claude/project-thread-bdfpdv`) and `workflow_dispatch`; no required lane uses it                                                                         |
| `cloudflare-preview.yml`                                          | `setup-bun` package cache (`cache: true`)                                                                                                                                                                  | `bun.lock`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | the preview job                                                                                                                                                                                        |
| `publish-packages.yml`, `release-assets.yml`, `desktop-shell.yml` | none (`no-cache: true`)                                                                                                                                                                                    | release and publish paths do not consume shared task or package caches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | not applicable                                                                                                                                                                                         |
| Local development (`scripts/vp-local-run.mjs`)                    | per-user directories outside every checkout                                                                                                                                                                | **clean checkout:** one directory shared by every clean checkout of the same repository at the same commit, `repo-<repository>/head-<commit>/<environment>`; **dirty or untracked checkout:** a directory of its own, `checkout-<path>/state-*/<environment>`, so its files are never replayed elsewhere. The `<environment>` part is the build-relevant environment (lockfile, config, toolchain, platform), and tasks whose output embeds the checkout path carry `ORCH_CHECKOUT`, so another checkout misses instead of replaying a foreign path. Bypass (plain `vp run`) when `CI` or `VITE_CACHE_PATH` is set or the directory fails its safety checks | the developer's own runs                                                                                                                                                                               |
| R2 task-cache transport                                           | `scripts/vp-r2-cache*.mjs`                                                                                                                                                                                 | off by default (`ADEA_VP_R2_CACHE_ENABLED`), not wired to any workflow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | nothing                                                                                                                                                                                                |

Hosted writes are therefore of three kinds: the production cache (push and manual dispatch on the default branch), the reader
namespace (push only), and the opt-in proof lane's explicit `RUNNER_TEMP` path (its own branch and manual dispatch). Pull requests
restore and never save.

No authentication, session or permission read is cached by any of the above; those belong to the routing tracker,
#1562, and nothing here changes them.

## 4. Local suites at this head

Every cache-related script suite, run on the pinned toolchain at `2f3bfcde`: 322 pass, 0 fail, 14 files
(`cache-database-isolation`, `cache-reuse-qualification`, `hosted-cache-key-model`,
`task-cache-qualification.contract`, `toolchain-pin`, `vite-plus-proof`, `vp-local-run`,
`vp-local-run-git-excludes`, the `vp-r2-cache*` suites and `build-cache-routing`).

## 5. Not claimed

- **Live R2.** R2 is off. Whether `If-None-Match: *` makes the final-key promotion atomic under concurrent writers
  on a real bucket, and the adapter against a real binding, are unmeasured: there is no bucket, and creating one
  and a credential needs separate approval.
- No hosted cache archive was downloaded or scanned (§2). The scan covers a locally built cache with the same
  structure, not the bytes GitHub holds.
- No hosted run restored a cache for an unchanged head, so the workflow's own same-head assertion (all tasks hit
  after a fresh-runner restore) has not been exercised on hosted infrastructure (§1).
- Nothing here changes a workflow, a key, a budget or a threshold.

## Appendix: the archive scanner

Run as `python3 -I archive_scan.py <canary-file> <plain-tar>...` on each decompressed archive. It never extracts.

```python
import re, sys, tarfile, io, os
# Reads tar members in memory; nothing is ever extracted to disk.
canary = open(sys.argv[1]).read().strip().encode()
tars = sys.argv[2:]
SHAPES = re.compile(rb'ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{32,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----')
NAMES = re.compile(r'(^|/)(\.env[^/]*|\.npmrc|[^/]*\.pem|[^/]*\.key|[^/]*secret[^/]*)$', re.I)
tot = dict(archives=0, members=0, bytes=0, canary_name=0, canary_content=0, shapes=0, unsafe=0, links=0, special=0, bad_names=0)
shape_files = []
for path in tars:
    tot['archives'] += 1
    with tarfile.open(path, 'r:') as tf:
        for m in tf:
            tot['members'] += 1
            n = m.name
            parts = n.split('/')
            if n.startswith('/') or '..' in parts: tot['unsafe'] += 1; print('UNSAFE path', path, n)
            if m.issym() or m.islnk(): tot['links'] += 1; print('LINK', path, n, '->', m.linkname)
            if not (m.isreg() or m.isdir()) and not (m.issym() or m.islnk()): tot['special'] += 1
            if canary in n.encode() or (m.issym() or m.islnk()) and canary in m.linkname.encode(): tot['canary_name'] += 1
            if NAMES.search(n): tot['bad_names'] += 1; print('NAME', n)
            if m.isreg():
                data = tf.extractfile(m).read()
                tot['bytes'] += len(data)
                if canary in data: tot['canary_content'] += 1
                if SHAPES.search(data): tot['shapes'] += 1; shape_files.append(n)
print(tot); print('shape matches in:', shape_files)
```
