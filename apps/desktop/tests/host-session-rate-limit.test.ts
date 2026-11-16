import { describe, expect, test } from 'bun:test'

import { openLocalHostSession } from '../shell/src/local-agent/host-session'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
const target = { hostOrigin: 'http://127.0.0.1:1', pairing, identity }

const rateLimited = (init: { retryAfter?: string; retryAfterSeconds?: number } = {}) =>
  Response.json(
    {
      error: {
        code: 'RATE_LIMITED',
        retryable: true,
        ...(init.retryAfterSeconds === undefined
          ? {}
          : { details: { retryAfterSeconds: init.retryAfterSeconds } }),
      },
    },
    {
      status: 429,
      ...(init.retryAfter === undefined ? {} : { headers: { 'retry-after': init.retryAfter } }),
    }
  )

function host(answers: Response[]) {
  const puts: string[] = []
  const waits: number[] = []
  return {
    puts,
    waits,
    sleep: async (ms: number) => {
      waits.push(ms)
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      puts.push(`${init?.method} ${new URL(String(input)).pathname}`)
      return answers.shift() ?? new Response(null, { status: 204 })
    }) as typeof fetch,
  }
}

describe('the local host keyring PUT under a rate limit', () => {
  test('waits the Retry-After the host names, then sends the keyring once more', async () => {
    const fake = host([rateLimited({ retryAfter: '2' }), new Response(null, { status: 204 })])
    const session = await openLocalHostSession(target, fake)
    expect(session.workspaceId).toBe(pairing.controlPlaneWorkspaceId)
    expect(fake.waits).toEqual([2_000])
    expect(fake.puts).toHaveLength(2)
  })
  test('reads the wait from the body when the header is missing', async () => {
    const fake = host([rateLimited({ retryAfterSeconds: 3 }), new Response(null, { status: 204 })])
    await openLocalHostSession(target, fake)
    expect(fake.waits).toEqual([3_000])
  })
  test('a second refusal, or a wait past the cap, is a refusal without a loop', async () => {
    const twice = host([rateLimited({ retryAfter: '1' }), rateLimited({ retryAfter: '1' })])
    await expect(openLocalHostSession(target, twice)).rejects.toMatchObject({
      code: 'LOCAL_HOST_KEYRING_REFUSED',
    })
    expect(twice.puts).toHaveLength(2)
    const long = host([rateLimited({ retryAfter: '3600' })])
    await expect(openLocalHostSession(target, long)).rejects.toMatchObject({
      code: 'LOCAL_HOST_KEYRING_REFUSED',
    })
    expect(long.waits).toEqual([])
    expect(long.puts).toHaveLength(1)
  })
})
