import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import {
  catalogIfNoneMatch,
  inboundCorrelation,
  marketplaceInstallationsPage,
  marketplaceKnownCatalogId,
  proxyMarketplaceCatalog,
  proxyMarketplaceInstallations,
  MAX_REINSTALL_GENERATIONS,
  proxyMarketplaceInstall,
  proxyMarketplaceInstallationGet,
  proxyMarketplaceUninstall,
  reinstallIdempotencyKey,
} from '../src/server/marketplace-proxy'
import { captureWorkerBindings } from '../src/server/worker-bindings'

const environmentKeys = [
  'CONTROL_PLANE_ORIGIN',
  'CONTROL_PLANE_SERVICE_TOKEN',
  'CONTROL_PLANE_SCOPE_WORKSPACE_ID',
  'CONTROL_PLANE_SIGNING_KEY',
  'CONTROL_PLANE_SIGNING_KEY_ID',
  'CONTROL_PLANE_SIGNING_ISSUER',
] as const
const previousEnvironment = Object.fromEntries(
  environmentKeys.map((key) => [key, process.env[key]])
)
const previousFetch = globalThis.fetch

// Every test configures signing itself, whatever the developer's shell
// exports (including a leftover static token from the retired fallback).
for (const key of environmentKeys) delete process.env[key]

