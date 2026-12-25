import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
// Pins the status, headers and JSON body (success and each error path) of the runtime-node routes
// before the runtime-node, relay and lead-turn family moves onto the Effect request boundary
// (adea#286). The DB store calls, the principal and authorization seams, the proof check and the
// connections read are replaced; the route modules, the request scope, the desktop guard and the
// response helpers are the real ones.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'
import type { AgentHqDatabase } from '@adea-ai/db'
import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const NODE_ID = '00000000-0000-4000-8000-0000000000bb'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const SIGNING_KEY = 'A'.repeat(43)
const ENCRYPTION_KEY = 'B'.repeat(43)
const SIGNATURE = 'A'.repeat(86)
const CURRENT_KEY = 'C'.repeat(42) + 'A'
const APPROVAL_SIGNATURE = `Q${'A'.repeat(85)}`
const NODE = {
  controlPlaneRuntimeNodeRefId: 'cp-node-1',
  displayName: 'Desk',
  id: NODE_ID,
  kind: 'local_device',
  keys: [{ publicKey: SIGNING_KEY, retiredAt: null, role: 'signing' }],
  pairedAt: '2031-01-01T00:00:00.000Z',
  pairingState: 'paired',
}
const CHALLENGE = { consumedAt: null, id: 'challenge-1', nonce: 'nonce-1' }

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports them,
// and a mock that leaves them out fails that file's link step. The real module does not load under bun.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

// The seams below are process-wide once mocked, so every replacement hands the call to the real
// module unless this file's tests are running. Other test files in the same run see the real code.
let pinning = false
const callActual = (source: object, name: string, args: unknown[]) =>
  (source as Record<string, (...values: unknown[]) => unknown>)[name]!(...args)

type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: string | null = null

const record = (name: string, args: unknown[]) => calls.push({ args, name })
const failing = (name: string) => {
  if (failures.has(name)) throw failures.get(name)
}

const actualDb = await import('@adea-ai/db')
const realDb = { ...actualDb }
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  activeRuntimeNodeSigningKey: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'activeRuntimeNodeSigningKey', args)
    record('activeRuntimeNodeSigningKey', args)
    failing('activeKey')
    return { fingerprint: 'current-fingerprint', publicKey: CURRENT_KEY }
  },
  controlPlaneScopeIds: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'controlPlaneScopeIds', args)
    record('controlPlaneScopeIds', args)
    failing('scope')
    return { workspaceId: 'cp-workspace-1' }
  },
  createRuntimeNodeChallenge: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'createRuntimeNodeChallenge', args)
    record('createRuntimeNodeChallenge', args)
    failing('createChallenge')
    return { id: 'challenge-new', nonce: 'nonce-new' }
  },
  findRuntimeNodeChallenge: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'findRuntimeNodeChallenge', args)
    record('findRuntimeNodeChallenge', args)
    failing('findChallenge')
    return CHALLENGE
  },
  listRuntimeNodesForUser: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'listRuntimeNodesForUser', args)
    record('listRuntimeNodesForUser', args)
    failing('listNodes')
    return failures.has('withForgotten')
      ? [NODE, { ...NODE, id: 'forgotten-node', forgottenAt: '2031-01-02T00:00:00.000Z' }]
      : [NODE]
  },
  forgetRuntimeNode: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'forgetRuntimeNode', args)
    record('forgetRuntimeNode', args)
    failing('forget')
    return {
      node: { ...NODE, pairingState: 'revoked' },
      revoked: !failures.has('alreadyRevoked'),
    }
  },
  readRuntimeNode: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'readRuntimeNode', args)
    record('readRuntimeNode', args)
    failing('readNode')
    return failures.has('revokedNode') ? { ...NODE, pairingState: 'revoked' } : NODE
  },
  recordRuntimeNodeProof: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'recordRuntimeNodeProof', args)
    record('recordRuntimeNodeProof', args)
    failing('recordProof')
    return { id: 'proof-1' }
  },
  registerRuntimeNode: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'registerRuntimeNode', args)
    record('registerRuntimeNode', args)
    failing('registerNode')
    return NODE
  },
  renameRuntimeNode: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'renameRuntimeNode', args)
    record('renameRuntimeNode', args)
    failing('rename')
    return { ...NODE, displayName: 'Laptop' }
  },
  revokeRuntimeNode: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'revokeRuntimeNode', args)
    record('revokeRuntimeNode', args)
    failing('revoke')
    return { ...NODE, pairingState: 'revoked' }
  },
  rotateRuntimeNodeKeys: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'rotateRuntimeNodeKeys', args)
    record('rotateRuntimeNodeKeys', args)
    failing('rotate')
    return NODE
  },
}))

