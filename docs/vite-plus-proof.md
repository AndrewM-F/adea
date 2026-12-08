# Task cache qualification

The current hosted proof is
[Task cache qualification](../scripts/fixtures/retired-github-workflows/task-cache-qualification.yml).
It exercises the real production `orch:build` graph in `vite.config.ts` and
`scripts/orch-graph.mjs`; there is no separate branch-specific qualification
workflow or historical Code Foundry runtime.

## Hosted cache contract

The workflow runs for relevant ready pull requests and default-branch changes,
and can be dispatched manually. Runtime versions come from `package.json`.

- Each job first builds with an empty cache directory and records a cold output
  manifest, independent of any restored archive.
- It removes only graph-owned outputs before the restored and warm builds, then
  compares their manifests byte-for-byte with the cold baseline.
- A restored archive qualified for the same head must hit every cacheable task.
  A stale or partial restore must rebuild missing work correctly; it is not
  represented as a complete hit.
- The warm pass must replay every cacheable task. The expected count is derived
  from the current graph, never a historical literal.
- Archive identity includes OS, architecture, lockfile, build configuration,
  runtime manifest, toolchain file and qualification workflow. Run and attempt
  suffixes distinguish writers while the matching prefix permits reuse.
- Only successful default-branch jobs publish caches. Pull requests only restore.
  This lane does not fetch private assets, call services or deploy anything.

`scripts/vite-plus-proof.mjs` owns output inventory, summary checking and manifest
comparison. For a fresh local diagnostic use its documented command-line options;
for hosted evidence use the workflow's current run logs and artifacts. Do not use
old benchmark receipts as evidence for the current source or toolchain.

## Local shared cache

`bun run build` runs `node scripts/vp-local-run.mjs orch:build` instead of `vp run orch:build`. The wrapper picks the
directory `VITE_CACHE_PATH` names from the state of the checkout, outside every checkout:

```text
$ADEA_VP_CACHE_HOME (or $XDG_CACHE_HOME/adea-vp, or ~/.cache/adea-vp; absolute paths only)
  repo-<sha256 of the git common directory>/        clean checkouts of one repository
    head-<commit>/<environment key>/                clean: every clean worktree at that commit shares it
  checkout-<sha256 of the checkout path>/<key>/     local changes, untracked files or no commit: that checkout only
    state-changed/ or state-no-commit/
```

The environment key covers the Vite+ version, the Node version, platform and architecture, the bytes of `bun.lock` and
`vite.config.ts`, and the variables named `NODE_ENV`, `NODE_OPTIONS`, `BUN_*`, `VITE_*`, `ORCH_*` and `NPM_CONFIG_*`.
Changing any of them selects another directory, so the run starts cold and leaves the other state's entries alone; going
back to the first state replays its entries (A, B, A hits). Vite Task still fingerprints the files, declared variables and
`ORCH_TOOLCHAIN` of each task, so the directory only decides which entries are visible.

One platform never reads another platform's entries. The local environment key names the platform and the architecture, so
a macOS run and a Linux run of the same commit select different directories. The Actions task-cache key names the runner's
operating system and architecture (`${{ runner.os }}` and `${{ runner.arch }}`), so a hosted run never restores another
platform's archive. The shared R2 transport refuses a cross-platform entry for the same reason: the platform is part of the
toolchain identity its envelope carries, so an entry written on one platform is rejected on another rather than replayed.
The transport remains disabled; its boundary is covered by
[`vp-r2-cache-transfer.test.ts`](../scripts/vp-r2-cache-transfer.test.ts).

Sharing across checkouts is limited to outputs that are portable. `apps/web build` is the only task whose output embeds the
absolute path of the checkout that built it (`dist/server/wrangler.json`, `dist/server/index.js`, and the TanStack Start
manifest, whose file name is a hash of its content). Its cached command therefore carries `ORCH_CHECKOUT`, a hash of the
checkout's canonical path (`scripts/orch-graph.mjs`, `checkoutIdentity`). A different checkout misses on that task and
rebuilds it under its own path; it never replays another checkout's path. Every other task keeps its command and its input
tracking, so its entries are shared across clean checkouts at one commit.

