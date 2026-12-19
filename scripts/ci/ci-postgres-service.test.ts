import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyInitFiles,
  forwardLoopback,
  forwardLoopbackEffect,
  initFiles,
  mainEffect,
  serverCertificate,
  waitForPostgres,
} from './ci-postgres-service.ts'

test('the job-local forwarder closes its listener when the owning scope ends', async () => {
  const listener = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* forwardLoopbackEffect(0, '127.0.0.1')
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
        expect(address.address).toBe('127.0.0.1')
        return { server, port: address.port }
      })
    )
  )
  expect(listener.server.listening).toBe(false)
  await expect(
    new Promise<void>((resolve, reject) => {
      const client = createConnection({ host: '127.0.0.1', port: listener.port }, () => {
        client.destroy()
        resolve()
      })
      client.once('error', reject)
    })
  ).rejects.toMatchObject({ code: 'ECONNREFUSED' })
})

test('the service CLI rejects a command with missing required arguments', async () => {
  await expect(Effect.runPromise(mainEffect(['certificate', '5432']))).rejects.toThrow('Usage:')
})

async function openLoopback(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
  return address.port
}

async function stopServer(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
}

test('selects only sorted SQL input files and refuses unreadable input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'adea-ci-postgres-'))
  try {
    await Promise.all(
      ['20-grants.sql', '10-roles.sql', 'README'].map((name) =>
        writeFile(join(directory, name), '')
      )
    )
    expect(initFiles(directory)).toEqual([
      join(directory, '10-roles.sql'),
      join(directory, '20-grants.sql'),
    ])
    await expect(
      applyInitFiles('postgres://fixture@127.0.0.1:1/fixture', [join(directory, 'missing.sql')])
    ).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('relays bytes in both directions and closes an active connection with the scope', async () => {
  const upstream = createServer((socket) => socket.on('data', (bytes) => socket.write(bytes)))
  const upstreamPort = await openLoopback(upstream)
  let client: ReturnType<typeof createConnection> | undefined
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* forwardLoopbackEffect(0, '127.0.0.1', upstreamPort)
          const address = service.address()
          if (!address || typeof address === 'string')
            throw new Error('Expected a loopback listener')
          const socket = createConnection({ host: '127.0.0.1', port: address.port })
          client = socket
          const reply = yield* Effect.promise(async () => {
            await once(socket, 'connect')
            socket.write('postgres-fixture')
            const [data] = await once(socket, 'data')
            return String(data)
          })
          expect(reply).toBe('postgres-fixture')
        })
      )
    )
    if (!client) throw new Error('Expected a connected client')
    if (!client.closed) await once(client, 'close')
    expect(client.destroyed).toBe(true)
  } finally {
    client?.destroy()
    await stopServer(upstream)
  }
})

test('returns a separately owned loopback listener and rejects an occupied port', async () => {
  const upstream = createServer()
  const port = await openLoopback(upstream)
  try {
    await expect(forwardLoopback(port, '127.0.0.1', port)).rejects.toMatchObject({
      code: 'EADDRINUSE',
    })
    await expect(
      Effect.runPromise(mainEffect(['forward', String(port), '127.0.0.1', String(port)]))
    ).rejects.toMatchObject({ original: { code: 'EADDRINUSE' } })
    const owned = await forwardLoopback(0, '127.0.0.1', port)
    try {
      expect(owned.address()).toMatchObject({ address: '127.0.0.1' })
    } finally {
      await stopServer(owned)
    }
  } finally {
    await stopServer(upstream)
  }
})

test('fails closed when PostgreSQL refuses TLS and never writes a certificate', async () => {
  const upstream = createServer((socket) => socket.once('data', () => socket.end('N')))
  const port = await openLoopback(upstream)
  const directory = await mkdtemp(join(tmpdir(), 'adea-ci-postgres-'))
  try {
    await expect(serverCertificate(port)).rejects.toThrow('the PostgreSQL server refused TLS')
    const output = join(directory, 'certificate.pem')
    await expect(
      Effect.runPromise(mainEffect(['certificate', String(port), output]))
    ).rejects.toMatchObject({
      original: { message: 'the PostgreSQL server refused TLS' },
    })
    expect(await Bun.file(output).exists()).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await stopServer(upstream)
  }
})

test('a bounded readiness probe reports a refused connection', async () => {
  const listener = createServer()
  const port = await openLoopback(listener)
  await stopServer(listener)
  await expect(
    waitForPostgres(`postgres://fixture@127.0.0.1:${port}/fixture`, { attempts: 1, delayMs: 1 })
  ).rejects.toThrow(/PostgreSQL did not accept connections: (?!unknown).+/)
})
