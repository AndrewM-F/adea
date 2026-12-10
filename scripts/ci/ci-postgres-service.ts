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
// only on loopback (scripts/database/database-config.ts, packages/db/src/config.ts, the test-target guard).
// So the job also forwards a loopback port to the service and hands the lanes the usual loopback
// URLs: nothing in the lanes learns about the service host.
//
//   bun scripts/ci/ci-postgres-service.ts wait <url>
//   bun scripts/ci/ci-postgres-service.ts init <admin-url>
//   bun scripts/ci/ci-postgres-service.ts forward <loopback-port> <service-host> [service-port]
//   bun scripts/ci/ci-postgres-service.ts certificate <loopback-port> <output.pem>
import { SQL } from 'bun'
import { writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const initDirectory = join(root, 'infra/postgres/init')

/** How long `waitForPostgres` keeps trying, and how long it waits between attempts. */
export interface WaitOptions {
  attempts?: number
  delayMs?: number
}

/** The init scripts the image's entrypoint would run, in filename order. */
export function initFiles(directory: string = initDirectory): string[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .toSorted()
    .map((name) => join(directory, name))
}

/** The `message` an error carries, when it carries one. */
function errorMessage(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
    ? error.message
    : undefined
}

export async function waitForPostgres(
  url: string,
  { attempts = 60, delayMs = 1000 }: WaitOptions = {}
): Promise<void> {
  let lastError: unknown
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
  throw new Error(`PostgreSQL did not accept connections: ${errorMessage(lastError) ?? 'unknown'}`)
}

export async function applyInitFiles(
  url: string,
  files: readonly string[] = initFiles()
): Promise<void> {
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
export function forwardLoopback(
  port: number,
  host: string,
  targetPort: number = 5432
): Promise<Server> {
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

/**
 * Reads the certificate a PostgreSQL server presents: the protocol's SSLRequest, then a TLS
 * handshake that records the peer certificate without trusting it. A Database Proof job pins what
 * its own service presents, the way the local lanes pin the certificate they minted.
 */
export function serverCertificate(port: number, host: string = '127.0.0.1'): Promise<string> {
  return new Promise((resolveCertificate, rejectCertificate) => {
    const socket = createConnection({ host, port }, () => {
      const request = Buffer.alloc(8)
      request.writeInt32BE(8, 0)
      request.writeInt32BE(80877103, 4)
      socket.write(request)
    })
    socket.once('error', rejectCertificate)
    socket.once('data', (answer) => {
      if (answer.toString('latin1', 0, 1) !== 'S') {
        socket.destroy()
        rejectCertificate(new Error('the PostgreSQL server refused TLS'))
        return
      }
      const secure = connectTls({ socket, rejectUnauthorized: false }, () => {
        const raw = secure.getPeerCertificate().raw
        secure.destroy()
        if (!raw) {
          rejectCertificate(new Error('the PostgreSQL server presented no certificate'))
          return
        }
        const body = (raw.toString('base64').match(/.{1,64}/g) ?? []).join('\n')
        resolveCertificate(`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`)
      })
      secure.once('error', rejectCertificate)
    })
  })
}

const usage =
  'Usage: bun scripts/ci/ci-postgres-service.ts wait <url> | init <admin-url> | forward <loopback-port> <service-host> [service-port] | certificate <loopback-port> <output.pem>'

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'wait' && args[0]) {
    await waitForPostgres(args[0])
  } else if (command === 'init' && args[0]) {
    await waitForPostgres(args[0])
    await applyInitFiles(args[0])
  } else if (command === 'certificate' && args[0] && args[1]) {
    writeFileSync(args[1], await serverCertificate(Number(args[0])))
    console.log(`wrote the certificate 127.0.0.1:${args[0]} presents to ${args[1]}`)
  } else if (command === 'forward' && args[0] && args[1]) {
    await forwardLoopback(Number(args[0]), args[1], Number(args[2] ?? 5432))
    console.log(`forwarding 127.0.0.1:${args[0]} to ${args[1]}:${args[2] ?? 5432}`)
  } else {
    throw new Error(usage)
  }
}