afterEach(() => {
  globalThis.fetch = previousFetch
  for (const key of environmentKeys) {
    const value = previousEnvironment[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function configureSigning() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  process.env.CONTROL_PLANE_ORIGIN = 'https://control-plane.example'
  process.env.CONTROL_PLANE_SIGNING_KEY = JSON.stringify(
    await crypto.subtle.exportKey('jwk', pair.privateKey)
  )
  process.env.CONTROL_PLANE_SIGNING_KEY_ID = 'adea-web-test'
  process.env.CONTROL_PLANE_SIGNING_ISSUER = 'https://adea.example/control-plane'
  return pair.publicKey
}

/** The mapped Control Plane scope the first suite's workspace resolves to. */
const SCOPE = 'wsp_01JABCDEF0123456789ABCDEFG'
const mapped = { resolveControlPlaneScope: async () => ({ workspaceId: SCOPE }) }

function readIfNoneMatch(value: string) {
  return catalogIfNoneMatch(
    new Request('https://app.example/', { headers: { 'if-none-match': value } })
  )
}

describe('marketplace Control Plane proxy', () => {
  test('emits canonical opaque identifiers in service envelopes', async () => {
    await configureSigning()
    const requests: Record<string, unknown>[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ data: { ok: true } })
    }

    await proxyMarketplaceCatalog({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)
    await proxyMarketplaceInstall(
      {
        canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
        idempotencyKey: 'marketplace-install-1',
        pluginId: 'plugin:openai-official:gmail',
        releaseId: `release:${'b'.repeat(64)}`,
        requestedHarness: 'codex',
        workspaceIdentity: { userId: 'user-1', workspaceId: 'workspace-1' },
      },
      {},
      mapped
    )

    expect(requests).toHaveLength(2)
    expect(requests[0]?.requestId).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/u)
    expect(requests[0]?.correlation).toMatchObject({
      traceId: expect.stringMatching(/^trc_[0-9A-HJKMNP-TV-Z]{26}$/u),
    })
    expect(requests[1]?.requestId).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/u)
    expect(requests[1]?.commandId).toMatch(/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/u)
    expect(requests[1]?.correlation).toMatchObject({
      traceId: expect.stringMatching(/^trc_[0-9A-HJKMNP-TV-Z]{26}$/u),
    })
  })

  test('scopes every marketplace identity to the authenticated workspace', async () => {
    // Control Plane rejects identities outside the envelope workspace (the
    // tenant is the service scope), and installations are tracked under that
    // scope — so the caller's Adea workspace id never crosses the hop.
    await configureSigning()
    const scope = SCOPE
    const requests: Record<string, unknown>[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ data: { ok: true } })
    }

    await proxyMarketplaceCatalog({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)
    await proxyMarketplaceInstall(
      {
        canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
        idempotencyKey: 'marketplace-install-2',
        pluginId: 'plugin:openai-official:gmail',
        releaseId: `release:${'b'.repeat(64)}`,
        requestedHarness: 'codex',
        workspaceIdentity: { userId: 'user-1', workspaceId: 'workspace-1' },
      },
      {},
      mapped
    )

    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.contractVersion).toEqual({ major: 4, minor: 0 })
      expect(request.workspaceId).toBe(scope)
    }
    expect(requests[0]?.parameters).toMatchObject({
      workspaceIdentity: { userId: 'user-1', workspaceId: scope },
    })
    for (const request of requests.slice(1)) {
      const payload = request.payload as { workspaceIdentity: Record<string, unknown> }
      expect(payload.workspaceIdentity).toEqual({ userId: 'user-1', workspaceId: scope })
    }
  })

  test('carries an inbound request/trace id across the Control Plane hop', async () => {
    // One incident has to correlate across every hop. When the caller already
    // has ids, the hop reuses them instead of starting a new chain at the
    // proxy boundary — and a malformed or unbounded value is discarded
    // rather than forwarded, so a propagated id is never trusted, only carried.
    await configureSigning()
    const sent: Array<{ body: Record<string, unknown>; headers: HeadersInit | undefined }> = []
    globalThis.fetch = async (_input, init) => {
      sent.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        headers: init?.headers,
      })
      return Response.json({ data: { ok: true } })
    }

    const inbound = inboundCorrelation(
      new Request('https://app.example/api/marketplace/catalog', {
        headers: { 'x-request-id': 'edge-req-42', 'x-correlation-id': 'edge-trace-7' },
      })
    )
    await proxyMarketplaceCatalog({ userId: 'user-1', workspaceId: 'workspace-1' }, inbound, mapped)

    expect(sent[0]?.body.requestId).toBe('edge-req-42')
    expect(sent[0]?.body.correlation).toMatchObject({ traceId: 'edge-trace-7' })
    const headers = new Headers(sent[0]?.headers)
    expect(headers.get('x-request-id')).toBe('edge-req-42')

    // Absent, malformed, or unbounded inbound ids never reach the Control Plane.
    for (const bad of [
      {},
      { 'x-request-id': 'has spaces' },
      { 'x-request-id': 'x'.repeat(200) },
      { 'x-request-id': 'a'.repeat(200) },
    ]) {
      const request = new Request('https://app.example/api/marketplace/catalog', { headers: bad })
      await proxyMarketplaceCatalog(
        { userId: 'user-1', workspaceId: 'workspace-1' },
        inboundCorrelation(request),
        mapped
      )
    }
    for (const hop of sent.slice(1))
      expect(hop.body.requestId).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/u)
  })

  test('returns the request id on the streaming catalog response', async () => {
    await configureSigning()
    globalThis.fetch = async () =>
      new Response('{"data":[]}', { headers: { 'content-type': 'application/json' } })

    const response = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1' },
      { requestId: 'edge-req-99' },
      mapped
    )
    expect(response.headers.get('x-request-id')).toBe('edge-req-99')
  })

  test('streams large catalog responses through without parsing', async () => {
    // Buffering + re-serializing the multi-megabyte catalog in the worker
    // exceeds Cloudflare's resource limits, so the catalog read must pass
    // the Control Plane response through verbatim.
    await configureSigning()
    const envelope = JSON.stringify({
      data: { catalogId: 'catalog-1', artifacts: { 'catalog.v1.json': '{}'.repeat(64) } },
      meta: {},
    })
    let sawCredential = false
    globalThis.fetch = (async (_input, init) => {
      sawCredential = /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/u.test(
        String(new Headers(init?.headers).get('Authorization'))
      )
      return new Response(envelope, { headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const response = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1' },
      {},
      mapped
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    // Verbatim passthrough: the envelope reaches the caller unparsed.
    expect(await response.text()).toBe(envelope)
    expect(sawCredential).toBeTrue()
  })

  test('revalidates the catalog with If-None-Match and passes a 304 through', async () => {
    await configureSigning()
    const tag = 'W/"abc123.def456"'
    const sent: (string | null)[] = []
    globalThis.fetch = (async (_input, init) => {
      const ifNoneMatch = new Headers(init?.headers).get('if-none-match')
      sent.push(ifNoneMatch)
      return ifNoneMatch === tag
        ? new Response(null, { status: 304, headers: { etag: tag } })
        : new Response('{"data":{}}', {
            headers: { 'content-type': 'application/json', etag: tag },
          })
    }) as typeof fetch

    const fresh = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1' },
      {},
      mapped
    )
    expect(fresh.status).toBe(200)
    expect(fresh.headers.get('etag')).toBe(tag)
    expect(await fresh.text()).toBe('{"data":{}}')

    const unchanged = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1', ifNoneMatch: tag },
      { requestId: 'edge-req-304' },
      mapped
    )
    expect(unchanged.status).toBe(304)
    expect(unchanged.headers.get('etag')).toBe(tag)
    expect(unchanged.headers.get('x-request-id')).toBe('edge-req-304')
    expect(unchanged.headers.get('cache-control')).toBe('private, no-cache')
    expect(unchanged.body).toBeNull()
    expect(sent).toEqual([null, tag])
  })

  test('never copies an upstream content-encoding onto a decoded body', async () => {
    await configureSigning()
    globalThis.fetch = (async () =>
      new Response('{"data":{}}', {
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      })) as typeof fetch
    // Outside Workers `fetch` hands back the decoded body.
    const response = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1' },
      {},
      mapped
    )
    expect(response.headers.get('content-encoding')).toBeNull()
    expect(await response.text()).toBe('{"data":{}}')
  })

  test('on Workers, keeps the gzip encoding, ETag and Vary with the unread body', async () => {
    await configureSigning()
    const gzip = Bun.gzipSync(new TextEncoder().encode('{"data":{}}'))
    const upstream = new Response(gzip, {
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        etag: 'W/"a.b"',
        vary: 'accept-encoding',
      },
    })
    globalThis.fetch = (async () => upstream) as typeof fetch
    const response = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1' },
      {},
      { ...mapped, forwardsContentEncoding: true }
    )
    expect(response.headers.get('content-encoding')).toBe('gzip')
    expect(response.headers.get('etag')).toBe('W/"a.b"')
    expect(response.headers.get('vary')).toBe('accept-encoding')
    expect(response.headers.get('cache-control')).toBe('private, no-cache')
    // The body is the upstream's own bytes, still matching the header.
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(gzip)
  })

  test('sends the catalog the caller holds, and accepts only a catalog id', async () => {
    await configureSigning()
    const known = `catalog:${'a'.repeat(64)}`
    const requests: { parameters: Record<string, unknown> }[] = []
    globalThis.fetch = (async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({ data: { catalogId: known, releaseId: known, state: 'ready' } })
    }) as typeof fetch
    await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1', knownCatalogId: known },
      {},
      mapped
    )
    expect(requests[0]?.parameters).toEqual({
      knownCatalogId: known,
      workspaceIdentity: { userId: 'user-1', workspaceId: SCOPE },
    })
    expect(marketplaceKnownCatalogId({})).toBeUndefined()
    expect(marketplaceKnownCatalogId({ knownCatalogId: known })).toBe(known)
    for (const invalid of ['catalog:abc', `catalog:${'A'.repeat(64)}`, 7, null])
      expect(marketplaceKnownCatalogId({ knownCatalogId: invalid })).toBeNull()
  })

  test('lists installations without the catalog, and keeps a missing read a 404', async () => {
    await configureSigning()
    const sent: { url: string; body: Record<string, unknown>; scope: string }[] = []
    let missing = false
    globalThis.fetch = (async (input, init) => {
      const jwt = String(new Headers(init?.headers).get('Authorization')).split('.')[1]!
      sent.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
        scope: JSON.parse(Buffer.from(jwt, 'base64url').toString()).scopes.join(' '),
      })
      if (missing) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })
      return Response.json({
        data: { installations: [{ pluginId: 'p' }], installationsPage: { nextCursor: 'cur_abcd' } },
      })
    }) as typeof fetch
    const response = await proxyMarketplaceInstallations(
      { userId: 'user-1', workspaceId: 'workspace-1', cursor: 'cur_wxyz', limit: 50 },
      {},
      mapped
    )
    expect(await response.json()).toEqual({
      installations: [{ pluginId: 'p' }],
      installationsPage: { nextCursor: 'cur_abcd' },
    })
    expect(sent[0]).toMatchObject({
      url: 'https://control-plane.example/v1/marketplace/installations/list',
      scope: 'marketplace:read',
      body: {
        operation: 'marketplace.installation.list',
        parameters: {
          cursor: 'cur_wxyz',
          limit: 50,
          workspaceIdentity: { userId: 'user-1', workspaceId: SCOPE },
        },
        workspaceId: SCOPE,
      },
    })
    // A Control Plane before this read answers 404; the client then pages the catalog.
    missing = true
    await expect(
      proxyMarketplaceInstallations({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)
    ).rejects.toMatchObject({ code: 'MARKETPLACE_REQUEST_REJECTED', status: 404 })
  })

  test('forwards only well-formed entity tags', () => {
    expect(readIfNoneMatch('W/"a.b"')).toBe('W/"a.b"')
    expect(readIfNoneMatch('"a", W/"b"')).toBe('"a", W/"b"')
    expect(readIfNoneMatch('*')).toBeUndefined()
    expect(readIfNoneMatch('W/a')).toBeUndefined()
    expect(readIfNoneMatch(`"${'a'.repeat(2048)}"`)).toBeUndefined()
    expect(catalogIfNoneMatch(new Request('https://app.example/'))).toBeUndefined()
  })

  test('preserves the upstream status when the Control Plane rejects a read', async () => {
    await configureSigning()
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'NOPE' } }), { status: 404 })) as typeof fetch

    const failure = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-1' },
      {},
      mapped
    ).catch((error: unknown) => error as { status?: number })

    expect(failure?.status).toBe(404)
  })
})

