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
import { Effect } from 'effect'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { connect as connectTls } from 'node:tls'
import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

const root = resolve(import.meta.dirname, '../..')
const initDirectory = join(root, 'infra/postgres/init')

/** How long `waitForPostgres` keeps trying, and how long it waits between attempts. */
export interface WaitOptions {
  attempts?: number
  delayMs?: number
}

/** The init scripts the image's entrypoint would run, in filename order. */
export function initFiles(directory: string = initDirectory): string[] {
  const names = readdirSync(directory).filter((name: string) => name.endsWith('.sql'))
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; `names` is a fresh copy
  return names.sort().map((name) => join(directory, name))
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

/** A one-connection client, closed however the work that uses it ends. */
const sqlClient = (url: string, options: { max: number; connectionTimeout?: number }) =>
  Effect.acquireRelease(
    Effect.sync(() => new SQL(url, options)),
    (sql) => Effect.promise(() => sql.close().catch(() => undefined))
  )

/** One connection attempt: `undefined` once the server answers, the failure otherwise. */
const probe = (url: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* sqlClient(url, { max: 1, connectionTimeout: 5 })
      yield* hostNative(() => sql`select 1`)
    })
  ).pipe(
    Effect.as(undefined as unknown),
    Effect.catch((failure) => Effect.succeed<unknown>(failure.original ?? failure))
  )

export const waitForPostgresEffect = (
  url: string,
  { attempts = 60, delayMs = 1000 }: WaitOptions = {}
) =>
  Effect.gen(function* () {
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const failure = yield* probe(url)
      if (failure === undefined) return
      lastError = failure
      yield* Effect.sleep(delayMs)
    }
    return yield* Effect.fail(
      new Error(`PostgreSQL did not accept connections: ${errorMessage(lastError) ?? 'unknown'}`)
    )
  })

export function waitForPostgres(url: string, options?: WaitOptions): Promise<void> {
  return runHostEffect(waitForPostgresEffect(url, options))
}

export const applyInitFilesEffect = (url: string, files: readonly string[] = initFiles()) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* sqlClient(url, { max: 1 })
      for (const file of files) {
        const text = yield* hostSync(() => readFileSync(file, 'utf8'))
        // Without parameters this is a simple query, so a file may hold several statements.
        yield* hostNative(() => sql.unsafe(text))
        console.log(`applied ${file.slice(root.length + 1)}`)
      }
    })
  )

export function applyInitFiles(url: string, files?: readonly string[]): Promise<void> {
  return runHostEffect(applyInitFilesEffect(url, files))
}

/** The sockets each forwarder has open, so closing it can end them rather than wait on them. */
const openSockets = new WeakMap<Server, Set<Socket>>()

function listen(port: number, host: string, targetPort: number): Promise<Server> {
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const upstream = createConnection({ host, port: targetPort })
    sockets.add(client).add(upstream)
    client.pipe(upstream).pipe(client)
    const close = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', close)
    upstream.on('error', close)
    client.on('close', close)
    upstream.on('close', close)
  })
  openSockets.set(server, sockets)
  return new Promise((resolveListening, rejectListening) => {
    server.once('error', rejectListening)
    server.listen(port, '127.0.0.1', () => resolveListening(server))
  })
}

/**
 * Forwards 127.0.0.1:<port> to the service, one upstream connection per client connection, for
 * as long as the surrounding scope lasts.
 */
export const forwardLoopbackEffect = (port: number, host: string, targetPort: number = 5432) =>
  Effect.acquireRelease(
    hostNative(() => listen(port, host, targetPort)),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void))
        for (const socket of openSockets.get(server) ?? []) socket.destroy()
      })
  )

/** Forwards 127.0.0.1:<port> to the service; the caller owns the returned server. */
export function forwardLoopback(
  port: number,
  host: string,
  targetPort: number = 5432
): Promise<Server> {
  return listen(port, host, targetPort)
}

function presentedCertificate(port: number, host: string): Promise<string> {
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

/**
 * Reads the certificate a PostgreSQL server presents: the protocol's SSLRequest, then a TLS
 * handshake that records the peer certificate without trusting it. A Database Proof job pins what
 * its own service presents, the way the local lanes pin the certificate they minted.
 */
export const serverCertificateEffect = (port: number, host: string = '127.0.0.1') =>
  hostNative(() => presentedCertificate(port, host))

export function serverCertificate(port: number, host: string = '127.0.0.1'): Promise<string> {
  return runHostEffect(serverCertificateEffect(port, host))
}

const usage =
  'Usage: bun scripts/ci/ci-postgres-service.ts wait <url> | init <admin-url> | forward <loopback-port> <service-host> [service-port] | certificate <loopback-port> <output.pem>'

/** The command line. `forward` keeps the forwarder open until the job ends the process. */
export const mainEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const [command, ...args] = argv
    if (command === 'wait' && args[0]) {
      yield* waitForPostgresEffect(args[0])
    } else if (command === 'init' && args[0]) {
      yield* waitForPostgresEffect(args[0])
      yield* applyInitFilesEffect(args[0])
    } else if (command === 'certificate' && args[0] && args[1]) {
      const certificate = yield* serverCertificateEffect(Number(args[0]))
      const output = args[1]
      yield* hostSync(() => writeFileSync(output, certificate))
      console.log(`wrote the certificate 127.0.0.1:${args[0]} presents to ${args[1]}`)
    } else if (command === 'forward' && args[0] && args[1]) {
      const [port, host, target] = [Number(args[0]), args[1], Number(args[2] ?? 5432)]
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* forwardLoopbackEffect(port, host, target)
          console.log(`forwarding 127.0.0.1:${port} to ${host}:${target}`)
          yield* Effect.never
        })
      )
    } else {
      return yield* Effect.fail(new Error(usage))
    }
  })

if (import.meta.main) await runHostMain(mainEffect(process.argv.slice(2)))
