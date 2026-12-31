import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'

import { proxyCloudRequest } from '../shell/src/cloud-proxy'

const SHELL = 'http://127.0.0.1:4789'
const CLOUD = 'https://cloud.example'
const CHUNK = 64 * 1024
const INLINE_REDIRECT_BODY = 160 * 1024
const SPOOLED_REDIRECT_BODY = 2 * 1024 * 1024 + CHUNK
const LARGE_BODY = 32 * 1024 * 1024

type StreamingRequestInit = RequestInit & { duplex?: 'half' }

function chunkByte(index: number): number {
  return (index * 37 + 11) & 0xff
}

function patternedStream(totalBytes: number, onPull?: () => void): ReadableStream<Uint8Array> {
  let offset = 0
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= totalBytes) {
        controller.close()
        return
      }
      const size = Math.min(CHUNK, totalBytes - offset)
      const chunk = new Uint8Array(size)
      chunk.fill(chunkByte(index))
      offset += size
      index += 1
      onPull?.()
      controller.enqueue(chunk)
    },
  })
}

function patternedHash(totalBytes: number): string {
  const hash = createHash('sha256')
  let offset = 0
  let index = 0
  while (offset < totalBytes) {
    const size = Math.min(CHUNK, totalBytes - offset)
    hash.update(new Uint8Array(size).fill(chunkByte(index)))
    offset += size
    index += 1
  }
  return hash.digest('hex')
}

async function readAndHash(body: ReadableStream<Uint8Array>) {
  const hash = createHash('sha256')
  let total = 0
  let chunks = 0
  const reader = body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    chunks += 1
    hash.update(value)
  }
  return { total, chunks, hash: hash.digest('hex') }
}

function postRequest(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  headers: Record<string, string> = {}
): Request {
  return new Request(`${SHELL}/api/upload?workspaceId=w1`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      authorization: 'Desktop secret',
      'content-type': 'application/octet-stream',
      ...headers,
    },
    body,
    signal,
    duplex: 'half',
  } as StreamingRequestInit)
}