describe('per-workspace Control Plane scopes (ADR 0013)', () => {
  const homeScope = 'wsp_01JABCDEF0123456789ABCDEF0'
  const workScope = 'wsp_01JABCDEF0123456789ABCDEF1'

  type Sent = { body: Record<string, unknown>; claims: Record<string, unknown>; token: string }

  function captureRequests(sent: Sent[]) {
    globalThis.fetch = (async (_input, init) => {
      const token = String(new Headers(init?.headers).get('Authorization')).replace(/^Bearer /u, '')
      const claims = JSON.parse(
        Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8') || 'null'
      ) as Record<string, unknown>
      sent.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, claims, token })
      return Response.json({ data: { ok: true } })
    }) as typeof fetch
  }

  const scopes = {
    'workspace-home': homeScope,
    'workspace-work': workScope,
  } as Record<string, string>
  const resolverFor = (workspaceId: string) => ({
    resolveControlPlaneScope: async () =>
      scopes[workspaceId] ? { workspaceId: scopes[workspaceId]! } : null,
  })

  test('two Adea workspaces reach two Control Plane workspaces', async () => {
    const publicKey = await configureSigning()
    const sent: Sent[] = []
    captureRequests(sent)

    for (const workspaceId of ['workspace-home', 'workspace-work']) {
      await proxyMarketplaceCatalog({ userId: 'user-1', workspaceId }, {}, resolverFor(workspaceId))
      await proxyMarketplaceInstall(
        {
          canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
          idempotencyKey: 'marketplace-install-same-key',
          pluginId: 'plugin:openai-official:gmail',
          releaseId: `release:${'b'.repeat(64)}`,
          requestedHarness: 'codex',
          workspaceIdentity: { userId: 'user-1', workspaceId },
        },
        {},
        resolverFor(workspaceId)
      )
    }

    expect(sent).toHaveLength(4)
    const expected = [homeScope, homeScope, workScope, workScope]
    const requiredScopes = ['marketplace:read', 'marketplace:install']
    for (const [index, hop] of sent.entries()) {
      const scope = expected[index]!
      // Envelope, nested identity and credential name the same workspace.
      expect(hop.body.workspaceId).toBe(scope)
      const identity =
        (hop.body.parameters as { workspaceIdentity?: unknown } | undefined)?.workspaceIdentity ??
        (hop.body.payload as { workspaceIdentity?: unknown }).workspaceIdentity
      expect(identity).toEqual({ userId: 'user-1', workspaceId: scope })
      expect(hop.claims.workspaceIds).toEqual([scope])
      expect(hop.claims.projectIds).toEqual([])
      expect(hop.claims.scopes).toEqual([requiredScopes[index % 2]])
      expect(hop.token).not.toBe('test-token')
      const [header, payload, signature] = hop.token.split('.')
      expect(
        await crypto.subtle.verify(
          { name: 'Ed25519' },
          publicKey,
          Buffer.from(signature!, 'base64url'),
          new TextEncoder().encode(`${header}.${payload}`)
        )
      ).toBeTrue()
    }
    // The Control Plane keys install idempotency by (workspace, key); the same
    // client key therefore lands in two distinct namespaces.
    expect(sent[1]?.body.idempotencyKey).toBe('marketplace-install-same-key')
    expect(sent[1]?.body.workspaceId).not.toBe(sent[3]?.body.workspaceId)
  })

  test('fails closed when the workspace has no mapped scope', async () => {
    await configureSigning()
    const sent: Sent[] = []
    captureRequests(sent)
    const failure = await proxyMarketplaceCatalog(
      { userId: 'user-1', workspaceId: 'workspace-unknown' },
      {},
      resolverFor('workspace-unknown')
    ).catch((error: unknown) => error as { code?: string; status?: number })
    expect(failure).toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
    expect(sent).toHaveLength(0)
  })

  test('without the signing key, fails closed before any hop', async () => {
    process.env.CONTROL_PLANE_ORIGIN = 'https://control-plane.example'
    // A leftover static token from the retired fallback is never used.
    process.env.CONTROL_PLANE_SERVICE_TOKEN = 'test-token'
    process.env.CONTROL_PLANE_SCOPE_WORKSPACE_ID = 'wsp_01JABCDEF0123456789ABCDEFG'
    const sent: Sent[] = []
    captureRequests(sent)
    let resolved = false
    const dependencies = {
      resolveControlPlaneScope: async () => {
        resolved = true
        return { workspaceId: homeScope }
      },
    }
    for (const call of [
      () =>
        proxyMarketplaceCatalog(
          { userId: 'user-1', workspaceId: 'workspace-home' },
          {},
          dependencies
        ),
      () =>
        proxyMarketplaceUninstall(
          { installationId: 'ins_0123456789abcdef0123456789', userId: 'user-1' },
          {},
          dependencies
        ),
    ]) {
      const failure = await call().catch(
        (error: unknown) => error as { code?: string; status?: number }
      )
      expect(failure).toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
    }
    expect(resolved).toBeFalse()
    expect(sent).toHaveLength(0)
  })
})

