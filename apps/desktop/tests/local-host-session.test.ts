import { describe, expect, test } from 'bun:test'

import {
  LOCAL_HOST_ENVELOPE_TIMEOUT_MS,
  LOCAL_HOST_KEYRING_TIMEOUT_MS,
  openLocalHostSession,
} from '../shell/src/local-agent/host-session'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 5))
const pairing: PiDevicePairing = {
  runtimeNodeId: 'node-1',
  runtimeNodeRefId: NODE_REF,
  assertionIssuer: `https://runtime-nodes.adea.invalid/${NODE_REF}`,
  keyId: '33333333-3333-4333-8333-333333333333',
  controlPlaneWorkspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
  relay: {
    principalId: 'user:user-1',
    primaryDeviceId: NODE_REF,
    primarySigningPublicKey: identity.signingPublicKey,
  },
}
const target = { hostOrigin: 'http://127.0.0.1:3210', pairing, identity }

describe('local host session on loopback', () => {
  test('handing the host its keyring is bounded in time', async () => {
    const seen: RequestInit[] = []
    const fetchImpl = (async (_url: URL, init: RequestInit) => {
      seen.push(init)
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    await openLocalHostSession(target, { fetchImpl })
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(LOCAL_HOST_KEYRING_TIMEOUT_MS).toBe(5_000)
    expect(LOCAL_HOST_ENVELOPE_TIMEOUT_MS).toBe(10_000)
  })

  test('a host that accepts the connection but never answers is reported down', async () => {
    const original = AbortSignal.timeout
    AbortSignal.timeout = () => original.call(AbortSignal, 5)
    try {
      const fetchImpl = ((_url: URL, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        )) as unknown as typeof fetch
      await expect(openLocalHostSession(target, { fetchImpl })).rejects.toThrow('LOCAL_HOST_DOWN')
    } finally {
      AbortSignal.timeout = original
    }
  })
})
