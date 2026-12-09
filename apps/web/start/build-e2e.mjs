// Builds the app the browser suite runs against: the ordinary app build with the workspace kept
// in the client (as the desktop build keeps it) and Vite's development mode, so the suite's
// fixture switches (`devE2e=preserved`, `chatE2e=visual`) still exist. The output goes to
// .e2e-build/dist and names its own Worker with no route (vite.e2e.config.ts), so nothing in it can
// be deployed to octy.ink. The production dist/ is never written.
//
// Every Vite build of this app rewrites the Cloudflare deploy redirect (.wrangler/deploy/config.json)
// to its own output. It is restored byte for byte afterwards, so an ordinary deploy still resolves
// to the production output and never to this one.
import { spawn } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { E2E_WORKER_NAME, e2eBuildDirectory } from './e2e-build-paths.mjs'

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const redirect = resolve(web, '.wrangler/deploy/config.json')
const output = e2eBuildDirectory(web)

async function readIfPresent(path) {
  try {
    return await readFile(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

let child
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => {
    if (child?.pid) process.kill(-child.pid, 'SIGTERM')
  })

function run(command, args, env = process.env) {
  return new Promise((ok, fail) => {
    child = spawn(command, args, { cwd: web, stdio: 'inherit', detached: true, env })
    child.once('error', fail)
    child.once('exit', (code, signal) =>
      code === 0 ? ok() : fail(new Error(`${command} ${args.join(' ')} exited ${code ?? signal}`))
    )
  })
}

const redirectBefore = await readIfPresent(redirect)
await rm(output, { recursive: true, force: true })
const started = Date.now()
try {
  await run('bun', ['../../scripts/build/assets/sync-assets.mjs'])
  // `--mode development` alone still builds with NODE_ENV=production, which compiles every
  // `import.meta.env.DEV` to false; NODE_ENV=development keeps them true, as on the dev server.
  await run(
    'bun',
    ['x', 'vite', 'build', '--config', 'vite.e2e.config.ts', '--mode', 'development'],
    {
      ...process.env,
      NODE_ENV: 'development',
    }
  )
} finally {
  if (redirectBefore === null) await rm(redirect, { force: true })
  else await writeFile(redirect, redirectBefore)
}

const redirectAfter = await readIfPresent(redirect)
const restored =
  redirectBefore === null
    ? redirectAfter === null
    : redirectAfter !== null && Buffer.compare(redirectBefore, redirectAfter) === 0
if (!restored) throw new Error('the deploy redirect was not restored after the e2e build')

const worker = JSON.parse(await readFile(resolve(output, 'server/wrangler.json'), 'utf8'))
const routes = [...(worker.routes ?? []), ...(worker.route ? [worker.route] : [])]
if (worker.name !== E2E_WORKER_NAME || routes.length > 0 || worker.workers_dev !== false)
  throw new Error(`the e2e build's Worker is not the local-only ${E2E_WORKER_NAME} Worker`)

console.log(
  JSON.stringify({
    output,
    worker: worker.name,
    seconds: Math.round((Date.now() - started) / 1000),
  })
)
