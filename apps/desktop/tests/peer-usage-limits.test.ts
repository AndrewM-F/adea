// Usage limits across machines (adea#403): a paired machine answers `peer.usage.limits` with its
// latest rows, offered in `peer.hello` only where the host has them, refused for Octy, read at most
// once a minute however many machines ask, and limited to the fields the snapshot lists.
import { describe, expect, test } from 'bun:test'

import type { DevReply } from '../../../packages/types/src/dev-runtime'
import { parsePeerHello, peerDevTier } from '../../../packages/types/src/peer-dev'
import {
  PEER_USAGE_PROVIDERS,
  parsePeerUsageSnapshot,
  peerUsageSnapshot,
} from '../../../packages/types/src/peer-usage-limits'
import type { PeerDevCaller } from '../shell/src/pi-device/direct-dev'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'
import { createPeerUsageSnapshots, USAGE_LIMIT_PROVIDERS } from '../shell/src/usage-limits'

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const KEY = 'a'.repeat(32)
const viewer: PeerDevCaller = { peerId: 'key:a', peerLabel: 'Laptop', access: 'view' }
const octy: PeerDevCaller = { peerId: 'octy:workspace', peerLabel: 'Octy', access: 'full' }

const dispatch = async (): Promise<DevReply> => {
  throw new Error('usage limits never reach the Dev Runtime')
}

const row = {
  provider: 'claude',
  kind: 'subscription',
  family: 'anthropic',
  label: 'Claude',
  source: 'Claude Code sign-in (/Users/someone/.claude)',
  detected: true,
  connected: true,
  needsConsent: false,
  acceptsKey: false,
  hasKey: true,
  state: 'ok',
  plan: 'Max',
  message: 'provider said something',
  windows: [{ id: '5h', label: '5-hour', usedPercent: 40, resetsAt: '2026-12-18T15:00:00.000Z' }],
  fetchedAt: '2026-12-18T10:00:00.000Z',
  basis: 'provider',
  profileId: 'profile-1',
  profileLabel: 'Work',
  identity: 'verified',
  accountKey: KEY,
}

describe('peer.usage.limits (adea#403)', () => {
  test('is a read-tier peer operation, and the providers match the shell’s', () => {
    expect(peerDevTier('peer.usage.limits')).toBe('read')
    expect([...PEER_USAGE_PROVIDERS]).toEqual([...USAGE_LIMIT_PROVIDERS])
  })

  test('peer.hello offers usage limits only where the host has them, and never to Octy', async () => {
    const snapshot = peerUsageSnapshot([row], new Date('2026-12-18T10:01:00.000Z'))
    const host = createPeerDevRuntimeHost({
      scope: SCOPE,
      dispatch,
      label: () => 'Studio',
      usageLimits: async () => snapshot,
    })
    const hello = await host({ v: 1, operation: 'peer.hello', body: {} }, viewer)
    expect(parsePeerHello(hello.body)?.usageLimits).toBe(true)
    const toOcty = await host({ v: 1, operation: 'peer.hello', body: {} }, octy)
    expect(parsePeerHello(toOcty.body)?.usageLimits).toBeUndefined()

    const bare = createPeerDevRuntimeHost({ scope: SCOPE, dispatch, label: () => 'Studio' })
    const plain = await bare({ v: 1, operation: 'peer.hello', body: {} }, viewer)
    expect(parsePeerHello(plain.body)?.usageLimits).toBeUndefined()
    expect(await bare({ v: 1, operation: 'peer.usage.limits', body: {} }, viewer)).toMatchObject({
      status: 404,
      body: { code: 'usage_unavailable' },
    })
  })

  test('a view grant reads the snapshot; Octy, a body or a resource is refused', async () => {
    const snapshot = peerUsageSnapshot([row], new Date('2026-12-18T10:01:00.000Z'))
    const host = createPeerDevRuntimeHost({
      scope: SCOPE,
      dispatch,
      label: () => 'Studio',
      usageLimits: async () => snapshot,
    })
    const answer = await host({ v: 1, operation: 'peer.usage.limits', body: {} }, viewer)
    expect(answer.status).toBe(200)
    expect(parsePeerUsageSnapshot(answer.body)).toEqual(snapshot)
    expect((await host({ v: 1, operation: 'peer.usage.limits', body: {} }, octy)).status).toBe(403)
    expect(
      (await host({ v: 1, operation: 'peer.usage.limits', body: { refresh: true } }, viewer)).status
    ).toBe(400)
    expect(
      (
        await host(
          {
            v: 1,
            operation: 'peer.usage.limits',
            body: {},
            resource: { kind: 'project', id: 'p', generation: 1 },
          },
          viewer
        )
      ).status
    ).toBe(400)
    const failing = createPeerDevRuntimeHost({
      scope: SCOPE,
      dispatch,
      label: () => 'Studio',
      usageLimits: async () => {
        throw new Error('keychain locked')
      },
    })
    const refused = await failing({ v: 1, operation: 'peer.usage.limits', body: {} }, viewer)
    expect(refused.status).toBe(503)
    expect(JSON.stringify(refused.body)).not.toContain('keychain')
  })

  test('the snapshot carries only listed fields, and a key only with a verified identity', () => {
    const snapshot = peerUsageSnapshot(
      [
        row,
        { ...row, profileId: undefined, profileLabel: undefined, identity: 'unverified' },
        // Off here, or already counted by another row here: not sent.
        { ...row, connected: false },
        { ...row, sameAccountAs: 'Claude' },
      ],
      new Date('2026-12-18T10:01:00.000Z')
    )
    expect(snapshot.accounts).toHaveLength(2)
    const [first, second] = snapshot.accounts
    expect(Object.keys(first!).toSorted()).toEqual(
      [
        'accountKey',
        'basis',
        'family',
        'fetchedAt',
        'identity',
        'kind',
        'label',
        'plan',
        'profileLabel',
        'provider',
        'state',
        'windows',
      ].toSorted()
    )
    expect(second).toMatchObject({ identity: 'unverified' })
    expect(second?.accountKey).toBeUndefined()
    const text = JSON.stringify(snapshot)
    for (const leak of ['/Users/someone', 'provider said', 'profile-1', 'hasKey', 'source'])
      expect(text).not.toContain(leak)
  })

  test('rows are read at most once a minute, once for several machines asking together', async () => {
    let clock = Date.parse('2026-12-18T10:00:00.000Z')
    const reads: unknown[] = []
    const snapshots = createPeerUsageSnapshots(
      async (options) => {
        reads.push(options)
        return [row] as never
      },
      () => clock
    )
    const [one, two] = await Promise.all([snapshots(), snapshots()])
    expect(one).toBe(two)
    expect(reads).toEqual([undefined])
    clock += 30_000
    await snapshots()
    expect(reads).toHaveLength(1)
    clock += 31_000
    const later = await snapshots()
    expect(reads).toHaveLength(2)
    expect(later.observedAt).toBe(new Date(clock).toISOString())
  })
})
