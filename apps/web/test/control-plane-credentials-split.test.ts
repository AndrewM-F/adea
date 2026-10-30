import { describe, expect, test } from 'bun:test'

import { adminCorrelation } from '../src/server/control-plane-client'
import {
  createCloudConnection,
  listCloudConnections,
  revokeCloudConnection,
  rotateCloudConnection,
} from '../src/server/control-plane-credentials-proxy'

const WSP = 'wsp_01JABCDEF0123456789ABCDEFG'
const GENERAL = 'https://control-plane.example'
const PI = 'https://pi-host.example'
const GITHUB = 'crd_01JABCDEF0123456789ABCDEFG'
const OPENAI = 'crd_01JABCDEF0123456789ABCDEFH'
const CANARY = 'canary-secret-7f3d9a1c-do-not-echo'

let signingKeyPem: string | undefined
async function signingKey(): Promise<string> {
  if (signingKeyPem) return signingKeyPem
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  signingKeyPem = `-----BEGIN PRIVATE KEY-----\n${der.toString('base64')}\n-----END PRIVATE KEY-----`
  return signingKeyPem
}

function record(credentialId: string, provider: string) {
  return {
    connectorRef: `connector:${provider}`,
    createdAt: '2026-10-06T12:00:00.000Z',
    createdBy: 'svc_agent-hq',
    credentialId,
    provider,
    revision: 1,
    status: 'active',
    workspaceId: WSP,
  }
}

type Hop = Readonly<{ origin: string; path: string; body: Record<string, unknown> }>

/** Two vaults: the general one holds an existing GitHub connector, the Pi one an OpenAI key. */
function vaults(
  pages: Readonly<Record<string, ReadonlyArray<Readonly<{ ids: string[]; next?: string }>>>> = {}
) {
  const hops: Hop[] = []
  const held: Record<string, ReadonlyArray<Readonly<{ ids: string[]; next?: string }>>> = {
    [GENERAL]: [{ ids: [GITHUB] }],
    [PI]: [{ ids: [OPENAI] }],
    ...pages,
  }
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    hops.push({ origin: url.origin, path: url.pathname, body })
    let data: unknown
    if (url.pathname === '/v1/credentials/list') {
      const cursor = (body.parameters as { cursor?: string }).cursor
      const index = cursor ? Number(cursor.replace('cur_page', '')) : 0
      const page = held[url.origin]![index]!
      data = {
        credentials: page.ids.map((id) =>
          record(id, id === OPENAI || id.endsWith('J') ? 'openai' : 'github')
        ),
        ...(page.next ? { nextCursor: page.next } : {}),
      }
    } else {
      const payload = body.payload as { credentialId?: string; provider?: string }
      data = {
        credential: record(
          payload.credentialId ?? OPENAI,
          payload.provider ?? (payload.credentialId === OPENAI ? 'openai' : 'github')
        ),
      }
    }
    return Response.json({
      contractVersion: body.contractVersion,
      requestId: body.requestId,
      correlation: body.correlation,
      data,
    })
  }) as typeof fetch
  return { fetchImpl, hops }
}

async function dependencies(fetchImpl: typeof fetch, pi: string | null = PI) {
  return {
    environment: {
      CONTROL_PLANE_ORIGIN: GENERAL,
      ...(pi ? { CONTROL_PLANE_PI_ORIGIN: pi } : {}),
      CONTROL_PLANE_SIGNING_ISSUER: 'https://adea.example/control-plane',
      CONTROL_PLANE_SIGNING_KEY: await signingKey(),
      CONTROL_PLANE_SIGNING_KEY_ID: 'adea-web-test-signer',
    },
    fetch: fetchImpl,
    resolveControlPlaneScope: async () => ({ workspaceId: WSP }),
  }
}

const correlation = () => adminCorrelation(undefined)