Each directory is created only after its components pass `ensurePrivateDirectory`: no component above the home may be
writable by group or others (sticky directories excepted), no component below it may be a symbolic link, owned by another
user, or writable by group or others, and the directory must be its own real path. A directory that fails these checks
is not used.

Two runs that start at the same time can reach the same missing component. The one that creates it wins the race, and
the other uses the directory the winner made and judges it by what it is, exactly as it judges a directory that was
already there. A concurrent first use therefore does not push a run off the shared cache.

Locking (`withLock`). A run takes `<directory>.lock`, published atomically, and records the process group it started at
`<directory>.lock.run`.

- A lock is reclaimed only when its owner has exited and no process group recorded by it still runs. A reclaimer takes
  `<directory>.lock.reclaim`, re-checks the exact bytes it read, removes the stale run record of that owner, and only then
  removes the lock. The stale lock excludes every successor until its run record is gone, so no successor's run record can
  be removed by a reclaimer.
- A run record present when a lock is newly acquired was left by something other than a clean release. It is kept byte for
  byte, the lock is released, and nothing runs; the run falls back to bypass. Removing the file by hand is the recovery once
  no build is running.
- The reclaim mutex is never broken by its age or by a guess about its owner. While it is held, the wait is bounded and the
  run fails with a message naming it.
- Malformed, symbolic-link, non-file or foreign lock and run records are refused and kept, and the run falls back to bypass.
  An empty lock file is refused at once; it is not read as owner 0.
- Every wait is bounded by the lock timeout (60 minutes). A process group that a dead owner recorded keeps the lock held
  until the group has gone.
- A lock that is released while another run is reading it is absent to that reader, not a failure. The reader waits for the
  lock again. The lock file's existence is what excludes a second holder, so a reader that finds the file gone waits rather
  than runs, and the run that created the lock is the only one that may hold it. The same holds for a run record that is
  released while it is read: the owner it describes is judged by its process, not by a file that is no longer there.

After the lock is acquired, the directory is planned again under the lock. If the commit, the cleanliness or the directory
changed while the run waited, nothing is launched against the shared directory: the run goes through bypass.

Bypass, with no environment change, no directory, no lock and no `--cache`: `CI` is set (the hosted lanes run the same
`vp run` as before), `VITE_CACHE_PATH` is already in the environment, the cache home is not absolute, the directory fails
the checks, the lock is refused, or the checkout changed while the run waited. Run the wrapper with `-- <vp run args>` for
other tasks.

Known limits:

- A reclaimer killed while it holds `<directory>.lock.reclaim` leaves that mutex behind. The runs that follow wait, then fail
  with a message naming it. Removing the file by hand is the recovery; the wrapper never removes it by age.
- One entry per task per directory. Worktrees at one commit whose ignored, generated files differ overwrite each other's
  entries. The `apps/web build` entry is rebuilt when `apps/web/test/fixtures/source-contracts/.runtime` (written by the
  test suite) is present in one worktree and absent in another.
- The `apps/web build` task fingerprints the repository root listing. Adding or removing a root file turns its replay into
  a miss. Keep scratch files outside the checkout.
- Cross-checkout replay of `apps/web build` is not done. That task is cached per checkout, so a second checkout rebuilds it.
- A run stopped with Ctrl-C stops `vp` after the tasks it has started; the wrapper then exits 130 and releases its lock.
  The entries written before the stop stay valid, and the next run fills in the rest.
- In bypass mode `vp` uses its own default cache under `node_modules`, as it did before this wrapper.

Possible future alternative (not implemented, not required for this scoped approach): make `apps/web build` path-free, or
exclude it from the cache, so that it too shares across checkouts. The per-checkout identity described above is the accepted
approach for now.

## Regression coverage

The cache contracts are exercised by `scripts/vite-plus-proof.test.ts`,
`scripts/task-cache-qualification.contract.test.ts`,
`scripts/cache-database-isolation.test.ts`, `scripts/hosted-cache-key-model.test.ts`,
`scripts/cache-reuse-qualification.test.ts` and the local-wrapper tests.