// Registered before the database module loads: that import reaches the control plane port, which binds the discovery read when it loads.
const actualDiscovery = await import('../src/server/control-plane-discovery')
const realDiscovery = { ...actualDiscovery }
mock.module('../src/server/control-plane-discovery', () => ({
  ...actualDiscovery,
  listNodeRuntimeConnectionsEffect: (...args: unknown[]) =>
    Effect.suspend(() => {
      if (!pinning)
        return callActual(
          realDiscovery,
          'listNodeRuntimeConnectionsEffect',
          args
        ) as Effect.Effect<unknown>
      return Effect.sync(() => {
        record('listNodeRuntimeConnections', args)
        failing('connections')
        return { connections: [{ state: 'connected' }], nextCursor: null }
      })
    }),
  listNodeRuntimeConnections: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDiscovery, 'listNodeRuntimeConnections', args)
    record('listNodeRuntimeConnections', args)
    failing('connections')
    return { connections: [{ state: 'connected' }], nextCursor: null }
  },
}))

const actualDatabase = await import('../src/server/database')
const realDatabase = { ...actualDatabase }
const DATABASE = { label: 'application-database' }
const mockApplicationDatabase = (...args: unknown[]) => {
  if (!pinning) return callActual(realDatabase, 'applicationDatabase', args)
  record('applicationDatabase', [])
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    pinning
      ? Effect.provide(
          program,
          requestDatabaseLayer(mockApplicationDatabase as unknown as () => AgentHqDatabase)
        )
      : callActual(realDatabase, 'provideRequestDatabase', [program]),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
const realPrincipal = { ...actualPrincipal }
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (...args: unknown[]) => {
      if (!pinning) return callActual(realPrincipal, 'resolveWorkspacePrincipal', args)
      record('resolveWorkspacePrincipal', [])
      if (principalMode === 'outage') throw new Error('session store down')
      if (principalMode === 'none') return null
      return {
        clearTemporaryCredential: false,
        principal: PRINCIPAL,
        sessionRotated: false,
        temporary: false,
      }
    },
  }))
)

const actualAuthorization = await import('../src/server/workspace-authorization')
const realAuthorization = { ...actualAuthorization }
mock.module(
  '../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    ...actualAuthorization,
    authorizeWorkspace: async (...args: unknown[]) => {
      if (!pinning) return callActual(realAuthorization, 'authorizeWorkspace', args)
      const [, permission, workspaceId] = args as [unknown, string, string]
      record('authorizeWorkspace', [permission, workspaceId])
      return { allowed: !failures.has('authorize') }
    },
  }))
)

const actualProof = await import('../src/server/runtime-node-proof')
const realProof = { ...actualProof }
mock.module('../src/server/runtime-node-proof', () => ({
  ...actualProof,
  verifyRuntimeNodeProof: async (...args: unknown[]) => {
    if (!pinning) return callActual(realProof, 'verifyRuntimeNodeProof', args)
    record('verifyRuntimeNodeProof', args)
    if (failures.has('verify')) return false
    const { purpose } = args[0] as { purpose: string }
    return !(purpose === 'rotate_approval' && failures.has('approval'))
  },
}))

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const indexRoute = await load(`${base}/runtime-nodes/index`)
const pairRoute = await load(`${base}/runtime-nodes/pair`)
const challengesRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/challenges`)
const connectionsRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/connections`)
const proofRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/proof`)
const renameRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/rename`)
const revokeRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/revoke`)
const forgetRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/forget`)
const rotateRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/rotate`)

type Options = {
  authz?: 'allow' | 'deny'
  body?: string | unknown
  desktop?: boolean
  fail?: Record<string, unknown>
  origin?: string
  principal?: 'user' | 'none' | 'outage'
  search?: string
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers()
  // Each request carries its own failures: a flag from an earlier request in the same test is gone.
  failures.clear()
  principalMode = options.principal ?? 'user'
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  if (options.authz === 'deny') failures.set('authorize', 'deny')
  for (const [name, error] of Object.entries(options.fail ?? {})) failures.set(name, error)
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}${options.search ?? ''}`, {
    body,
    headers,
    method,
  })
}