describe('marketplace installation get and uninstall', () => {
  const installationId = 'ins_0123456789abcdef0123456789'
  const homeScope = 'wsp_01JABCDEF0123456789ABCDEF0'
  const workScope = 'wsp_01JABCDEF0123456789ABCDEF1'

  type Hop = { url: string; body: Record<string, unknown>; claims: unknown; token: string }

  function capture(hops: Hop[], respond: () => Response = () => Response.json({ data: {} })) {
    globalThis.fetch = (async (input, init) => {
      const token = String(new Headers(init?.headers).get('Authorization')).replace(/^Bearer /u, '')
      const part = token.split('.')[1]
      hops.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        claims: part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null,
        token,
        url: String(input),
      })
      return respond()
    }) as typeof fetch
  }

  test('scoped: get reads and uninstall removes in the mapped workspace only', async () => {
    await configureSigning()
    const hops: Hop[] = []
    capture(hops)
    for (const scope of [homeScope, workScope]) {
      const dependencies = { resolveControlPlaneScope: async () => ({ workspaceId: scope }) }
      await proxyMarketplaceInstallationGet({ installationId, userId: 'user-1' }, {}, dependencies)
      await proxyMarketplaceUninstall({ installationId, userId: 'user-1' }, {}, dependencies)
    }
    expect(hops.map((hop) => new URL(hop.url).pathname)).toEqual([
      '/v1/marketplace/installations/get',
      '/v1/marketplace/installations/uninstall',
      '/v1/marketplace/installations/get',
      '/v1/marketplace/installations/uninstall',
    ])
    const expectedScopes = ['marketplace:read', 'marketplace:uninstall']
    for (const [index, hop] of hops.entries()) {
      const scope = index < 2 ? homeScope : workScope
      expect(hop.claims).toMatchObject({
        projectIds: [],
        scopes: [expectedScopes[index % 2]],
        workspaceIds: [scope],
      })
      expect(hop.body.workspaceId).toBe(scope)
      const identity =
        (hop.body.parameters as { workspaceIdentity?: unknown } | undefined)?.workspaceIdentity ??
        (hop.body.payload as { workspaceIdentity?: unknown }).workspaceIdentity
      expect(identity).toEqual({ userId: 'user-1', workspaceId: scope })
    }
    expect(hops[0]?.body).toMatchObject({
      operation: 'marketplace.installation.get',
      parameters: { installationId },
    })
    const uninstall = hops[1]?.body ?? {}
    expect(uninstall).toMatchObject({
      operation: 'marketplace.installation.uninstall',
      payload: { installationId },
    })
    expect(uninstall.commandId).toMatch(/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/u)
    expect(uninstall.payloadHash).toBe(
      createHash('sha256')
        .update(
          `{"installationId":"${installationId}","workspaceIdentity":{"userId":"user-1","workspaceId":"${homeScope}"}}`
        )
        .digest('hex')
    )
    // A retry replays: the key is a pure function of the scoped payload.
    expect(uninstall.idempotencyKey).toBe(`marketplace-uninstall:${uninstall.payloadHash}`)
    expect(String(uninstall.idempotencyKey).length).toBeLessThanOrEqual(128)
    expect(hops[3]?.body.idempotencyKey).not.toBe(uninstall.idempotencyKey)
  })

  test('rejects a malformed installation id before any hop', async () => {
    await configureSigning()
    const hops: Hop[] = []
    capture(hops)
    for (const proxy of [proxyMarketplaceInstallationGet, proxyMarketplaceUninstall]) {
      const failure = await proxy({ installationId: '../ins_x', userId: 'user-1' }).catch(
        (error: unknown) => error as { status?: number }
      )
      expect(failure?.status).toBe(400)
    }
    expect(hops).toHaveLength(0)
  })

  test('maps a Control Plane 404 to a rejected request', async () => {
    await configureSigning()
    capture([], () =>
      Response.json({ error: { code: 'MARKETPLACE_INSTALLATION_NOT_FOUND' } }, { status: 404 })
    )
    const failure = await proxyMarketplaceUninstall(
      { installationId, userId: 'user-1' },
      {},
      { resolveControlPlaneScope: async () => ({ workspaceId: homeScope }) }
    ).catch((error: unknown) => error as { code?: string; status?: number })
    expect(failure).toMatchObject({ code: 'MARKETPLACE_REQUEST_REJECTED', status: 404 })
  })

  test('reinstalls after an uninstall under the next derived idempotency key', async () => {
    await configureSigning()
    const hops: Hop[] = []
    let uninstalledGenerations = 2
    capture(hops, () =>
      uninstalledGenerations-- > 0
        ? Response.json(
            { error: { code: 'MARKETPLACE_INSTALLATION_UNINSTALLED' } },
            { status: 409 }
          )
        : Response.json({ data: { installationId: 'ins_next', state: 'installed' } })
    )
    const response = await proxyMarketplaceInstall(
      {
        canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
        idempotencyKey: 'marketplace-install-same-key',
        pluginId: 'plugin:openai-official:gmail',
        releaseId: `release:${'b'.repeat(64)}`,
        requestedHarness: 'codex',
        workspaceIdentity: { userId: 'user-1', workspaceId: 'workspace-home' },
      },
      {},
      { resolveControlPlaneScope: async () => ({ workspaceId: homeScope }) }
    )
    expect(await response.json()).toEqual({ installationId: 'ins_next', state: 'installed' })
    expect(hops.map((hop) => hop.body.idempotencyKey)).toEqual([
      'marketplace-install-same-key',
      'marketplace-install-same-key:reinstall-1',
      'marketplace-install-same-key:reinstall-2',
    ])
    // Other rejections are never retried.
    hops.length = 0
    capture(hops, () => Response.json({ error: { code: 'OTHER' } }, { status: 409 }))
    await proxyMarketplaceInstall(
      {
        canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
        idempotencyKey: 'marketplace-install-same-key',
        pluginId: 'plugin:openai-official:gmail',
        releaseId: `release:${'b'.repeat(64)}`,
        requestedHarness: 'codex',
        workspaceIdentity: { userId: 'user-1', workspaceId: 'workspace-home' },
      },
      {},
      { resolveControlPlaneScope: async () => ({ workspaceId: homeScope }) }
    ).catch(() => undefined)
    expect(hops).toHaveLength(1)
  })

  test('derived reinstall keys stay within the Control Plane key limit', () => {
    const long = `k${'x'.repeat(126)}`
    for (let generation = 1; generation < MAX_REINSTALL_GENERATIONS; generation += 1) {
      const key = reinstallIdempotencyKey(long, generation)
      expect(key.length).toBeLessThanOrEqual(128)
      expect(key).toMatch(/^[A-Za-z0-9._:-]+$/u)
    }
    expect(reinstallIdempotencyKey(long, 1)).not.toBe(reinstallIdempotencyKey(long, 2))
    expect(reinstallIdempotencyKey('key-0000000000000000', 0)).toBe('key-0000000000000000')
  })
})