describe('credentials split between the general and Pi vaults', () => {
  test('without a separate Pi origin every credential call stays on the general vault', async () => {
    for (const pi of [null, GENERAL]) {
      const upstream = vaults()
      const deps = await dependencies(upstream.fetchImpl, pi)
      await listCloudConnections({}, correlation(), deps)
      await createCloudConnection(
        {
          idempotencyKey: 'k-0001',
          provider: 'openai',
          connectorRef: 'connector:openai',
          secret: CANARY,
        },
        correlation(),
        deps
      )
      await rotateCloudConnection(
        { credentialId: OPENAI, expectedRevision: 1, idempotencyKey: 'k-0002', secret: CANARY },
        correlation(),
        deps
      )
      await revokeCloudConnection(
        { credentialId: OPENAI, idempotencyKey: 'k-0003' },
        correlation(),
        deps
      )
      expect(upstream.hops.map((hop) => hop.origin)).toEqual([GENERAL, GENERAL, GENERAL, GENERAL])
    }
  })

  test('existing connectors keep resolving: the list reads the general vault, then the Pi vault', async () => {
    const upstream = vaults()
    const listed = await listCloudConnections(
      {},
      correlation(),
      await dependencies(upstream.fetchImpl)
    )
    expect(listed.connections.map((connection) => connection.credentialId)).toEqual([
      GITHUB,
      OPENAI,
    ])
    expect(listed.nextCursor).toBeUndefined()
    expect(upstream.hops.map((hop) => hop.origin)).toEqual([GENERAL, PI])
  })

  test('pages through the general vault before the Pi vault, with marked Pi cursors', async () => {
    const upstream = vaults({
      [GENERAL]: [{ ids: [GITHUB], next: 'cur_page1' }, { ids: [] }],
      [PI]: [{ ids: [OPENAI], next: 'cur_page1' }, { ids: ['crd_01JABCDEF0123456789ABCDEFJ'] }],
    })
    const deps = await dependencies(upstream.fetchImpl)
    const first = await listCloudConnections({}, correlation(), deps)
    expect(first).toMatchObject({ nextCursor: 'cur_page1' })
    expect(upstream.hops.map((hop) => hop.origin)).toEqual([GENERAL])
    const second = await listCloudConnections({ cursor: first.nextCursor! }, correlation(), deps)
    expect(second.connections.map((connection) => connection.credentialId)).toEqual([OPENAI])
    expect(second.nextCursor).toBe('pi:cur_page1')
    const third = await listCloudConnections({ cursor: second.nextCursor! }, correlation(), deps)
    expect(third.connections.map((connection) => connection.credentialId)).toEqual([
      'crd_01JABCDEF0123456789ABCDEFJ',
    ])
    expect(third.nextCursor).toBeUndefined()
    expect(upstream.hops.map((hop) => hop.origin)).toEqual([GENERAL, GENERAL, PI, PI])
    expect((upstream.hops[3]!.body.parameters as { cursor?: string }).cursor).toBe('cur_page1')
  })

  test('a general cursor that looks like a Pi cursor fails closed', async () => {
    const upstream = vaults({ [GENERAL]: [{ ids: [GITHUB], next: 'pi:cur_page1' }] })
    await expect(
      listCloudConnections({}, correlation(), await dependencies(upstream.fetchImpl))
    ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })
  })

  test('only model-provider credentials are created in the Pi vault', async () => {
    const upstream = vaults()
    const deps = await dependencies(upstream.fetchImpl)
    for (const provider of ['openai', 'github', 'openai-compatible', 'slack'])
      await createCloudConnection(
        {
          idempotencyKey: `k-${provider}`,
          provider,
          connectorRef: `connector:${provider}`,
          secret: CANARY,
        },
        correlation(),
        deps
      )
    expect(upstream.hops.map((hop) => hop.origin)).toEqual([PI, GENERAL, GENERAL, GENERAL])
  })

  test('rotation and revocation go only to the vault that holds the id', async () => {
    const upstream = vaults()
    const deps = await dependencies(upstream.fetchImpl)
    await rotateCloudConnection(
      { credentialId: GITHUB, expectedRevision: 1, idempotencyKey: 'k-0001', secret: CANARY },
      correlation(),
      deps
    )
    await rotateCloudConnection(
      { credentialId: OPENAI, expectedRevision: 1, idempotencyKey: 'k-0002', secret: CANARY },
      correlation(),
      deps
    )
    await revokeCloudConnection(
      { credentialId: GITHUB, idempotencyKey: 'k-0003' },
      correlation(),
      deps
    )
    await revokeCloudConnection(
      { credentialId: OPENAI, idempotencyKey: 'k-0004' },
      correlation(),
      deps
    )
    expect(upstream.hops.map((hop) => `${hop.origin}${hop.path}`)).toEqual([
      `${PI}/v1/credentials/list`,
      `${GENERAL}/v1/credentials/rotate`,
      `${PI}/v1/credentials/list`,
      `${PI}/v1/credentials/rotate`,
      `${PI}/v1/credentials/list`,
      `${GENERAL}/v1/credentials/revoke`,
      `${PI}/v1/credentials/list`,
      `${PI}/v1/credentials/revoke`,
    ])
    // A secret only ever reaches the vault that owns the credential.
    const carrying = upstream.hops.filter((hop) => JSON.stringify(hop.body).includes(CANARY))
    expect(carrying.map((hop) => `${hop.origin}${hop.path}`)).toEqual([
      `${GENERAL}/v1/credentials/rotate`,
      `${PI}/v1/credentials/rotate`,
    ])
  })

  test('locating an id fails closed instead of guessing after too many Pi pages', async () => {
    const endless = Array.from({ length: 25 }, (_, index) => ({
      ids: [],
      next: `cur_page${index + 1}`,
    }))
    const upstream = vaults({ [PI]: endless })
    await expect(
      revokeCloudConnection(
        { credentialId: GITHUB, idempotencyKey: 'k-0001' },
        correlation(),
        await dependencies(upstream.fetchImpl)
      )
    ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })
    expect(upstream.hops.every((hop) => hop.path === '/v1/credentials/list')).toBe(true)
  })
})
