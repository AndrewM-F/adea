import { defineConfig, devices } from '@playwright/test'

import { E2E_DEV_SERVER_SPECS } from './scripts/e2e/e2e-dev-server-specs.mjs'
import { assertLocalTestTargets } from './scripts/orchestration/test-target-guard.mjs'

// Browser lanes reach only local servers and databases (or the CI-created
// branch); a base URL or database URL inherited from the shell is checked first.
assertLocalTestTargets()

// PERF_BASE_URL points the suite at an already-running server and disables
// the managed webServer below. E2E_PORT is the local-run escape from the
// shared port 3000: the managed server starts on 127.0.0.1:<E2E_PORT> with
// --strictPort, so a stale or foreign listener can never be silently reused
// (the local lane reuses an existing server on the default port). CI leaves
// both unset and gets the historical behavior unchanged.
const isolatedPort = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : undefined
if (isolatedPort !== undefined && (!Number.isInteger(isolatedPort) || isolatedPort < 1024)) {
  throw new Error(`E2E_PORT must be an integer >= 1024, got ${process.env.E2E_PORT}`)
}
const baseURL =
  process.env.PERF_BASE_URL ??
  (isolatedPort === undefined && process.env.E2E_SERVER !== 'build'
    ? 'http://localhost:3000'
    : `http://127.0.0.1:${isolatedPort ?? 3000}`)
// The E2E web server boots the app, which needs a migrated database. CI and
// local shells without DATABASE_URL fall back to the compose Postgres that
// scripts/e2e/e2e-setup.mjs starts (same defaults as test-integration.mjs).
const e2eDatabaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable'
const e2eDatabaseEnvironment = process.env.DATABASE_URL
  ? {}
  : {
      DATABASE_URL: e2eDatabaseUrl,
      DATABASE_URL_UNPOOLED:
        'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable',
      DATABASE_MIGRATION_URL:
        'postgresql://adea_local_migration:adea_local_migration@127.0.0.1:55432/adea?sslmode=disable',
    }
// E2E_SERVER picks what the suite runs against. `dev` (the default, and every local run's
// behavior so far) starts the app's Vite dev server. `build` serves the e2e build
// (`bun run --cwd apps/web build:e2e`, start/build-e2e.mjs) in workerd: no Vite, no module
// transforms and no warm-up, so a CI shard starts its first test about two minutes sooner, and
// every shard serves the same files the e2e-build job made once. Specs that import modules from the dev
// server itself (scripts/e2e/e2e-dev-server-specs.mjs) run in the `dev-server` project against a dev
// server on the next port, started only when the run includes one of them.
const server = process.env.E2E_SERVER ?? 'dev'
if (server !== 'dev' && server !== 'build')
  throw new Error(`E2E_SERVER must be dev or build, got ${process.env.E2E_SERVER}`)
const servesBuild = server === 'build' && !process.env.PERF_BASE_URL
const port = isolatedPort ?? 3000
const devServerPort = servesBuild ? port + 1 : port
const devServerURL = servesBuild ? `http://127.0.0.1:${devServerPort}` : baseURL
// The specs this run names: scripts/e2e/e2e-playwright.mjs passes them in ADEA_E2E_SPECS; a run by
// hand names them on the command line, and a run that names none runs them all.
const namedSpecs = (
  process.env.ADEA_E2E_SPECS?.split('\n') ?? process.argv.filter((arg) => arg.includes('.spec.ts'))
).filter(Boolean)
const devServerSpecs = E2E_DEV_SERVER_SPECS.map((spec) => spec.slice('apps/web/e2e/'.length))
const devServerSpecGlobs = devServerSpecs.map((name) => `**/${name}`)
const runsDevServerSpec =
  namedSpecs.length === 0 ||
  namedSpecs.some((spec) => devServerSpecs.some((name) => spec.split(':')[0]!.endsWith(name)))
