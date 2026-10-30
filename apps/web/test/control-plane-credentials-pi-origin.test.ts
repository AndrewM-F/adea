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

/** Two vaults, so a call that reached the Pi origin would be seen there. */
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

describe('no credential goes to the Pi Control Plane', () => {
  test('every credential call stays on the general vault, even with a Pi origin set', async () => {
    for (const pi of [null, GENERAL, PI]) {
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
      expect(JSON.stringify(upstream.hops.filter((hop) => hop.origin === PI))).not.toContain(CANARY)
    }
  })
})