describe('cloud proxy streaming', () => {
  test('streams a request body with a half-duplex contract instead of buffering it first', async () => {
    const original = globalThis.fetch
    const ac = new AbortController()
    const bodySize = CHUNK * 4
    const expectedHash = patternedHash(bodySize)
    let pulls = 0
    let calls = 0
    let seenInit: RequestInit | undefined
    let seenHeaders: Headers | undefined
    try {
      globalThis.fetch = (async (_url: string, init: RequestInit) => {
        calls += 1
        seenInit = init
        seenHeaders = new Headers(init.headers)
        expect(init.method).toBe('POST')
        expect(init.redirect).toBe('manual')
        expect(init.body).toBeInstanceOf(ReadableStream)
        expect((init as StreamingRequestInit).duplex).toBe('half')
        // The body is only pulled once the upstream fetch consumes its stream.
        expect(pulls).toBe(0)
        const result = await readAndHash(init.body as ReadableStream<Uint8Array>)
        expect(result).toEqual({ total: bodySize, chunks: 4, hash: expectedHash })
        return Response.json({ ok: true }, { status: 201, headers: { 'x-upstream': 'streamed' } })
      }) as typeof fetch
      const response = await proxyCloudRequest(
        postRequest(
          patternedStream(bodySize, () => (pulls += 1)),
          ac.signal,
          {
            'x-adea-client': 'desktop',
            cookie: 'ambient=1',
            referer: `${SHELL}/workspace`,
          }
        ),
        CLOUD,
        SHELL
      )
      expect(calls).toBe(1)
      expect(response.status).toBe(201)
      expect(response.headers.get('x-upstream')).toBe('streamed')
      expect(await response.json()).toEqual({ ok: true })
      expect(pulls).toBe(4)
      expect(seenInit?.body).toBeInstanceOf(ReadableStream)
      expect(seenHeaders?.get('authorization')).toBe('Desktop secret')
      expect(seenHeaders?.get('x-adea-client')).toBe('desktop')
      expect(seenHeaders?.get('origin')).toBe(SHELL)
      expect(seenHeaders?.has('cookie')).toBe(false)
      expect(seenHeaders?.has('referer')).toBe(false)
      expect(seenHeaders?.has('host')).toBe(false)
      expect(seenHeaders?.has('content-length')).toBe(false)
      expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })

  test('a small body of known length goes to the cloud with its length', async () => {
    const seen: { length: string | null; chunked: string | null; text: string }[] = []
    const cloud = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        seen.push({
          length: request.headers.get('content-length'),
          chunked: request.headers.get('transfer-encoding'),
          text: await request.text(),
        })
        return new URL(request.url).pathname === '/api/moved'
          ? new Response(null, { status: 307, headers: { location: '/api/write' } })
          : Response.json({ ok: true })
      },
    })
    const shell = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => proxyCloudRequest(request, cloud.url.origin, SHELL),
    })
    try {
      const body = JSON.stringify({ text: 'hé' })
      const length = String(new TextEncoder().encode(body).byteLength)
      const send = (path: string, sent: BodyInit) =>
        fetch(new URL(path, shell.url), { method: 'POST', body: sent })
      expect((await send('/api/write', body)).status).toBe(200)
      expect(seen.splice(0)).toEqual([{ length, chunked: null, text: body }])
      expect((await send('/api/moved', body)).status).toBe(200)
      expect(seen.splice(0)).toEqual([
        { length, chunked: null, text: body },
        { length, chunked: null, text: body },
      ])
      // Past the limit it is not held in memory first.
      const large = 'x'.repeat(1024 * 1024 + 1)
      expect((await send('/api/write', large)).status).toBe(200)
      expect(seen).toEqual([{ length: null, chunked: 'chunked', text: large }])
    } finally {
      await shell.stop(true)
      await cloud.stop(true)
    }
  })

  for (const [label, bytes] of [
    ['an inline', INLINE_REDIRECT_BODY],
    ['a spooled', SPOOLED_REDIRECT_BODY],
  ] as const) {
    test(`replays ${label} body after a same-origin 307 redirect`, async () => {
      const original = globalThis.fetch
      const ac = new AbortController()
      const attempts: { url: string; method?: string; headers: Headers; duplex?: string }[] = []
      const expectedHash = patternedHash(bytes)
      let pulls = 0
      try {
        globalThis.fetch = (async (url: string, init: RequestInit) => {
          const attempt = attempts.length
          attempts.push({
            url,
            method: init.method,
            headers: new Headers(init.headers),
            duplex: (init as StreamingRequestInit).duplex,
          })
          expect(init.body).toBeInstanceOf(ReadableStream)
          if (attempt === 0) {
            // Answer before consuming the upload, then cancel the stream as fetch does when a
            // response arrives early. The proxy still has to capture the rest before replaying.
            const reader = (init.body as ReadableStream<Uint8Array>).getReader()
            expect((await reader.read()).done).toBe(false)
            await reader.cancel()
            return new Response(null, {
              status: 307,
              headers: { location: '/api/final?replayed=1' },
            })
          }
          const result = await readAndHash(init.body as ReadableStream<Uint8Array>)
          return Response.json(result, { status: 200 })
        }) as typeof fetch
        const response = await proxyCloudRequest(
          postRequest(
            patternedStream(bytes, () => (pulls += 1)),
            ac.signal
          ),
          CLOUD,
          SHELL
        )
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
          total: bytes,
          chunks: Math.ceil(bytes / CHUNK),
          hash: expectedHash,
        })
        expect(attempts).toHaveLength(2)
        expect(attempts[0]).toMatchObject({
          url: `${CLOUD}/api/upload?workspaceId=w1`,
          method: 'POST',
        })
        expect(attempts[1]).toMatchObject({
          url: `${CLOUD}/api/final?replayed=1`,
          method: 'POST',
          duplex: 'half',
        })
        for (const attempt of attempts) {
          expect(attempt.headers.get('content-type')).toBe('application/octet-stream')
          expect(attempt.headers.get('authorization')).toBe('Desktop secret')
          expect(attempt.headers.get('origin')).toBe(SHELL)
        }
        // Replay comes from the spool, never a second read of the client stream.
        expect(pulls).toBe(Math.ceil(bytes / CHUNK))
        expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
      } finally {
        globalThis.fetch = original
      }
    })
  }

  for (const outcome of ['success', 'failure'] as const) {
    test(`removes the abort listener and releases the body on ${outcome}`, async () => {
      const original = globalThis.fetch
      const ac = new AbortController()
      let sourceCanceled = false
      const source = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {})
        },
        cancel() {
          sourceCanceled = true
        },
      })
      try {
        globalThis.fetch = (async () => {
          if (outcome === 'failure') throw new Error('offline')
          return Response.json({ ok: true })
        }) as typeof fetch
        const response = await proxyCloudRequest(postRequest(source, ac.signal), CLOUD, SHELL)
        if (outcome === 'success') {
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ ok: true })
        } else {
          expect(response.status).toBe(502)
          expect(await response.json()).toEqual({
            code: 'cloud_unreachable',
            message: 'ADEA cloud is unreachable',
          })
        }
        expect(sourceCanceled).toBe(true)
        expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
      } finally {
        globalThis.fetch = original
      }
    })
  }

  test('does not contact upstream for a request that was already aborted', async () => {
    const original = globalThis.fetch
    const ac = new AbortController()
    let calls = 0
    let sourceCanceled = false
    const source = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {})
      },
      cancel() {
        sourceCanceled = true
      },
    })
    try {
      globalThis.fetch = (async () => {
        calls += 1
        return Response.json({ ok: true })
      }) as typeof fetch
      const request = postRequest(source, ac.signal)
      ac.abort(new Error('already gone'))
      const response = await proxyCloudRequest(request, CLOUD, SHELL)
      expect(response.status).toBe(502)
      expect(await response.json()).toEqual({
        code: 'cloud_unreachable',
        message: 'ADEA cloud is unreachable',
      })
      expect(calls).toBe(0)
      expect(sourceCanceled).toBe(true)
      expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })

  test('propagates an abort to the in-flight upstream fetch', async () => {
    const original = globalThis.fetch
    const ac = new AbortController()
    let upstreamSignal: AbortSignal | undefined
    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => (resolveStarted = resolve))
    try {
      globalThis.fetch = ((_url: string, init: RequestInit) => {
        upstreamSignal = init.signal ?? undefined
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            { once: true }
          )
          resolveStarted()
        })
      }) as typeof fetch
      const pending = proxyCloudRequest(postRequest(patternedStream(1024), ac.signal), CLOUD, SHELL)
      await started
      expect(upstreamSignal?.aborted).toBe(false)
      ac.abort(new Error('client gone'))
      const response = await pending
      expect(response.status).toBe(502)
      expect((await response.json()).code).toBe('cloud_unreachable')
      expect(upstreamSignal?.aborted).toBe(true)
      expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })

  test('propagates an abort after response headers return without keeping a listener attached', async () => {
    const original = globalThis.fetch
    const ac = new AbortController()
    let upstreamSignal: AbortSignal | undefined
    try {
      globalThis.fetch = (async (_url: string, init: RequestInit) => {
        upstreamSignal = init.signal ?? undefined
        const encoder = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('first'))
            init.signal?.addEventListener(
              'abort',
              () => controller.error(new Error('upstream aborted')),
              { once: true }
            )
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
      }) as typeof fetch
      const response = await proxyCloudRequest(
        new Request(`${SHELL}/api/events`, {
          headers: { accept: 'text/plain' },
          signal: ac.signal,
        }),
        CLOUD,
        SHELL
      )
      expect(response.status).toBe(200)
      expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
      ac.abort(new Error('client closed'))
      expect(upstreamSignal?.aborted).toBe(true)
      await expect(reader.read()).rejects.toThrow('upstream aborted')
      expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })

  test('keeps a 32 MiB streamed upload bounded in ArrayBuffer memory', async () => {
    const original = globalThis.fetch
    const ac = new AbortController()
    let valid = true
    let total = 0
    let chunks = 0
    try {
      globalThis.fetch = (async (_url: string, init: RequestInit) => {
        expect(init.body).toBeInstanceOf(ReadableStream)
        expect((init as StreamingRequestInit).duplex).toBe('half')
        const reader = (init.body as ReadableStream<Uint8Array>).getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const expected = chunkByte(chunks)
          if (
            value.byteLength !== CHUNK ||
            value[0] !== expected ||
            value[value.byteLength >> 1] !== expected ||
            value[value.byteLength - 1] !== expected
          ) {
            valid = false
          }
          chunks += 1
          total += value.byteLength
        }
        return Response.json({ total, chunks, valid })
      }) as typeof fetch
      Bun.gc(true)
      const before = process.memoryUsage().arrayBuffers
      let peak = before
      const sampler = setInterval(() => {
        const current = process.memoryUsage().arrayBuffers
        if (current > peak) peak = current
      }, 1)
      let response: Response
      try {
        response = await proxyCloudRequest(
          postRequest(patternedStream(LARGE_BODY), ac.signal),
          CLOUD,
          SHELL
        )
      } finally {
        clearInterval(sampler)
        Bun.gc(true)
      }
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        total: LARGE_BODY,
        chunks: LARGE_BODY / CHUNK,
        valid: true,
      })
      expect(valid).toBe(true)
      expect(peak - before).toBeLessThan(8 * 1024 * 1024)
      expect(getEventListeners(ac.signal, 'abort').length).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })
})