describe('marketplace catalog installation paging', () => {
  test('forwards the caller cursor and limit as catalog read parameters', async () => {
    await configureSigning()
    const requests: Record<string, unknown>[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ data: { ok: true } })
    }

    await proxyMarketplaceCatalog({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)
    await proxyMarketplaceCatalog(
      { cursor: 'cur_bmV4dC1wYWdl', limit: 25, userId: 'user-1', workspaceId: 'workspace-1' },
      {},
      mapped
    )

    // Unpaged reads send neither field, so the Control Plane default applies.
    expect(requests[0]?.parameters).toEqual({
      workspaceIdentity: { userId: 'user-1', workspaceId: SCOPE },
    })
    expect(requests[1]?.parameters).toEqual({
      cursor: 'cur_bmV4dC1wYWdl',
      limit: 25,
      workspaceIdentity: { userId: 'user-1', workspaceId: SCOPE },
    })
  })

  test('accepts only Control Plane cursors and limits from 1 to 100', () => {
    expect(marketplaceInstallationsPage({ workspaceId: 'w' })).toEqual({})
    expect(marketplaceInstallationsPage({ cursor: 'cur_abcd', limit: 100 })).toEqual({
      cursor: 'cur_abcd',
      limit: 100,
    })
    for (const invalid of [
      { limit: 0 },
      { limit: 101 },
      { limit: 2.5 },
      { limit: '2' },
      { cursor: 'cur_!' },
      { cursor: 'cur_abc' },
      { cursor: `cur_${'a'.repeat(509)}` },
      { cursor: 7 },
    ])
      expect(marketplaceInstallationsPage(invalid)).toBeNull()
  })
})

