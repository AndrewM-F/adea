# Adea

Adea is a free, open-source agentic development environment. Run Claude Code, Codex, OpenCode
and Pi side by side, with Octy to plan and delegate the work. Octy is the lead agent (built on
Pi Durable) and Adea's mascot. It is local first: no account is required, and provider keys stay
on your machine.

This repository holds the web app, the Electrobun desktop shell, and the shared packages behind
them. The 3D scenes live in the private Agent Sim repo and run in an optional, separately hosted
Sim frame; this repo ships the scene-manifest protocol, the Sim frame bridge, and the fallback
shown when no Sim host is approved. Cortana is a separate product that Adea can use as a context
provider. See [ADR 0016](https://adea.dev/docs/reference/adea/) for positioning.

Issues, milestones, merge requests, CI and releases live on
[GitLab](https://gitlab.com/adea-ai/ade/adea). GitHub is a read-only mirror with issues and pull
requests turned off.

## Stack

- Vite+ (`vp run` task graph), TanStack Start, SolidJS, and TypeScript
- Bun 1.4.4 for installation, scripts, tests, and TypeScript checking
- Scene manifests and scene performance types via `@adea-ai/spatial`
  (the Three.js runtime, scenes, and asset pipeline live in Agent Sim)
- TanStack Query's Solid bindings for server state and `solid-js/store` for
  client-only coordination
- Shared Solid components from published `@adea-ai/ui`, with theme contracts
  from `@adea-ai/themes` and app-owned adapters in `@adea-ai/app-ui`
  ([decision 0007](https://adea.dev/docs/reference/adea/))
- Vite 8 (Rolldown) for the app and library builds, `tsc` for declarations and
  type-only packages ([decision 0008](docs/decisions/0008-build-bundler-vite-vs-bun.md))

Published `@adea-ai/ui` source is excluded from the web server's dependency
optimizer so the Solid plugin compiles it for SSR. This also applies to standalone
authentication pages that render shared controls before hydration.

## Local development

```text
bun install
portless
```

Portless runs the web app at [https://adea.localhost](https://adea.localhost)
with a stable named route instead of a fixed development port. Portless requires
Node.js 24 or newer; Bun remains the repository's package manager and test runner.

Workspace bootstrap and temporary guest sessions are persistence-backed. Start the
local PostgreSQL service and load the example server environment before launching
the app:

```sh
cp apps/web/.env.example apps/web/.env.local
docker compose up -d --wait postgres
set -a
. apps/web/.env.local
set +a
bun run --cwd packages/db db:migrate
```

`apps/web/.env.local` is ignored and must never be committed. The `DATABASE_URL`
value is server-only; do not rename it to a `ADEA_PUBLIC_` or `VITE_` variable.

The local database is `adea`, with the roles `adea_local_admin`, `adea_local_app`
and `adea_local_migration`. A machine set up before the rename still has
`agent_hq`, `agent_hq_local_admin`, `agent_hq_local_app` and
`agent_hq_local_migration` in its Compose volume (the init scripts only run on an
empty volume). Stop anything connected to it and run `bun run db:rename-local`
once: it renames the database and roles in place, keeping every row, and updates
the old URLs in `apps/web/.env`, `.env.local` and `.dev.vars`. It refuses rather
than guesses when both old and new names exist, and is safe to run again.

For a direct, non-Portless launch, use `PORT=3004 bun run dev`.

- Home workspace: [https://adea.localhost/?scene=home](https://adea.localhost/?scene=home)
- Work workspace: [https://adea.localhost/?scene=work](https://adea.localhost/?scene=work)
- Room designer: append `&roomDesigner=1` to the selected scene URL (renders
  the engine-unavailable state in builds without Agent Sim)

Cross-app portal defaults use `adea.localhost` and `world.localhost`. Set
`ADEA_PUBLIC_WORLD_URL` when the sibling World app uses a different
Portless name.

The asset sync step stages tracked scene manifests from
`@adea-ai/spatial` into `apps/web/public/assets`, an ignored build directory.
The spatial engine itself lives in the private Agent Sim repository and runs
in the separately hosted Sim frame.

## Plugin marketplace

Adea consumes the authoritative registry through the same-origin server
proxy. The proxy calls authenticated Control Plane APIs for verified core
catalog metadata and installation state. The browser may fetch a smaller
public browsing index directly, but accepts it only after its declared digest
and catalog ID match the verified catalog. Icons can load from publication,
upstream, or third-party URLs. These display paths do not download plugin
source or grant installation or execution authority. The registry's
stable latest pointer is
[`catalog-latest.v1.json`](https://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/catalog-latest.v1.json),
and each verified catalog is pinned by its `catalogId`, which is also its
immutable snapshot path.

The shared marketplace provider verifies the catalog schema, canonical catalog
digest, `integrity.json`, and byte-identical latest pointer before mapping the
entries into the workspace UI. It preserves each source-qualified `pluginId`,
exact `releaseId`, `canonicalContentDigest`, provenance,
`harnessCompatibility`, `securityClassification`, and connector/credential
requirements. `metadata-only` entries are visible as unavailable metadata and
cannot be enabled. A stale last-known-good catalog is labeled stale; a failed
verification is fail-closed.

Adea browses catalog metadata. Add/Enable submits the exact plugin
and release pins, requested harness, and workspace/user identity to Control
Plane. It does not claim local installation state, download upstream content,
or execute plugin content. Control Plane owns authorization, connector and
credential resolution, server-side release verification, installation state,
and execution records. A returned `installed` state does not prove that plugin
files have been materialized or a harness has been activated. See [`docs/marketplace-consumer.md`](https://adea.dev/docs/reference/adea/)
for the integration contract and required environment variables.

## Documentation

[`docs/README.md`](docs/README.md) lists every spec, guide, decision and record in this
repository. The architecture diagrams live in
[`docs/architecture/diagram-sources.md`](docs/architecture/diagram-sources.md), and product
names and direction are in [ADR 0016](https://adea.dev/docs/reference/adea/). PRDs, TDDs
and the roadmap live in the Adea Google Docs folder, not here.

## Runtime and asset performance

The spatial engine (InstancedMesh scene fields, frustum culling, Meshopt GLB
and KTX2/Basis decoding, asset optimization, performance budgets) lives in
the private Agent Sim repository. This repository stages only the tracked scene
manifests from `@adea-ai/spatial` into `apps/web/public/assets`. Public build
inputs and the conventional UI do not require a private engine pack. Install
the pinned dependencies and configure local PostgreSQL for persistence-backed
workspace flows and integration tests as described above. The app shows the
Sim in an optional, separately hosted frame. Its private host consumes a
prepared engine export, and desktop builds exclude that export. Without an
approved launch authority the app shows the unavailable state. See
[hosted Sim integration](https://adea.dev/docs/reference/adea/) for local acceptance
and remaining rollout decisions.

## Verification

```text
bun install --frozen-lockfile
bun run format:check
bun run lint
bun run typecheck
bun run test
bun run test:integration
bun run build
bun run test:packaged
bun run test:browser:desktop-client

# Force Chromium headless (useful for CI or local non-interactive runs)
PLAYWRIGHT_HEADLESS=1 bun run test:e2e
```

CI runs on GitLab (`.gitlab-ci.yml`, built on the shared `adea-ai/misc/ci-templates`).
Merge request pipelines run the static, build and security checks. The tests (unit,
integration, E2E, the three database proofs on a disposable PostgreSQL 18 service, Sim and
the Cloudflare preview guard) run on the merge train against the merged result. Drafts run
nothing. Package unit tests fan out through Vite+ (`vp run`). CircleCI runs release-please and
publishes packages from `main`.

`bun run test:unit` includes an 80% line-and-function coverage gate for the
durable authentication, persistence, and repository-boundary code exercised by
`packages/auth/tests/unit`, `packages/db/tests/unit`, and `scripts/*.test.ts`.
It writes an ignored LCOV report to `coverage/lcov.info`. The integration entry
point runs the provider-neutral and PostgreSQL cases together. When no database
variables are exported, it starts the repository's local PostgreSQL Compose
service, verifies the restricted migration/runtime roles, applies migrations
deterministically, and runs the complete integration suite. CI and explicit
hosted runs must provide all three canonical variables (`DATABASE_URL`,
`DATABASE_URL_UNPOOLED`, and `DATABASE_MIGRATION_URL`) for an isolated test
target; production or owner credentials are not valid test targets.

`bun run build` covers the workspace packages and the TanStack Start
production build. Packaged macOS desktop evidence uses `bun run test:packaged`,
and the desktop client check uses `bun run test:browser:desktop-client`. The root
package does not expose a `test:smoke` script or a generic native-compiler
check. The headless E2E command above provides functional and layout coverage
for shell and chat flows; scene performance gates live with the engine in
Agent Sim.
