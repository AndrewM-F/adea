# TanStack Start web host

The web host for the Adea browser workspace: a TanStack Start Worker built with
Vite and the Cloudflare Vite plugin.

**Deploy:** `bun run deploy` from `apps/web`. See [CLOUDFLARE.md](../CLOUDFLARE.md) for
Worker setup, secrets, and caching.

## Architecture

- `src/start/worker.ts` is the Worker entry. It captures Cloudflare bindings
  (Hyperdrive), enforces the migration-era HTTP policy for dynamic responses,
  and runs the account entry policy before any workspace document is rendered.
  Requests for the unsupported root scripts `/wp-login.php` and `/xmlrpc.php`
  receive a small private/no-store 404 before document rendering. API paths,
  invitation paths and auth return targets retain their existing handlers.
  Secret-store hydration still precedes this policy; the rejection avoids SSR,
  not all upstream Worker work. HEAD returns the same status/private headers
  with an empty body; GET and POST retain the small text response.
- `src/start/routes/` holds the route tree: the root document, the auth
  documents and every API route. API routes are ordinary `createFileRoute(...)`
  files with `server.handlers` (`GET`/`POST`/`PATCH`/`DELETE`/`OPTIONS`), for
  example `/api/workspaces/bootstrap`, `/api/v1/workspaces/...`,
  `/api/auth/desktop/...` and the auth proxy at `/api/auth/*`.
- `packages/auth` wraps the framework-neutral Better Auth service.
  `src/server/auth-request-context.ts` adapts TanStack Start's
  request storage to the toolkit's `RequestContext`, which carries the
  server-side session and cookie contract.
- `src/server/` holds the workspace principal, authorization,
  temporary-session, desktop and marketplace code. In `request-scope.ts`,
  per-request database connections register a cleanup callback and close once
  the response is produced.
- The workspace UI is browser-only: the same shared state (TanStack Query's
  Solid bindings plus the Solid workspace store), theme/audio providers,
  settings, plugins, conventional workspace, and optional spatial entry
  points. `src/components/lazy-component.tsx` keeps those entries deferred.
- Web development startup checks named `@lucide/solid` imports in reachable
  published shared-UI modules against `start/lucide-solid-dev-shim.tsx` and fails
  before serving modules if an export is missing. It follows static ESM imports
  and re-exports: a root-barrel import links every statically re-exported
  component even when the app selects one public name. Direct subpaths stay
  narrow. Literal lazy imports are inspected for missing icon exports without
  being loaded or executed. Tailwind source discovery still follows selected
  exports, so unused barrel components do not expand the production CSS source
  list.
- Solid compiles hydratable output only where a server-rendered page needs it
  (`start/solid-compile.ts`). The workspace route is `ssr: false` inside
  `ClientOnly`, so the browser build compiles `packages/dev-view`,
  `packages/workspace-ui`, `packages/workspace-nav`, the web app's own components
  and the published shared-UI components, except those a server-rendered page
  uses, without the hydration helpers. The
  production build fails if one of those modules lands in the server bundle; a
  shared component that a server-rendered page starts using joins
  `SERVER_RENDERED_UI` in that file, and an app component `SERVER_RENDERED_PAGE`.

Tailwind source scanning for the published `@adea-ai/ui` package follows the
web client entry's runtime imports, including nested component imports and
literal dynamic imports. The Vite configs generate relative source directives
under `apps/web/node_modules/.cache/adea-ui-tailwind-sources.css`; unrelated
components added to the package barrel do not enter the consumer source list.
Both web and desktop builds compare that list with the rendered shared UI
modules recorded by the client build and fail if a rendered module is missing.
Type-only imports are ignored; unresolved shared UI imports and non-literal
runtime imports fail closed because their Tailwind sources cannot be proven.

