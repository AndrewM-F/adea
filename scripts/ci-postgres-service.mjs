// Prepares a CI job's PostgreSQL service the way Compose prepares the local instance.
//
// GitLab CI containers have no Docker socket, so the integration and E2E jobs cannot start the
// Compose instance their scripts start locally. Each job gets its own `services:` PostgreSQL
// instead, created for that job and removed with it. Compose runs infra/postgres/init through the
// image's entrypoint; a service container cannot mount the checkout, so this script waits for the
// service and applies the same files as the administrative role. The roles and grants are then
// identical to a local run.
//
// The service answers on another container's address, and the lanes accept a database without TLS
// only on loopback (scripts/database-config.mjs, packages/db/src/config.ts, the test-target guard).
// So the job also forwards a loopback port to the service and hands the lanes the usual loopback
// URLs: nothing in the lanes learns about the service host.
//
//   bun scripts/ci-postgres-service.mjs wait <url>
//   bun scripts/ci-postgres-service.mjs init <admin-url>
//   bun scripts/ci-postgres-service.mjs forward <loopback-port> <service-host> [service-port]
import { SQL } from 'bun'
import { createConnection, createServer } from 'node:net'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const initDirectory = join(root, 'infra/postgres/init')

export function initFiles(directory = initDirectory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .toSorted()
    .map((name) => join(directory, name))
}

export async function waitForPostgres(url, { attempts = 60, delayMs = 1000 } = {}) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const sql = new SQL(url, { max: 1, connectionTimeout: 5 })
    try {
      await sql`select 1`
      return
    } catch (error) {
      lastError = error
      await Bun.sleep(delayMs)
    } finally {
      await sql.close()
    }
  }
  throw new Error(`PostgreSQL did not accept connections: ${lastError?.message ?? 'unknown'}`)
}

export async function applyInitFiles(url, files = initFiles()) {
  const sql = new SQL(url, { max: 1 })
  try {
    for (const file of files) {
      // Without parameters this is a simple query, so a file may hold several statements.
      await sql.unsafe(readFileSync(file, 'utf8'))
      console.log(`applied ${file.slice(root.length + 1)}`)
    }
  } finally {
    await sql.close()
  }
}

/** Forwards 127.0.0.1:<port> to the service, one upstream connection per client connection. */
export function forwardLoopback(port, host, targetPort = 5432) {
  const server = createServer((client) => {
    const upstream = createConnection({ host, port: targetPort })
    client.pipe(upstream).pipe(client)
    const close = () => {
      client.destroy()
      upstream.destroy()
    }
    client.on('error', close)
    upstream.on('error', close)
    client.on('close', close)
    upstream.on('close', close)
  })
  return new Promise((resolveListening, rejectListening) => {
    server.once('error', rejectListening)
    server.listen(port, '127.0.0.1', () => resolveListening(server))
  })
}

const usage =
  'Usage: bun scripts/ci-postgres-service.mjs wait <url> | init <admin-url> | forward <loopback-port> <service-host> [service-port]'

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'wait' && args[0]) {
    await waitForPostgres(args[0])
  } else if (command === 'init' && args[0]) {
    await waitForPostgres(args[0])
    await applyInitFiles(args[0])
  } else if (command === 'forward' && args[0] && args[1]) {
    await forwardLoopback(Number(args[0]), args[1], Number(args[2] ?? 5432))
    console.log(`forwarding 127.0.0.1:${args[0]} to ${args[1]}:${args[2] ?? 5432}`)
  } else {
    throw new Error(usage)
  }
}