async function snapshot(response: Response) {
  return {
    body: await response.json().catch(() => null),
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
    setCookie: response.headers.get('set-cookie'),
    status: response.status,
  }
}

const runtimeNodesPath = `/api/v1/workspaces/${WORKSPACE_ID}/runtime-nodes`
const nodePath = `${runtimeNodesPath}/${NODE_ID}`
const params = { workspaceId: WORKSPACE_ID }
const nodeParams = { runtimeNodeId: NODE_ID, workspaceId: WORKSPACE_ID }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const refusal = (code: string, message: string) => ({ code, message })

const pairBody = {
  challengeId: 'challenge-1',
  displayName: 'Desk',
  keys: [
    { algorithm: 'ed25519', publicKey: SIGNING_KEY, role: 'signing' },
    { algorithm: 'x25519', publicKey: ENCRYPTION_KEY, role: 'command_encryption' },
  ],
  kind: 'local_device',
  platform: 'darwin',
  signature: SIGNATURE,
  softwareVersion: '0.113.0',
}
const rotateBody = {
  challengeId: 'challenge-1',
  currentKeySignature: APPROVAL_SIGNATURE,
  keys: pairBody.keys,
  signature: SIGNATURE,
}
const proofBody = { challengeId: 'challenge-1', signature: SIGNATURE }

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = null
})

beforeAll(() => {
  pinning = true
})
afterAll(() => {
  pinning = false
})

const names = () => calls.map((call) => call.name)