The shared utility host, command helper and lazy status models use one
nonrecursive chunk group in `vite.config.ts`; shared UI primitives use another.
Other pane components and model dependencies retain their existing boundaries,
and model dependencies must not become Chat dependencies. Short internal names
for the navigation-icon and shared-primitive groups reduce repeated preload-path
bytes without changing those boundaries. The byte budgets are in
`scripts/build/client-bundle-budgets.ts`, and `start:verify` checks every
route/startup closure.
Runtime-contract grouping is nonrecursive so focused reply DTO dependencies keep
their existing lazy boundaries. The lean envelope, kind discriminators, Unicode
and CBOR length helpers stay together; complete event semantics remain a separate
module so history admission does not pull its validators into unrelated utilities.
Shared lazy badge and empty primitives co-locate with the existing lazy UI helpers,
using the same grouping qualified on the runtime queue integration.

## Entry policy

Documents pass the entry policy in the Worker before rendering
(`src/server/workspace-entry-access.ts`):

- No session: `307` to `/auth/sign-in`, on every page that is not open.
- Allowlist configured and a non-listed account: the early-access notice.
- Local development renders the workspace at `/`, and lets guests in when no
  allowlist is configured.

The decision travels to the document render on an internal header that is
stripped from inbound requests first, so a caller cannot forge it;
`/api/web-entry` also exposes the decision as JSON for tests and monitors.

## Validation

Use Node 26.15.0 and Bun 1.5.0. From the repository root:

```sh
bun install --frozen-lockfile
bun run build:web-deps
bun run --cwd apps/web start:verify   # unit tests, build, typecheck, client guard
bun run build:cloudflare
bun run --cwd apps/web start:check-routes  # URL surface and hashed-asset caching gate
bunx playwright install chromium
bun run --cwd apps/web start:test:local
bun run --cwd apps/web start:test:auth-worker # Local auth Worker test without browser E2E
```

`start:verify` builds first because the tracked route tree is generated; rebuild
it after adding a route before running typecheck. `start:check-bundle` reads the compiled client output plus the build
plugin's module evidence and fails rather than reporting success without them.
Web and canonical desktop client builds fail if they render a shared UI module
the selective Tailwind sources missed (`@adea-ai/ui/vite` checks the bundle).
The client graph disallows database, auth-server, and Worker-entry modules;
only three explicitly public environment variables are substituted (no blanket
`process.env` or `VITE_*` export).

`start:test:local` starts a disposable Docker Compose PostgreSQL project,
applies the reviewed application and Better Auth migrations to isolated
schemas, runs the production-built Worker under `wrangler dev` on loopback
HTTPS, and runs the desktop/mobile browser suite against it. Before starting the
Worker, the Bun preparation phase applies Better Auth's isolated schema migrations
and runs a separate verification-enabled signup with an in-memory recording
delivery transport. The Worker itself uses verification-disabled synthetic
configuration, so its auth requests do not exercise delivery. It creates two
accounts concurrently, proves their cookies resolve only their own sessions,
revokes one account's sessions, logs out the other, and verifies each request's
PostgreSQL backend closes within the 10-second polling window after each response
batch. No email or other external service is contacted. The harness then enables
the account allowlist and asserts the restricted entry redirect, the restricted
guest API status, and that the Worker serves a real guest session and durable
writes. Logs and evidence stay under ignored `start/.checks/local-*`; production
credentials are never inherited.
`start:test:auth-worker` runs the same isolated auth Worker and database checks without launching
the Playwright browser suite.

Local HTTPS is required because production-built sessions use `Secure`
cookies; do not strip that attribute to make HTTP tests pass. The checks keep
certificate verification on: each run mints an ephemeral loopback certificate
with `openssl` (`start/loopback-tls.ts`), hands it to `wrangler dev`, and
trusts exactly that certificate for loopback requests, so nothing needs
`rejectUnauthorized: false`. The browser suite in `start/browser/` ignores
certificate errors, on loopback origins only.

`start:check-routes` boots the built Worker on its own and asserts the URL
surface against a real HTTP client: the signed-out root (sent to sign-in) and its
method contract (405 for POST), both auth documents, the auth proxy mount (never
404), the entry-gate endpoint, unknown API paths (404), unknown pages (sent to
sign-in), and the immutable `Cache-Control` on hashed assets.

### Browser acceptance

The browser suite is `start/browser/`. It checks that guest cookies, durable
writes and tenant isolation hold, and that a device can pair, prove it is live,
rotate its key and be revoked, while an untrusted desktop origin cannot pair.