const webServerEnvironment = {
  ...process.env,
  ...e2eDatabaseEnvironment,
  // Local Hyperdrive otherwise keeps wrangler.jsonc's fixed port,
  // splitting Worker requests from the Node fixture's test database.
  // https://developers.cloudflare.com/hyperdrive/configuration/local-development/
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: e2eDatabaseUrl,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_AUTH_HYPERDRIVE:
    process.env.AUTH_DATABASE_URL ??
    'postgresql://auth_fixture:auth_fixture@127.0.0.1:55432/adea?sslmode=disable',
}
const devServer = {
  command:
    isolatedPort || servesBuild
      ? `cd apps/web && bun run dev -- --port ${devServerPort} --strictPort --host 127.0.0.1`
      : 'cd apps/web && bun run dev',
  url: devServerURL,
  reuseExistingServer: !process.env.CI && isolatedPort === undefined,
  // The dev server (asset sync + vite) can take minutes to answer on a loaded
  // shared CI runner; a slow start is not a test failure, so CI waits longer.
  timeout: process.env.CI ? 300_000 : 120_000,
  env: webServerEnvironment,
}
const buildServer = {
  command: `node apps/web/start/serve-e2e.mjs ${port}`,
  url: baseURL,
  reuseExistingServer: false,
  timeout: process.env.CI ? 120_000 : 60_000,
  env: webServerEnvironment,
}

const headless = process.env.PLAYWRIGHT_HEADLESS ? process.env.PLAYWRIGHT_HEADLESS === '1' : true

export default defineConfig({
  testDir: 'apps/web/e2e',
  testMatch: '**/*.spec.ts',
  // Keep the existing platform baselines when the app and dev-server projects are named.
  snapshotPathTemplate: '{testDir}/{testFilePath}-snapshots/{arg}{-platform}{ext}',
  // Runs after the managed webServer answers; see the helper for why. The e2e build needs no
  // warming, so a build run warms only its dev server, and only when it starts one.
  globalSetup:
    !servesBuild || runsDevServerSpec ? './apps/web/e2e/helpers/warm-dev-server.ts' : undefined,
  // Guest coverage walks the chat workspace and the engine-unavailable
  // fallback; WebGL scene gates live with the engine in Agent Sim.
  timeout: 90_000,
  // These gates create real WebGL contexts; serializing them avoids GPU and
  // asset-load contention that would make the measurements nondeterministic.
  fullyParallel: false,
  workers: 1,
  // A dev server can stall a page's first module-graph load while Vite
  // re-optimizes dependencies (the transport flake the visual lane's warm-up
  // step documents), so element expectations outwait the 5s default instead of
  // reporting a cold chunk load as a product failure. Screenshot comparisons
  // keep their own shorter budget via expect.toHaveScreenshot defaults.
  expect: { timeout: 15_000 },
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    ...devices['Desktop Chrome'],
    // Run the full Chromium instead of its headless shell. The shell leaves out
    // browser-client binders such as on-device speech recognition, and the web
    // voice client's availability probe then terminates the renderer.
    channel: 'chromium',
    baseURL,
    headless,
    navigationTimeout: 120_000,
    ignoreHTTPSErrors: true,
    // Headless Chromium selects SwiftShader on macOS, and forcing Metal in
    // headless mode can stall shader compilation. A visible, hardware-backed
    // browser keeps the 3D gate representative and deterministic on Mac.
    launchOptions:
      process.platform === 'darwin' && !headless ? { args: ['--use-angle=metal'] } : undefined,
    // CI retries a failed test once, so the retry records the trace of every failure and flake.
    // retain-on-failure recorded one for every passing test too and threw it away: about a fifth of
    // a 2-CPU shard's time. Local runs have no retries and keep a trace of each failure.
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
  },
  projects: servesBuild
    ? [
        { name: 'app', testIgnore: devServerSpecGlobs },
        { name: 'dev-server', testMatch: devServerSpecGlobs, use: { baseURL: devServerURL } },
      ]
    : [{ name: 'app' }],
  webServer: process.env.PERF_BASE_URL
    ? undefined
    : servesBuild
      ? [buildServer, ...(runsDevServerSpec ? [devServer] : [])]
      : devServer,
})
