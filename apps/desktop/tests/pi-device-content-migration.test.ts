import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { importContentKey, openContent } from '@adea-ai/runtime-gateway-protocol/content-key'
import { verifyRelayBytes } from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  migratePrimaryContent,
  type ContentMigrationOutcome,
} from '../shell/src/pi-device/content-migration'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { primaryContentKey } from '../shell/src/pi-device/relay-content-keys'
import {
  piRelayPrimaryRequestSigningInput,
  PI_RELAY_PRIMARY_REQUEST_HEADERS,
  type PiRelaySealedBodyBatch,
} from '../../../packages/types/src/pi-device-relay'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const PATH = `/api/v1/workspaces/${WORKSPACE}/content-migration`
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
const pairing: PiDevicePairing = {
  runtimeNodeId: 'node-1',
  runtimeNodeRefId: NODE_REF,
  assertionIssuer: `https://runtime-nodes.adea.invalid/${NODE_REF}`,
  keyId: '33333333-3333-4333-8333-333333333333',
  controlPlaneWorkspaceId: CP_WORKSPACE,
  serviceTrust: { issuer: 'https://octy.ink/control-plane', keyId: 'k', publicKey: 'A'.repeat(43) },
  relay: {
    principalId: 'user:user-1',
    primaryDeviceId: NODE_REF,
    primarySigningPublicKey: identity.signingPublicKey,
  },
}

type Row = {
  id: string
  sequence: number
  version: number
  bodyText: string | null
  sealed?: unknown
}

/**
 * Adea's side of the migration, as the routes behave: it checks each request's signature against
 * the primary device key, pages text bodies, replaces a body only at the version it was paged at,
 * and answers 410 once none is left.
 */
function adea(bodies: readonly string[], options: { pageSize?: number } = {}) {
  const rows: Row[] = bodies.map((bodyText, index) => ({
    id: crypto.randomUUID(),
    sequence: index + 1,
    version: 1,
    bodyText,
  }))
  const posted: PiRelaySealedBodyBatch[] = []
  const hooks: { beforePost?: () => void } = {}
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const target = new URL(url)
    const headers = init.headers as Record<string, string>
    const body = typeof init.body === 'string' ? init.body : ''
    const signed = await piRelayPrimaryRequestSigningInput({
      method: init.method!,
      pathWithQuery: `${target.pathname}${target.search}`,
      deviceId: headers[PI_RELAY_PRIMARY_REQUEST_HEADERS.device]!,
      timestamp: headers[PI_RELAY_PRIMARY_REQUEST_HEADERS.timestamp]!,
      nonce: headers[PI_RELAY_PRIMARY_REQUEST_HEADERS.nonce]!,
      body,
    })
    if (
      target.pathname !== PATH ||
      headers.authorization !== 'Desktop credential' ||
      headers[PI_RELAY_PRIMARY_REQUEST_HEADERS.device] !== NODE_REF ||
      !(await verifyRelayBytes(
        identity.signingPublicKey,
        headers[PI_RELAY_PRIMARY_REQUEST_HEADERS.signature]!,
        signed
      ))
    )
      return new Response(null, { status: 403 })
    const pending = () => rows.filter((row) => row.bodyText !== null)
    if (pending().length === 0) return new Response(null, { status: 410 })
    if (init.method === 'GET') {
      const after = Number(target.searchParams.get('after'))
      const rest = pending().filter((row) => row.sequence > after)
      const page = rest.slice(0, options.pageSize ?? 100)
      return Response.json({
        bodies: page.map((row) => ({
          id: row.id,
          channelId: 'channel',
          sequence: row.sequence,
          version: row.version,
          bodyText: row.bodyText,
          createdAt: '2026-10-31T00:00:00.000Z',
        })),
        nextAfterSequence: rest.length > page.length ? page.at(-1)!.sequence : null,
      })
    }
    hooks.beforePost?.()
    const batch = JSON.parse(body) as PiRelaySealedBodyBatch
    posted.push(batch)
    let sealed = 0
    for (const { version, sealed: seal } of batch.seals) {
      const row = rows.find((candidate) => candidate.id === seal.messageId)
      if (!row || row.bodyText === null || row.version !== version) continue
      row.bodyText = null
      row.sealed = seal
      sealed += 1
    }
    return Response.json({ sealed, migrated: pending().length === 0 })
  }) as unknown as typeof fetch
  return { rows, posted, hooks, fetchImpl }
}

