import { describe, expect, test } from 'bun:test'
import type { RuntimeNodeView } from '@adea-ai/db'

import { relayPrimaryDevice } from '../src/server/pi-device-relay-primary'

function node(overrides: Partial<RuntimeNodeView> & { signing?: string | null }): RuntimeNodeView {
  const { signing = 'S'.repeat(43), ...rest } = overrides
  return {
    controlPlaneRuntimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFH',
    displayName: 'Mac',
    health: 'healthy',
    id: 'node',
    keys:
      signing === null
        ? []
        : [
            {
              algorithm: 'ed25519',
              fingerprint: 'f',
              keyId: 'k',
              keyVersion: 1,
              publicKey: signing,
              retiredAt: null,
              role: 'signing',
              verifiedAt: null,
            },
          ],
    kind: 'local_device',
    lastProofAt: null,
    lastSeenAt: null,
    pairedAt: '2026-10-30T10:00:00.000Z',
    pairingState: 'paired',
    platform: 'darwin-arm64',
    revocationReason: null,
    revokedAt: null,
    softwareVersion: '0.112.0',
    trustMetadata: {},
    ...rest,
  } as RuntimeNodeView
}

describe('relay primary device', () => {
  test('is the first paired machine that is still paired and holds a current signing key', () => {
    expect(relayPrimaryDevice([])).toBeNull()
    const nodes = [
      node({
        id: 'later',
        controlPlaneRuntimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFK',
        pairedAt: '2026-10-30T12:00:00.000Z',
        signing: 'L'.repeat(43),
      }),
      node({ id: 'host', kind: 'remote_host', pairedAt: '2026-10-29T00:00:00.000Z' }),
      node({ id: 'revoked', pairingState: 'revoked', pairedAt: '2026-10-29T01:00:00.000Z' }),
      node({ id: 'keyless', signing: null, pairedAt: '2026-10-29T02:00:00.000Z' }),
      node({ id: 'first', pairedAt: '2026-10-29T03:00:00.000Z', signing: 'F'.repeat(43) }),
    ]
    expect(relayPrimaryDevice(nodes)).toEqual({
      primaryDeviceId: 'rnr_01JABCDEF0123456789ABCDEFH',
      primarySigningPublicKey: 'F'.repeat(43),
    })
  })
})