The root Playwright config gives its managed dev Worker the same validated
`DATABASE_URL` as the Node fixtures, using Hyperdrive's
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` override. This keeps
an isolated worktree database from being mixed with `wrangler.jsonc`'s default
local port. Its separate `AUTH_HYPERDRIVE` override uses the guarded
`AUTH_DATABASE_URL` when selected; otherwise it points to an unused loopback
auth fixture identity, so unrelated browser tests can boot without production access.
With `PERF_BASE_URL`, the server is managed externally: set that
override to the same test database when starting it.

### Visual regression

`bun run test:e2e:visual` runs `apps/web/e2e/conventional-workspace.spec.ts`
with the committed pixel baselines, `-darwin` on macOS and `-linux` on Linux. A UI change that moves pixels refreshes both sets with
`--update-snapshots`; the spec mocks every API response and needs no database.

### Hosted acceptance

Automated hosted checks run against a production-built Worker with a distinct
name and secrets scoped to an isolated test database branch. They never use the
production Worker, database, or DNS:

```sh
ADEA_ACCEPTANCE_URL=https://<isolated-worker>.workers.dev bun run --cwd apps/web start:accept:hosted
ADEA_ACCEPTANCE_URL=https://<isolated-worker>.workers.dev bun run --cwd apps/web start:accept:gates
```

`start:accept:allowlist create` makes the accounts for the allowlist phases;
enable `ADEA_ALLOWED_EMAILS` on that isolated Worker, then run
`start:accept:allowlist verify`. See [VALIDATION.md](VALIDATION.md) for what to
record.

### Performance

`start:compare` measures two built loopback hosts with fresh browser contexts
and real guest sessions:

```sh
bun run --cwd apps/web start:compare \
  --baseline-url https://127.0.0.1:3105 --candidate-url https://127.0.0.1:3104 --runs 5
```

It records browser-observed DOM readiness, loaded JavaScript bytes, resource
transfer, request counts, and automation-observed view switches. It fails on
browser exceptions or failed workspace API responses. This is an unthrottled
desktop lab measurement, not field INP or production LCP.

## Rollback

Revert the code and deploy again. Cloudflare refuses a rollback to a version from
before the `RequestRunner` class; see
[CLOUDFLARE.md](../CLOUDFLARE.md#requests-run-in-a-durable-object). Do not reset or
delete user data.

## References

- [TanStack Start](https://tanstack.com/start/latest/docs/framework/solid/overview)
- [TanStack Solid Router search params](https://tanstack.com/router/latest/docs/framework/solid/guide/search-params)
- [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/)
- [Decision: SolidJS on TanStack Start](https://adea.dev/docs/decisions/adea/adr-039-solid-tanstack-start/)

## Stream disconnect qualification

Both `wrangler.jsonc` and the release deploy configuration in
`cloudflare.config.ts` opt in to Cloudflare's `enable_request_signal` flag so
an incoming disconnect can reach the event route's existing abort handler. That
handler stops the poll loop, releases its connection slot and lets the retained
request scope close its database client after in-flight work settles. The route's
authorization and cleanup ordering are unchanged.

Disconnect notification is write-driven in the native local fixture. An idle
connection can wait until the next 15-second heartbeat; this is not a promise of
immediate TCP-disconnect detection or a hosted timing bound.

After building, run `bun run --cwd apps/web start:test:disconnect`. It resolves
workerd from the locked Wrangler dependency and serves the current built Worker
directly on loopback HTTPS, with an isolated synthetic PostgreSQL database and
local Hyperdrive TCP binding. The no-flag control must continue polling after
socket closure; configured idle and active streams must abort, close the original
stream database connection once, and issue zero SQL in three settled ten-second
windows. The client closes its response, request and socket explicitly. The
fixture passes no production credentials, restricts Worker outbound traffic to
loopback, and removes only its own processes, database and compose volume.
`start:test:local` includes this regression after the existing browser checks.
These local results do not establish current production CPU,
Hyperdrive usage, hosted-database cost reductions, or browser hidden/resume behavior.