// Pins the code, message, status and upstream code of each read-path failure before the hop moves
// onto typed Effect failures (adea#286 slice 10). The Promise facades keep these exact answers.
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected the read to fail')
    },
    (error: unknown) => error as Record<string, unknown>
  )
const readCatalog = () =>
  proxyMarketplaceCatalog({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)

describe('marketplace read failures keep their code, message and status', () => {
  test('a missing origin is CONTROL_PLANE_UNAVAILABLE 503 "not configured"', async () => {
    await configureSigning()
    delete process.env.CONTROL_PLANE_ORIGIN
    expect(await failureOf(readCatalog())).toMatchObject({
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Control Plane is not configured',
      status: 503,
    })
  })

  test('a private origin streams through the CONTROL_PLANE_API binding, and only with it', async () => {
    await configureSigning()
    const previousNodeEnv = process.env.NODE_ENV
    process.env.CONTROL_PLANE_ORIGIN = 'http://control-plane.railway.internal:8080'
    process.env.NODE_ENV = 'production'
    let publicCalls = 0
    globalThis.fetch = (async () => {
      publicCalls += 1
      return Response.json({ data: [] })
    }) as typeof fetch
    try {
      captureWorkerBindings(undefined)
      expect(await failureOf(readCatalog())).toMatchObject({
        code: 'CONTROL_PLANE_UNAVAILABLE',
        message: 'Control Plane is not configured',
        status: 503,
      })

      const sent: string[] = []
      const envelope = '{"data":{"catalogId":"catalog-1"},"meta":{}}'
      captureWorkerBindings({
        CONTROL_PLANE_API: {
          async fetch(this: unknown, input: RequestInfo | URL) {
            if (this === undefined) throw new TypeError('Illegal invocation')
            sent.push(String(input))
            return new Response(envelope, { headers: { 'content-type': 'application/json' } })
          },
        },
      })
      const response = await readCatalog()
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(envelope)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toStartWith('http://control-plane.railway.internal:8080/')
      expect(publicCalls).toBe(0)
    } finally {
      captureWorkerBindings(undefined)
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
    }
  })

  test('an upstream 5xx is CONTROL_PLANE_UNAVAILABLE 503 and carries no upstream code', async () => {
    await configureSigning()
    globalThis.fetch = (async () =>
      Response.json({ error: { code: 'INTERNAL' } }, { status: 500 })) as typeof fetch
    const failure = await failureOf(readCatalog())
    expect(failure).toMatchObject({
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Control Plane is unavailable',
      status: 503,
    })
    expect(failure.upstreamCode).toBeUndefined()
  })

  test('an upstream 4xx keeps its status and its well-formed upstream code', async () => {
    await configureSigning()
    globalThis.fetch = (async () =>
      Response.json({ error: { code: 'BAD_THING' } }, { status: 422 })) as typeof fetch
    expect(await failureOf(readCatalog())).toMatchObject({
      code: 'MARKETPLACE_REQUEST_REJECTED',
      message: 'Control Plane rejected the marketplace request',
      status: 422,
      upstreamCode: 'BAD_THING',
    })
  })

  test('an upstream 4xx with a malformed code drops the upstream code', async () => {
    await configureSigning()
    globalThis.fetch = (async () =>
      Response.json({ error: { code: 'not valid' } }, { status: 409 })) as typeof fetch
    const failure = await failureOf(readCatalog())
    expect(failure).toMatchObject({ code: 'MARKETPLACE_REQUEST_REJECTED', status: 409 })
    expect(failure.upstreamCode).toBeUndefined()
  })

  test('an answer without a data envelope is CONTROL_PLANE_UNAVAILABLE "invalid response"', async () => {
    await configureSigning()
    globalThis.fetch = (async () => Response.json({ nope: true })) as typeof fetch
    expect(
      await failureOf(
        proxyMarketplaceInstallations({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)
      )
    ).toMatchObject({
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Control Plane returned an invalid response',
      status: 503,
    })
  })

  test('a network failure is CONTROL_PLANE_UNAVAILABLE 503', async () => {
    await configureSigning()
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    expect(await failureOf(readCatalog())).toMatchObject({
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Control Plane is unavailable',
      status: 503,
    })
  })

  test('an installations read keeps an upstream 404 as a rejected request', async () => {
    await configureSigning()
    globalThis.fetch = (async () =>
      Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })) as typeof fetch
    expect(
      await failureOf(
        proxyMarketplaceInstallations({ userId: 'user-1', workspaceId: 'workspace-1' }, {}, mapped)
      )
    ).toMatchObject({
      code: 'MARKETPLACE_REQUEST_REJECTED',
      status: 404,
      upstreamCode: 'NOT_FOUND',
    })
  })
})
