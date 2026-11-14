import { describe, expect, test } from 'bun:test'

import {
  CLOUD_FETCH_TIMEOUT_MS,
  CLOUD_TRANSFER_TIMEOUT_MS,
  cloudFetch,
} from '../shell/src/cloud-fetch'

function recorder(answer: (init: RequestInit) => Promise<Response>) {
  const seen: RequestInit[] = []
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    seen.push(init)
    return answer(init)
  }) as unknown as typeof fetch
  return { seen, fetchImpl }
}

const hang = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) =>
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  )

describe('cloud requests', () => {
  test('a credentialed request has the API deadline and never follows a redirect', async () => {
    const target = recorder(async () => new Response(null, { status: 204 }))
    await cloudFetch(target.fetchImpl)('https://octy.ink/api', {
      headers: { authorization: 'Desktop secret' },
    })
    expect(target.seen[0]!.redirect).toBe('error')
    expect(target.seen[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(CLOUD_FETCH_TIMEOUT_MS).toBe(15_000)
  })

  test('a Request that carries the credential itself is treated the same way', async () => {
    const target = recorder(async () => new Response(null, { status: 204 }))
    await cloudFetch(target.fetchImpl)(
      new Request('https://octy.ink/api', { headers: { authorization: 'Desktop secret' } })
    )
    expect(target.seen[0]!.redirect).toBe('error')
  })

  test('a presigned transfer keeps its redirects and gets the longer transfer deadline', async () => {
    const target = recorder(async () => new Response(null, { status: 200 }))
    await cloudFetch(target.fetchImpl)('https://objects.example/put', { method: 'PUT' })
    expect(target.seen[0]!.redirect).toBeUndefined()
    expect(target.seen[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(CLOUD_TRANSFER_TIMEOUT_MS).toBeGreaterThan(CLOUD_FETCH_TIMEOUT_MS)
  })

  test('a request that runs out of time fails as unreachable (TypeError)', async () => {
    const original = AbortSignal.timeout
    AbortSignal.timeout = () => original.call(AbortSignal, 5)
    try {
      const target = recorder(hang)
      const failure = await cloudFetch(target.fetchImpl)('https://octy.ink/api', {
        headers: { authorization: 'Desktop secret' },
      }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(TypeError)
      expect(String((failure as Error).message)).toContain('timed out')
    } finally {
      AbortSignal.timeout = original
    }
  })

  test("a caller's own abort is passed through unchanged", async () => {
    const controller = new AbortController()
    const target = recorder(hang)
    const pending = cloudFetch(target.fetchImpl)('https://octy.ink/api', {
      signal: controller.signal,
    }).catch((error: unknown) => error)
    controller.abort(new Error('stopped'))
    const failure = await pending
    expect(failure).not.toBeInstanceOf(TypeError)
    expect((failure as Error).message).toBe('stopped')
  })
})