describe('runtime-nodes index', () => {
  test('lists the workspace nodes with private no-store caching', async () => {
    const response = await indexRoute.GET!({ request: send('GET', runtimeNodesPath), params })
    expect(await snapshot(response)).toEqual({
      body: { nodes: [NODE] },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'runtime.invoke',
      WORKSPACE_ID,
    ])
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await indexRoute.GET!({
      request: send('GET', runtimeNodesPath, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 403 })
    expect(names()).not.toContain('resolveWorkspacePrincipal')
  })

  test('answers 401 without a principal, and 404 when runtime.invoke is denied', async () => {
    const none = await indexRoute.GET!({
      request: send('GET', runtimeNodesPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(none)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await indexRoute.GET!({
      request: send('GET', runtimeNodesPath, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('listRuntimeNodesForUser')
  })

  test('answers a RuntimeNodeError with 409 and its code, and any other failure with 404', async () => {
    const refused = await indexRoute.GET!({
      request: send('GET', runtimeNodesPath, {
        fail: { listNodes: new actualDb.RuntimeNodeError('conflict', 'Node list changed') },
      }),
      params,
    })
    expect(await snapshot(refused)).toEqual({
      body: refusal('conflict', 'Node list changed'),
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 409,
    })
    const other = await indexRoute.GET!({
      request: send('GET', runtimeNodesPath, { fail: { listNodes: new Error('db down') } }),
      params,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('rethrows a principal outage as a defect', async () => {
    await expect(
      indexRoute.GET!({ request: send('GET', runtimeNodesPath, { principal: 'outage' }), params })
    ).rejects.toThrow('session store down')
  })

  test('opens a pairing challenge for the signed-in session', async () => {
    const response = await indexRoute.POST!({
      request: send('POST', runtimeNodesPath, { body: { kind: 'local_device' } }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { challenge: { id: 'challenge-new', nonce: 'nonce-new' }, node: null },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    const created = calls.find((call) => call.name === 'createRuntimeNodeChallenge')
    expect(created?.args[1]).toMatchObject({
      createdByUserId: 'user-1',
      kind: 'local_device',
      purpose: 'pair',
      workspaceId: WORKSPACE_ID,
    })
  })

  test('answers 400 for an unreadable or unknown challenge request, writing nothing', async () => {
    const notJson = await indexRoute.POST!({
      request: send('POST', runtimeNodesPath, { body: '{not json' }),
      params,
    })
    expect(await snapshot(notJson)).toMatchObject({ body: invalid, status: 400 })
    const unknownKind = await indexRoute.POST!({
      request: send('POST', runtimeNodesPath, { body: { kind: 'server' } }),
      params,
    })
    expect(await snapshot(unknownKind)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('createRuntimeNodeChallenge')
  })

  test('answers a RuntimeNodeError from the challenge store with 409', async () => {
    const response = await indexRoute.POST!({
      request: send('POST', runtimeNodesPath, {
        body: { kind: 'local_device' },
        fail: { createChallenge: new actualDb.RuntimeNodeError('invalid', 'No challenge') },
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: refusal('invalid', 'No challenge'),
      status: 409,
    })
  })
})

describe('runtime-nodes pair', () => {
  test('registers a node and answers its pi host settings', async () => {
    const response = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, { body: pairBody }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: {
        node: NODE,
        piHost: {
          assertionIssuer: 'https://runtime-nodes.adea.invalid/cp-node-1',
          controlPlaneWorkspaceId: 'cp-workspace-1',
          relay: {
            primaryDeviceId: 'cp-node-1',
            principalId: 'user:user-1',
            primarySigningPublicKey: SIGNING_KEY,
          },
        },
      },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    // The request's client opens for each authority step (RequestDatabase, round 5); the store
    // calls follow the permission check.
    expect(names()).toEqual([
      'applicationDatabase',
      'resolveWorkspacePrincipal',
      'applicationDatabase',
      'authorizeWorkspace',
      'applicationDatabase',
      'findRuntimeNodeChallenge',
      'verifyRuntimeNodeProof',
      'registerRuntimeNode',
      'controlPlaneScopeIds',
      'listRuntimeNodesForUser',
    ])
  })

  test('answers 426 update_required before touching the challenge for an old build', async () => {
    const response = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, {
        body: { ...pairBody, softwareVersion: '0.112.9' },
      }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: {
        code: 'update_required',
        message: 'This machine runs ADEA 0.112.9. Update to 0.113.0 or newer to connect it.',
        minimumVersion: '0.113.0',
      },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 426,
    })
    expect(names()).not.toContain('findRuntimeNodeChallenge')
  })

  test('answers 400 for an invalid body, 404 for an unknown challenge, and 400 for a bad proof', async () => {
    const invalidBody = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, { body: { kind: 'local_device' } }),
      params,
    })
    expect(await snapshot(invalidBody)).toMatchObject({ body: invalid, status: 400 })

    const unknown = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, {
        body: pairBody,
        fail: { findChallenge: new Error('missing') },
      }),
      params,
    })
    expect(await snapshot(unknown)).toMatchObject({ body: unavailable, status: 404 })

    const badProof = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, { body: pairBody, fail: { verify: true } }),
      params,
    })
    expect(await snapshot(badProof)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('registerRuntimeNode')
  })

  test('answers 403 for an unauthorized RuntimeNodeError and 404 for any other failure', async () => {
    const forbidden = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, {
        body: pairBody,
        fail: { registerNode: new actualDb.RuntimeNodeError('unauthorized', 'Not allowed') },
      }),
      params,
    })
    expect(await snapshot(forbidden)).toMatchObject({
      body: refusal('unauthorized', 'Not allowed'),
      status: 403,
    })
    const other = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, {
        body: pairBody,
        fail: { registerNode: new Error('db down') },
      }),
      params,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('runtime-nodes challenges', () => {
  test('opens a rotate challenge for a paired node', async () => {
    const response = await challengesRoute.POST!({
      request: send('POST', `${nodePath}/challenges`, { body: { purpose: 'rotate' } }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { challenge: { id: 'challenge-new', nonce: 'nonce-new' }, node: null },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'createRuntimeNodeChallenge')?.args[1]).toMatchObject(
      { purpose: 'rotate', runtimeNodeId: NODE_ID, kind: 'local_device' }
    )
  })

  test('answers 400 for a purpose other than rotate or proof', async () => {
    const response = await challengesRoute.POST!({
      request: send('POST', `${nodePath}/challenges`, { body: { purpose: 'pair' } }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('readRuntimeNode')
  })

  test('answers 404 for a missing or revoked node', async () => {
    const missing = await challengesRoute.POST!({
      request: send('POST', `${nodePath}/challenges`, {
        body: { purpose: 'proof' },
        fail: { readNode: new Error('missing') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
    const revoked = await challengesRoute.POST!({
      request: send('POST', `${nodePath}/challenges`, {
        body: { purpose: 'proof' },
        fail: { revokedNode: true },
      }),
      params: nodeParams,
    })
    expect(await snapshot(revoked)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('createRuntimeNodeChallenge')
  })

  test('answers a RuntimeNodeError from the challenge store with 409', async () => {
    const response = await challengesRoute.POST!({
      request: send('POST', `${nodePath}/challenges`, {
        body: { purpose: 'proof' },
        fail: { createChallenge: new actualDb.RuntimeNodeError('conflict', 'Busy') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: refusal('conflict', 'Busy'),
      status: 409,
    })
  })
})

describe('runtime-nodes connections', () => {
  test('answers the node connections with private no-store caching', async () => {
    const response = await connectionsRoute.GET!({
      request: send('GET', `${nodePath}/connections`),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { connections: [{ state: 'connected' }], nextCursor: null },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('answers 400 for a query other than cursor, 404 for a bad node id, and 404 when denied', async () => {
    const query = await connectionsRoute.GET!({
      request: send('GET', `${nodePath}/connections`, { search: '?limit=5' }),
      params: nodeParams,
    })
    expect(await snapshot(query)).toMatchObject({ body: invalid, status: 400 })
    const badId = await connectionsRoute.GET!({
      request: send('GET', `${runtimeNodesPath}/not-a-uuid/connections`),
      params: { runtimeNodeId: 'not-a-uuid', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badId)).toMatchObject({ body: unavailable, status: 404 })
    const denied = await connectionsRoute.GET!({
      request: send('GET', `${nodePath}/connections`, { authz: 'deny' }),
      params: nodeParams,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('listNodeRuntimeConnections')
  })

  test('answers 404 when the connections read fails', async () => {
    const response = await connectionsRoute.GET!({
      request: send('GET', `${nodePath}/connections`, { fail: { connections: new Error('down') } }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('runtime-nodes proof', () => {
  test('records a verified liveness proof', async () => {
    const response = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, { body: proofBody }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { proof: { id: 'proof-1' } },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'verifyRuntimeNodeProof')?.args[0]).toMatchObject({
      purpose: 'proof',
      publicKey: CURRENT_KEY,
      runtimeNodeId: NODE_ID,
    })
  })

  test('answers 400 for an invalid body, 404 for an unknown challenge or key, and 400 for a bad proof', async () => {
    const invalidBody = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, { body: { challengeId: 'c' } }),
      params: nodeParams,
    })
    expect(await snapshot(invalidBody)).toMatchObject({ body: invalid, status: 400 })
    const unknown = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, {
        body: proofBody,
        fail: { findChallenge: new Error('missing') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(unknown)).toMatchObject({ body: unavailable, status: 404 })
    const noKey = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, {
        body: proofBody,
        fail: { activeKey: new Error('no key') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(noKey)).toMatchObject({ body: unavailable, status: 404 })
    const badProof = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, { body: proofBody, fail: { verify: true } }),
      params: nodeParams,
    })
    expect(await snapshot(badProof)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('recordRuntimeNodeProof')
  })

  test('answers 404 for a RuntimeNodeError not_found and 409 for any other RuntimeNodeError', async () => {
    const notFound = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, {
        body: proofBody,
        fail: { recordProof: new actualDb.RuntimeNodeError('not_found', 'Gone') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(notFound)).toMatchObject({
      body: refusal('not_found', 'Gone'),
      status: 404,
    })
    const conflict = await proofRoute.POST!({
      request: send('POST', `${nodePath}/proof`, {
        body: proofBody,
        fail: { recordProof: new actualDb.RuntimeNodeError('challenge_used', 'Used') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(conflict)).toMatchObject({
      body: refusal('challenge_used', 'Used'),
      status: 409,
    })
  })
})

describe('runtime-nodes rename', () => {
  test('renames the node for the signed-in member', async () => {
    const response = await renameRoute.POST!({
      request: send('POST', `${nodePath}/rename`, { body: { displayName: 'Laptop' } }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { node: { ...NODE, displayName: 'Laptop' } },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'renameRuntimeNode')?.args[1]).toEqual({
      actorUserId: 'user-1',
      displayName: 'Laptop',
      runtimeNodeId: NODE_ID,
      workspaceId: WORKSPACE_ID,
    })
  })

  test('answers 400 for an empty name and 404 for a RuntimeNodeError not_found', async () => {
    const invalidName = await renameRoute.POST!({
      request: send('POST', `${nodePath}/rename`, { body: { displayName: '   ' } }),
      params: nodeParams,
    })
    expect(await snapshot(invalidName)).toMatchObject({ body: invalid, status: 400 })
    const notFound = await renameRoute.POST!({
      request: send('POST', `${nodePath}/rename`, {
        body: { displayName: 'Laptop' },
        fail: { rename: new actualDb.RuntimeNodeError('not_found', 'Gone') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(notFound)).toMatchObject({
      body: refusal('not_found', 'Gone'),
      status: 404,
    })
    const other = await renameRoute.POST!({
      request: send('POST', `${nodePath}/rename`, {
        body: { displayName: 'Laptop' },
        fail: { rename: new Error('db down') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('runtime-nodes revoke', () => {
  test('revokes the node with the member as actor', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', `${nodePath}/revoke`, { body: { reason: 'lost' } }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { node: { ...NODE, pairingState: 'revoked' } },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('answers 400 for a missing reason and maps RuntimeNodeError codes to their status', async () => {
    const invalidReason = await revokeRoute.POST!({
      request: send('POST', `${nodePath}/revoke`, { body: {} }),
      params: nodeParams,
    })
    expect(await snapshot(invalidReason)).toMatchObject({ body: invalid, status: 400 })
    const notFound = await revokeRoute.POST!({
      request: send('POST', `${nodePath}/revoke`, {
        body: { reason: 'lost' },
        fail: { revoke: new actualDb.RuntimeNodeError('not_found', 'Gone') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(notFound)).toMatchObject({
      body: refusal('not_found', 'Gone'),
      status: 404,
    })
    const forbidden = await revokeRoute.POST!({
      request: send('POST', `${nodePath}/revoke`, {
        body: { reason: 'lost' },
        fail: { revoke: new actualDb.RuntimeNodeError('unauthorized', 'No') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(forbidden)).toMatchObject({
      body: refusal('unauthorized', 'No'),
      status: 403,
    })
    const conflict = await revokeRoute.POST!({
      request: send('POST', `${nodePath}/revoke`, {
        body: { reason: 'lost' },
        fail: { revoke: new actualDb.RuntimeNodeError('conflict', 'Busy') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(conflict)).toMatchObject({
      body: refusal('conflict', 'Busy'),
      status: 409,
    })
    const other = await revokeRoute.POST!({
      request: send('POST', `${nodePath}/revoke`, {
        body: { reason: 'lost' },
        fail: { revoke: new Error('db down') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('runtime-nodes forget', () => {
  test('forgets the node with the member as actor, revoking it in the same step', async () => {
    const response = await forgetRoute.POST!({
      request: send('POST', `${nodePath}/forget`, { body: {} }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { node: { ...NODE, pairingState: 'revoked' }, revoked: true },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'runtime.invoke',
      WORKSPACE_ID,
    ])
    expect(calls.find((call) => call.name === 'forgetRuntimeNode')?.args[1]).toEqual({
      actorUserId: PRINCIPAL.userId,
      runtimeNodeId: NODE_ID,
      workspaceId: WORKSPACE_ID,
    })
  })

  test('maps RuntimeNodeError codes to their status and refuses a denied caller first', async () => {
    const notFound = await forgetRoute.POST!({
      request: send('POST', `${nodePath}/forget`, {
        body: {},
        fail: { forget: new actualDb.RuntimeNodeError('not_found', 'Gone') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(notFound)).toMatchObject({
      body: refusal('not_found', 'Gone'),
      status: 404,
    })
    const other = await forgetRoute.POST!({
      request: send('POST', `${nodePath}/forget`, {
        body: {},
        fail: { forget: new Error('down') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 404 })
    calls.length = 0
    const denied = await forgetRoute.POST!({
      request: send('POST', `${nodePath}/forget`, { body: {}, authz: 'deny' }),
      params: nodeParams,
    })
    expect(denied.status).toBe(404)
    expect(calls.map((call) => call.name)).not.toContain('forgetRuntimeNode')
  })
})

describe('runtime-nodes machines', () => {
  test('the list leaves forgotten nodes out', async () => {
    const response = await indexRoute.GET!({
      request: send('GET', runtimeNodesPath, { fail: { withForgotten: true } }),
      params,
    })
    expect(((await response.json()) as { nodes: unknown[] }).nodes).toEqual([NODE])
  })

  test('pairing passes the host id on, and refuses one that is not a digest', async () => {
    const hostId = 'e'.repeat(64)
    const paired = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, { body: { ...pairBody, hostId } }),
      params,
    })
    expect(paired.status).toBe(200)
    const registered = calls.findLast((call) => call.name === 'registerRuntimeNode')
    expect(registered?.args[1]).toMatchObject({ hostId })
    const refused = await pairRoute.POST!({
      request: send('POST', `${runtimeNodesPath}/pair`, {
        body: { ...pairBody, hostId: '/etc/machine-id' },
      }),
      params,
    })
    expect(refused.status).toBe(400)
  })
})

describe('runtime-nodes rotate', () => {
  test('rotates the keys after the replacement key proves itself', async () => {
    const response = await rotateRoute.POST!({
      request: send('POST', `${nodePath}/rotate`, { body: rotateBody }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { node: NODE },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    const proofs = calls.filter((call) => call.name === 'verifyRuntimeNodeProof')
    expect(proofs.map((call) => call.args[0])).toMatchObject([
      { purpose: 'rotate', publicKey: SIGNING_KEY, signature: SIGNATURE },
      {
        purpose: 'rotate_approval',
        publicKey: CURRENT_KEY,
        replacementFingerprints: {
          commandEncryption: actualDb.fingerprintOf(ENCRYPTION_KEY),
          signing: actualDb.fingerprintOf(SIGNING_KEY),
        },
        signature: APPROVAL_SIGNATURE,
      },
    ])
    expect(calls.find((call) => call.name === 'rotateRuntimeNodeKeys')?.args[1]).toMatchObject({
      approvedByFingerprint: 'current-fingerprint',
    })
  })

  test("refuses a rotation the node's current key did not approve", async () => {
    const { currentKeySignature: _, ...unapproved } = rotateBody
    for (const options of [{ body: unapproved }, { body: rotateBody, fail: { approval: true } }]) {
      const response = await rotateRoute.POST!({
        request: send('POST', `${nodePath}/rotate`, options),
        params: nodeParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    expect(names()).not.toContain('rotateRuntimeNodeKeys')
  })

  test('answers 400 for an invalid body or a rejected proof, 404 for an unknown challenge', async () => {
    const invalidBody = await rotateRoute.POST!({
      request: send('POST', `${nodePath}/rotate`, { body: { challengeId: 'c' } }),
      params: nodeParams,
    })
    expect(await snapshot(invalidBody)).toMatchObject({ body: invalid, status: 400 })
    const unknown = await rotateRoute.POST!({
      request: send('POST', `${nodePath}/rotate`, {
        body: rotateBody,
        fail: { findChallenge: new Error('missing') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(unknown)).toMatchObject({ body: unavailable, status: 404 })
    const badProof = await rotateRoute.POST!({
      request: send('POST', `${nodePath}/rotate`, { body: rotateBody, fail: { verify: true } }),
      params: nodeParams,
    })
    expect(await snapshot(badProof)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('rotateRuntimeNodeKeys')
  })

  test('answers a RuntimeNodeError from the rotation with its status', async () => {
    const response = await rotateRoute.POST!({
      request: send('POST', `${nodePath}/rotate`, {
        body: rotateBody,
        fail: { rotate: new actualDb.RuntimeNodeError('key_mismatch', 'Mismatch') },
      }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: refusal('key_mismatch', 'Mismatch'),
      status: 409,
    })
  })
})

describe('runtime-nodes boundary', () => {
  test('every route answers 403 from the desktop origin guard before resolving the principal', async () => {
    const guarded = { desktop: true, origin: 'https://evil.test' }
    const responses = await Promise.all([
      indexRoute.POST!({
        request: send('POST', runtimeNodesPath, { ...guarded, body: {} }),
        params,
      }),
      pairRoute.POST!({
        request: send('POST', `${runtimeNodesPath}/pair`, { ...guarded, body: pairBody }),
        params,
      }),
      challengesRoute.POST!({
        request: send('POST', `${nodePath}/challenges`, {
          ...guarded,
          body: { purpose: 'rotate' },
        }),
        params: nodeParams,
      }),
      proofRoute.POST!({
        request: send('POST', `${nodePath}/proof`, { ...guarded, body: proofBody }),
        params: nodeParams,
      }),
      renameRoute.POST!({
        request: send('POST', `${nodePath}/rename`, { ...guarded, body: { displayName: 'x' } }),
        params: nodeParams,
      }),
      revokeRoute.POST!({
        request: send('POST', `${nodePath}/revoke`, { ...guarded, body: { reason: 'x' } }),
        params: nodeParams,
      }),
      rotateRoute.POST!({
        request: send('POST', `${nodePath}/rotate`, { ...guarded, body: rotateBody }),
        params: nodeParams,
      }),
      connectionsRoute.GET!({
        request: send('GET', `${nodePath}/connections`, guarded),
        params: nodeParams,
      }),
    ])
    for (const response of responses) {
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual(unavailable)
    }
    expect(names()).not.toContain('resolveWorkspacePrincipal')
    expect(names()).not.toContain('applicationDatabase')
  })

  test('an unauthorized caller is refused after the permission check and before any scope or store call', async () => {
    // admitWorkspaceRoute runs guard, principal, then permission. Scope ids and the database are
    // resolved only after it, so a denied caller records exactly those two steps and nothing else.
    const denied = { authz: 'deny' as const }
    const cases: Array<[string, () => Promise<Response>]> = [
      [
        'index GET',
        () => indexRoute.GET!({ request: send('GET', runtimeNodesPath, denied), params }),
      ],
      [
        'index POST',
        () =>
          indexRoute.POST!({
            request: send('POST', runtimeNodesPath, { ...denied, body: {} }),
            params,
          }),
      ],
      [
        'pair',
        () =>
          pairRoute.POST!({
            request: send('POST', `${runtimeNodesPath}/pair`, { ...denied, body: pairBody }),
            params,
          }),
      ],
      [
        'challenges',
        () =>
          challengesRoute.POST!({
            request: send('POST', `${nodePath}/challenges`, {
              ...denied,
              body: { purpose: 'rotate' },
            }),
            params: nodeParams,
          }),
      ],
      [
        'proof',
        () =>
          proofRoute.POST!({
            request: send('POST', `${nodePath}/proof`, { ...denied, body: proofBody }),
            params: nodeParams,
          }),
      ],
      [
        'rename',
        () =>
          renameRoute.POST!({
            request: send('POST', `${nodePath}/rename`, {
              ...denied,
              body: { displayName: 'x' },
            }),
            params: nodeParams,
          }),
      ],
      [
        'revoke',
        () =>
          revokeRoute.POST!({
            request: send('POST', `${nodePath}/revoke`, { ...denied, body: { reason: 'x' } }),
            params: nodeParams,
          }),
      ],
      [
        'rotate',
        () =>
          rotateRoute.POST!({
            request: send('POST', `${nodePath}/rotate`, { ...denied, body: rotateBody }),
            params: nodeParams,
          }),
      ],
      [
        'connections',
        () =>
          connectionsRoute.GET!({
            request: send('GET', `${nodePath}/connections`, denied),
            params: nodeParams,
          }),
      ],
    ]
    for (const [name, call] of cases) {
      calls.length = 0
      const response = await call()
      expect({ name, status: response.status, body: await response.json() }).toEqual({
        name,
        status: 404,
        body: unavailable,
      })
      // The client opens for the principal and the authorization steps; no store call follows. The
      // routes about a member's own machines check `workspace.read` too, for a member admitted to a
      // group (#388), and stop there when it is denied.
      const ownMachines = ['index GET', 'index POST', 'pair'].includes(name)
      expect({ name, calls: names() }).toEqual({
        name,
        calls: [
          'applicationDatabase',
          'resolveWorkspacePrincipal',
          'applicationDatabase',
          'authorizeWorkspace',
          ...(ownMachines ? ['applicationDatabase', 'authorizeWorkspace'] : []),
        ],
      })
    }
  })
})
