import { expect, test } from 'bun:test'
import {
  readBoundedJsonBody,
  readRuntimeNodePullInput,
} from '../src/server/runtime-node-delivery-input'

const body = {
  version: 1,
  keyId: '12345678-1234-4234-8234-123456789014',
  nonce: '12345678-1234-4234-8234-123456789015',
  issuedAt: '2026-10-07T19:30:00.000Z',
  signature: Buffer.alloc(64).toString('base64url'),
}
const request = (value: string, headers = {}) =>
  new Request('https://adea.invalid', { method: 'POST', body: value, headers })
test('node pull reads only a bounded exact signed body', async () => {
  expect(await readRuntimeNodePullInput(request(JSON.stringify(body)))).toEqual(body)
  expect(
    await readRuntimeNodePullInput(request(JSON.stringify({ ...body, prompt: 'SECRET' })))
  ).toBeNull()
  expect(
    await readRuntimeNodePullInput(request(' '.repeat(1025), { 'content-length': '1' }))
  ).toBeNull()
  expect(await readRuntimeNodePullInput(request('{'))).toBeNull()
  expect(await readRuntimeNodePullInput(request('{}', { 'content-length': '1025' }))).toBeNull()
})

test('a disconnected node cannot leave an unfinished pull body read pending', async () => {
  const abort = new AbortController()
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
    },
  })
  const input = new Request('https://adea.invalid', {
    method: 'POST',
    body: stream,
    signal: abort.signal,
    duplex: 'half',
  } as RequestInit)
  const pending = readRuntimeNodePullInput(input)
  abort.abort()
  const result = await Promise.race([
    pending,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
  ])
  expect(result).toBeNull()
  expect(cancelled).toBe(true)
})

for (const limit of [1024, 4096]) {
  test(`overflow at ${limit} bytes refuses without waiting for cancellation`, async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(limit + 1))
        },
        cancel() {
          cancelled = true
          return new Promise<void>(() => {})
        },
      },
      { highWaterMark: 0 }
    )
    const input = new Request('http://localhost', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    const result = await Promise.race([
      readBoundedJsonBody(input, limit),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
    ])
    expect(result).toBeNull()
    expect(cancelled).toBe(true)
  })
}

test('refuses already-aborted and abort-at-read-resolution bodies', async () => {
  const early = new AbortController()
  early.abort()
  expect(
    await readBoundedJsonBody(
      new Request('http://localhost', { method: 'POST', body: '{}', signal: early.signal }),
      1024
    )
  ).toBeNull()
  const abort = new AbortController()
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{}'))
        abort.abort()
      },
    },
    { highWaterMark: 0 }
  )
  const input = new Request('http://localhost', {
    method: 'POST',
    body: stream,
    signal: abort.signal,
    duplex: 'half',
  } as RequestInit)
  expect(await readBoundedJsonBody(input, 1024)).toBeNull()
})

test('a rejected overflow cancellation cannot prevent refusal', async () => {
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(1025))
      },
      cancel() {
        return Promise.reject(new Error('cancel failed'))
      },
    },
    { highWaterMark: 0 }
  )
  const input = new Request('http://localhost', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit)
  expect(await readBoundedJsonBody(input, 1024)).toBeNull()
})

test('an interrupted HTTP node upload settles without parsing or storage', async () => {
  const { createConnection } = await import('node:net')
  let finish!: (value: unknown) => void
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
        finish(await readRuntimeNodePullInput(input))
      } catch (error) {
        finish(error)
      }
      return new Response(null, { status: 400 })
    },
  })
  const socket = createConnection({ host: '127.0.0.1', port: server.port! })
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write('POST /pull HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{')
    await reading
    socket.destroy()
    const result = await Promise.race([
      settled,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ])
    expect(result).toBeNull()
  } finally {
    socket.destroy()
    server.stop(true)
  }
})
