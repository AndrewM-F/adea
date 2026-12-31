import { expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))
const { externalAgentSharedFileDownloadResponse, externalAgentSharedFileUploadResponse } =
  await import('../src/server/external-agent-files')

test('a malformed download token is refused before any lookup', async () => {
  const response = await externalAgentSharedFileDownloadResponse(
    new Request('https://octy.ink/api/external-agent-files/nope'),
    null as never,
    'nope'
  )
  expect(response.status).toBe(404)
})

test('an upload for a malformed connection is refused', async () => {
  const response = await externalAgentSharedFileUploadResponse(
    new Request('https://octy.ink/api/v1/account/external-agents/bad/files', {
      method: 'POST',
      body: JSON.stringify({ name: 'a.txt', contentBase64: 'YQ==' }),
    }),
    null as never,
    { userId: 'user' } as never,
    'bad'
  )
  expect(response.status).toBe(404)
})

test('an upload without a signed-in person is refused', async () => {
  const response = await externalAgentSharedFileUploadResponse(
    new Request('https://octy.ink/api/v1/account/external-agents/bad/files', { method: 'POST' }),
    null as never,
    undefined,
    '00000000-0000-4000-8000-000000000000'
  )
  expect(response.status).toBe(401)
})

const CONNECTION = '00000000-0000-4000-8000-000000000000'
const FILE_LIMIT = 25 * 1024 * 1024
const BODY_LIMIT = Math.ceil((FILE_LIMIT * 4) / 3) + 4096
const upload = (stream: ReadableStream<Uint8Array>, headers?: HeadersInit) =>
  externalAgentSharedFileUploadResponse(
    new Request('https://octy.ink/api/v1/account/external-agents/' + CONNECTION + '/files', {
      method: 'POST',
      body: stream,
      headers,
      duplex: 'half',
    } as RequestInit),
    null as never,
    { userId: 'synthetic-user' } as never,
    CONNECTION
  )

test('rejects an oversized declared upload without consuming its body', async () => {
  let reads = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1
        controller.enqueue(new Uint8Array(1))
        controller.close()
      },
    },
    { highWaterMark: 0 }
  )
  const response = await upload(stream, { 'content-length': String(BODY_LIMIT + 1) })
  expect(response.status).toBe(413)
  expect(await response.json()).toEqual({ code: 'file_too_large' })
  expect(reads).toBe(0)
})

test('rejects a lying oversized stream at its first excessive chunk, before cancellation acknowledges', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  let reads = 0
  let cancels = 0
  let end!: ReadableStreamDefaultController<Uint8Array>
  const { promise, resolve } = Promise.withResolvers<void>()
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        end = controller
      },
      pull(controller) {
        reads += 1
        if (reads <= Math.floor(BODY_LIMIT / chunk.length) + 1) controller.enqueue(chunk)
      },
      cancel() {
        cancels += 1
        return promise
      },
    },
    { highWaterMark: 0 }
  )
  const response = upload(stream, { 'content-length': '1' })
  try {
    const refused = await Promise.race([response, Bun.sleep(1000).then(() => null)])
    expect(refused?.status).toBe(413)
    expect(await refused?.json()).toEqual({ code: 'file_too_large' })
    expect(reads).toBe(Math.floor(BODY_LIMIT / chunk.length) + 1)
    expect(cancels).toBe(1)
    expect(stream.locked).toBe(false)
  } finally {
    resolve()
    if (!cancels) end.close()
    await response.catch(() => undefined)
  }
})

test('accepts the exact maximum file and bounded JSON envelope through the real upload response', async () => {
  let inserted: Record<string, unknown> | undefined
  const database = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ state: 'ready' }] }) }),
    }),
    $count: async () => 0,
    insert: () => ({
      values: async (value: Record<string, unknown>) => {
        inserted = value
      },
    }),
  }
  const content = Buffer.alloc(FILE_LIMIT, 0x61).toString('base64')
  const json = JSON.stringify({ name: 'max.txt', contentBase64: content })
  const body = json.padEnd(BODY_LIMIT, ' ')
  const response = await externalAgentSharedFileUploadResponse(
    new Request('https://octy.ink/api/v1/account/external-agents/' + CONNECTION + '/files', {
      method: 'POST',
      body,
      headers: { 'content-length': String(BODY_LIMIT) },
    }),
    database as never,
    { userId: 'synthetic-user' } as never,
    CONNECTION
  )
  expect(response.status).toBe(201)
  expect(((await response.json()) as { sizeBytes: number }).sizeBytes).toBe(FILE_LIMIT)
  expect(inserted?.sizeBytes).toBe(FILE_LIMIT)
  expect(inserted?.content).toBe(content)
})