function keyState(ckv: number) {
  const directory = mkdtempSync(join(tmpdir(), 'content-migration-'))
  const path = join(directory, 'keyring.json.content-keys.json')
  // The state publishContentKeyWraps saves once Adea kept a version's wraps.
  writeFileSync(
    path,
    JSON.stringify({ ckv, rotatedAt: '2026-10-31T00:00:00.000Z', revokedKeyIds: [], wrapped: {} })
  )
  return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

function migrate(
  cloud: Pick<ReturnType<typeof adea>, 'fetchImpl'>,
  contentKeyStatePath: string,
  overrides: Partial<Parameters<typeof migratePrimaryContent>[0]> = {}
): Promise<ContentMigrationOutcome> {
  return migratePrimaryContent({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: {
      credential: 'credential',
      sessionId: 'session-1',
      expiresAt: '2026-11-01T00:00:00Z',
    },
    workspaceId: WORKSPACE,
    pairing,
    identity,
    contentKeyStatePath,
    fetchImpl: cloud.fetchImpl,
    ...overrides,
  })
}

describe('primary device content migration', () => {
  test('seals every body for its own message under the current key, page by page, until 410', async () => {
    const state = keyState(3)
    try {
      const cloud = adea(['first', 'second', 'third'], { pageSize: 2 })
      expect(await migrate(cloud, state.path)).toBe('migrated')
      expect(cloud.posted).toHaveLength(2)
      const key = primaryContentKey(identity, CP_WORKSPACE, 3)
      const opened = await importContentKey(key.ckv, key.raw)
      for (const [index, row] of cloud.rows.entries()) {
        const seal = row.sealed as Record<string, unknown>
        expect(seal).toMatchObject({
          workspaceId: CP_WORKSPACE,
          messageId: row.id,
          field: 'body',
          ckv: 3,
        })
        const { ckv, nonce, ciphertext, ...binding } = seal
        expect(await openContent(opened, binding as never, { ckv, nonce, ciphertext })).toBe(
          ['first', 'second', 'third'][index]!
        )
      }
      // What leaves the device is ciphertext only.
      expect(JSON.stringify(cloud.posted)).not.toMatch(/first|second|third/)
      // Nothing is left, so the next run is answered 410 at once.
      expect(await migrate(cloud, state.path)).toBe('migrated')
      expect(cloud.posted).toHaveLength(2)
    } finally {
      state.cleanup()
    }
  })

  test('resumes after a stop, sealing each body once', async () => {
    const state = keyState(1)
    try {
      const cloud = adea(['a', 'b', 'c', 'd'], { pageSize: 2 })
      let posts = 0
      cloud.hooks.beforePost = () => {
        posts += 1
        if (posts === 2) throw new Error('connection lost')
      }
      expect(await migrate(cloud, state.path)).toBe('refused')
      expect(cloud.rows.filter((row) => row.sealed).map((row) => row.bodyText)).toEqual([
        null,
        null,
      ])
      cloud.hooks.beforePost = undefined
      expect(await migrate(cloud, state.path)).toBe('migrated')
      const sealedIds = cloud.posted.flatMap((batch) =>
        batch.seals.map((seal) => seal.sealed.messageId)
      )
      expect(sealedIds.toSorted()).toEqual(cloud.rows.map((row) => row.id).toSorted())
    } finally {
      state.cleanup()
    }
  })

  test('an edit made while the page was sealed stands, and the next run seals the new text', async () => {
    const state = keyState(1)
    try {
      const cloud = adea(['before'])
      cloud.hooks.beforePost = () => {
        cloud.rows[0]!.bodyText = 'after'
        cloud.rows[0]!.version = 2
        cloud.hooks.beforePost = undefined
      }
      expect(await migrate(cloud, state.path)).toBe('incomplete')
      expect(cloud.rows[0]).toMatchObject({ bodyText: 'after', version: 2 })
      expect(await migrate(cloud, state.path)).toBe('migrated')
      expect(cloud.posted.at(-1)!.seals[0]!.version).toBe(2)
    } finally {
      state.cleanup()
    }
  })

  test('leaves a body it cannot seal as it is', async () => {
    const state = keyState(1)
    try {
      const cloud = adea(['small', 'x'.repeat(1024 * 1024 + 1)])
      expect(await migrate(cloud, state.path)).toBe('incomplete')
      expect(cloud.rows.map((row) => row.bodyText === null)).toEqual([true, false])
    } finally {
      state.cleanup()
    }
  })

  test('runs only on the primary device, with a published key, and stops when asked', async () => {
    const state = keyState(1)
    try {
      const cloud = adea(['text'])
      let calls = 0
      const counted = (async (url: string, init: RequestInit) => {
        calls += 1
        return cloud.fetchImpl(url, init)
      }) as unknown as typeof fetch
      expect(
        await migrate({ fetchImpl: counted }, state.path, {
          pairing: { ...pairing, runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFJ' },
        })
      ).toBe('not_primary')
      expect(
        await migrate({ fetchImpl: counted }, state.path, {
          pairing: {
            ...pairing,
            relay: { ...pairing.relay, primarySigningPublicKey: 'B'.repeat(43) },
          },
        })
      ).toBe('refused')
      expect(await migrate({ fetchImpl: counted }, join(tmpdir(), 'no-such-state.json'))).toBe(
        'no_key'
      )
      const stopped = new AbortController()
      stopped.abort()
      expect(await migrate({ fetchImpl: counted }, state.path, { signal: stopped.signal })).toBe(
        'stopped'
      )
      expect(calls).toBe(0)
      expect(cloud.rows[0]!.bodyText).toBe('text')
    } finally {
      state.cleanup()
    }
  })
})
