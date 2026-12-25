# Scripts

Every script the repository runs by path lives here, grouped by the part of the
system it serves. Package and app scripts stay in their own `scripts/`
directories; this tree is the repository-level lane.

| Directory        | What lives there                                                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/`          | App catalog: signing it, and crawling third-party submissions.                                                                                                                                           |
| `build/`         | Build and bundling: Cloudflare, Sim host, Windows extractor, bundle budgets, the shared Solid library Vite config, asset staging (`build/assets/`), the Vite+ R2 cache (`build/cache/`).                 |
| `checks/`        | Static checks and boundary tests: privacy, docs, Effect closure, desktop IPC/origin, tokens, themes, skills, UI imports. Auth qualification harnesses live in `checks/auth/`; UI checks in `checks/ui/`. |
| `ci/`            | CI plumbing: lane selection, changed paths, CPUs, test timeout, JUnit gates, the disposable PostgreSQL lanes, integration inventory/sharding/runner.                                                     |
| `database/`      | Database tooling: health and config, proof service, disposable PostgreSQL, and the fresh-account acceptance suite (`database/fresh-postgres-acceptance/`).                                               |
| `desktop/`       | Desktop shell lanes: platform formats, macOS signing, Hutch preflight, preview availability, the live-run check.                                                                                         |
| `dev-runtime/`   | Dev runtime and Dev View: the generated contract, resource reuse, packaged and soak lanes.                                                                                                               |
| `diagnostics/`   | Relay latency probe and verdict, Vite+ cache inspection.                                                                                                                                                 |
| `e2e/`           | End-to-end lanes: runner, Playwright, preparation, inventory, a11y audits; process fixtures in `e2e/fixtures/`.                                                                                          |
| `evidence/`      | Evidence and readiness: the manifest, candidate certification, final gates, readiness inventory.                                                                                                         |
| `fixtures/`      | Shared fixtures: hosted Sim desktop, Hutch preflight resolvers, retired workflow fixtures, and the unit-gate toolchain fixture (`fixtures/unit-gate/`).                                                  |
| `hooks/`         | The commit-msg and pre-push Git hooks that `install-hooks` installs.                                                                                                                                     |
| `installed-app/` | Installed-app qualification: acceptance journeys, native descriptors and runs, UI rows, optional-view verdicts.                                                                                          |
| `orchestration/` | Task graph and runners: `orch-*`, `vp-local-run`, `vite-plus-proof`, `unit-qualification`, test target guards, capture-provisioning wrapper.                                                             |
| `performance/`   | Measured performance: web performance, chat soak and verdicts.                                                                                                                                           |
| `release/`       | Release lanes: desktop release scripts, hosted desktop builds, package channels, publish and version tooling, release pin checks.                                                                        |
| `smoke/`         | Docker-backed smoke lanes: capture provisioning and disposable PostgreSQL volumes.                                                                                                                       |
| `tests/`         | Tests for the shared scripts at the root of this directory.                                                                                                                                              |
| `tooling/`       | Operator tooling: entry-point map, pinned toolchain, zstd shim, mobile settings normalisation, Railway plans.                                                                                            |

`install.sh`, `install.ps1` and `install.test.ts` stay at the root of this
directory on purpose: the release lane reads `scripts/install.sh` and
`scripts/install.ps1` out of each release tag, including tags cut before this
layout existed. The shared commands also stay at the root: `check-backend`,
`doctor`, `install-hooks`, `mr`, `preflight` and `sync-repos`, with
`check-typescript-only.ts`.

## Adding a script

Put it in the directory that names what it serves, next to the code it drives,
and keep its test beside it. When two scripts share an implementation, both
belong in the same directory so the relative import stays short. A script that
is run by CI is named in `.gitlab-ci.yml` or `.github/workflows/`; a script that
is run by a package is named in that package's `package.json`.
