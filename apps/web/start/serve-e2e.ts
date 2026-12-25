// Serves the browser suite's build (start/build-e2e.ts) in workerd through `wrangler dev`, the way
// a deployed Worker runs it: the built Worker and its static assets, no Vite and no transforms.
// Usage: node start/serve-e2e.ts <port>
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { E2E_WORKER_NAME, e2eBuildDirectory } from './e2e-build-paths.ts'

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = e2eBuildDirectory(web)
const config = resolve(output, 'server/wrangler.json')
const port = Number(process.argv[2])
if (!Number.isInteger(port) || port < 1024)
  throw new Error(`a port >= 1024 is required, got ${port}`)
if (!existsSync(config))
  throw new Error(`no e2e build at ${output}: run \`bun run --cwd apps/web build:e2e\` first`)
// The one Worker this script will ever start: refuse anything that could be the deployed app.
if (
  (JSON.parse(readFileSync(config, 'utf8')) as { readonly name?: unknown }).name !== E2E_WORKER_NAME
)
  throw new Error(`${config} is not the e2e build's Worker (${E2E_WORKER_NAME})`)

const child = spawn(
  'bun',
  [
    'x',
    'wrangler',
    'dev',
    '--config',
    config,
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--persist-to',
    resolve(web, '.e2e-build/state'),
    '--show-interactive-dev-session=false',
    '--log-level',
    'warn',
    // Made up for this Worker, so a page can tell that a visitor is signed out: without them the
    // session cannot be read, which the app shows as an outage. No account exists behind them, and
    // a visitor without a cookie never reaches the database.
    '--var',
    'AUTH_SECRET:browser-suite-made-up-secret-0123456789',
    '--var',
    'AUTH_DATABASE_URL:postgresql://auth_fixture:auth_fixture@127.0.0.1:55432/adea?sslmode=disable',
  ],
  { cwd: web, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }
)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(signal, () => child.kill(signal))
child.once('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
