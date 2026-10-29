import { expect, test } from 'bun:test'
import type { AgentHqDatabase } from '@adea-ai/db'
import { createConnection } from 'node:net'
import {
  PORTABLE_API_MAX_BYTES,
  portableImportResponse,
} from '../../src/server/portable-workspace-request'
import type { WorkspacePrincipalResolution } from '../../src/server/workspace-principal'

const principal: WorkspacePrincipalResolution = {
  principal: { kind: 'user', userId: '11111111-1111-4111-8111-111111111111' },
  temporary: true,
  sessionRotated: false,
  clearTemporaryCredential: false,
}
const database = {} as AgentHqDatabase
const handle = (input: Request) =>
  portableImportResponse(input, database, principal, async () => true)

function request(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  return new Request('http://localhost/portable-imports', {
    method: 'POST',
    body,
    signal,
    duplex: 'half',
  } as RequestInit)
}

test('failed import body reads return a client refusal before storage', async () => {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error('connection reset'))
    },
  })
  expect((await handle(request(body))).status).toBe(400)
})

test('aborted stalled import reads are cancelled and refused', async () => {
  const abort = new AbortController()
  let cancelled = false
  let started!: () => void
  const reading = new Promise<void>((resolve) => {
    started = resolve
  })
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        started()
      },
      cancel() {
        cancelled = true
      },
    },
    { highWaterMark: 0 }
  )
  const pending = handle(request(body, abort.signal))
  await reading
  abort.abort()
  const result = await Promise.race([
    pending,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
  ])
  expect(result).not.toBe('timeout')
  if (result === 'timeout') return
  expect(result.status).toBe(400)
  expect(cancelled).toBe(true)
})

test('a disconnected partial HTTP import settles without accessing storage', async () => {
  let finish!: (result: Response | unknown) => void
  let started!: () => void
  const settled = new Promise<unknown>((resolve) => {
    finish = resolve
  })
  const reading = new Promise<void>((resolve) => {
    started = resolve
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(input) {
      started()
      try {
        const response = await handle(input)
        finish(response.status)
        return response
      } catch (error) {
        finish(error)
        return new Response(null, { status: 500 })
      }
    },
  })
  const socket = createConnection({ host: '127.0.0.1', port: server.port! })
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write(
      'POST /portable-imports HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{'
    )
    await reading
    socket.destroy()
    const result = await Promise.race([
      settled,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ])
    expect(result).toBe(400)
  } finally {
    socket.destroy()
    server.stop(true)
  }
})

test('oversized import refuses with 413 even when cancellation stalls', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(PORTABLE_API_MAX_BYTES + 1))
      },
      cancel() {
        cancelled = true
        return new Promise<void>(() => {})
      },
    },
    { highWaterMark: 0 }
  )
  const result = await Promise.race([
    handle(request(body)),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 250)),
  ])
  expect(result).not.toBe('timeout')
  if (result === 'timeout') return
  expect(result.status).toBe(413)
  expect(cancelled).toBe(true)
})
