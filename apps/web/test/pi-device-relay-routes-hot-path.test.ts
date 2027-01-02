// Hot-path bounds for the Pi device relay routes: repeated keyring polls parse each unchanged
// keyring text once, batch revision reads reuse the parse cache, cached desktop access opens one
// lazy database client, readable-names skips the approver presence round trip it discards,
// session-approval creation parses the relay body once, unique conversations reuse their derived
// session reference, and error paths still refuse before touching the relay.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'
import type { AgentHqDatabase } from '@adea-ai/db'
import { SEALED_NAMES_MINIMUM_SOFTWARE_VERSION } from '@adea-ai/types/pi-device-relay'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_ID = '00000000-0000-4000-8000-0000000000bb'
const INTENT_ID = '00000000-0000-4000-8000-0000000000cc'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000dd'
const SESSION_ID = '00000000-0000-4000-8000-0000000000d1'
const USER_ID = 'user-hot-path'
const PRINCIPAL = { kind: 'user' as const, userId: USER_ID }
const DEVICE_ID = `rnr_${'1'.repeat(26)}`
const CREDENTIAL = `adea_tmp_${'A'.repeat(43)}`
const DESKTOP_ORIGIN = 'http://127.0.0.1:1420'
const FAKE_DATABASE = { label: 'request-database' } as unknown as AgentHqDatabase

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

let pinning = false
const callActual = (source: object, name: string, args: unknown[]) =>
  (source as Record<string, (...values: unknown[]) => unknown>)[name]!(...args)

type NodeFixture = {
  id: string
  ownerUserId: string
  controlPlaneRuntimeNodeRefId: string
  displayName: string
  pairingState: string
  forgottenAt: string | null
  pairedAt: string
  softwareVersion: string
  keys: readonly {
    publicKey: string
    retiredAt: null
    role: 'signing'
  }[]
}
const node = (
  index: number,
  options: Readonly<{ version?: string; forgotten?: boolean; pairingState?: string }> = {}
): NodeFixture => ({
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  ownerUserId: USER_ID,
  controlPlaneRuntimeNodeRefId: index === 0 ? DEVICE_ID : `rnr_${String(index).padStart(26, '0')}`,
  displayName: `Machine ${index}`,
  pairingState: options.pairingState ?? 'paired',
  forgottenAt: options.forgotten ? '2031-01-02T00:00:00.000Z' : null,
  pairedAt: `2031-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
  softwareVersion: options.version ?? '0.200.0',
  keys: [{ publicKey: 'A'.repeat(43), retiredAt: null, role: 'signing' }],
})

function trackedNodes(nodes: NodeFixture[]) {
  const counts = { filterCalls: 0, mapCalls: 0 }
  const list = new Proxy(nodes, {
    get(target, name, receiver) {
      if (name === 'filter') counts.filterCalls += 1
      if (name === 'map') counts.mapCalls += 1
      return Reflect.get(target, name, receiver)
    },
  })
  return { counts, list }
}

const state = {
  allowed: true,
  dbOpens: 0,
  desktopSessionLive: true,
  nodes: [] as NodeFixture[],
  listNodeCalls: 0,
  listNodeOptions: [] as unknown[],
  readableNames: [] as unknown[],
  listReadableCalls: 0,
  resealCalls: 0,
  notifications: [] as unknown[],
  publishCalls: [] as unknown[],
  relayPaths: [] as string[],
  keyringText: '{"revision":1}',
  publishResponse: undefined as unknown,
  sessionApprovalResponse: '',
  relayHandler: null as ((request: Request) => Promise<Response>) | null,
  product: {
    actorUserId: USER_ID,
    agentWorkspaceId: WORKSPACE_ID,
    agentId: 'agent-octy',
    channelId: CHANNEL_ID,
    conversationProjectId: 'project-1',
    inGroup: false,
    intentCreatedAt: '2031-01-01T00:00:00.000Z',
    ownPrompt: false,
    sealedPrompt: 'sealed',
    triggerMessageId: 'trigger',
    workspaceId: WORKSPACE_ID,
  },
  attested: {
    deviceId: DEVICE_ID,
    answers: new Map<string, { status: number; body: unknown }>([
      ['status', { status: 200, body: {} }],
    ]),
    evidence: new Map(),
  },
  reset() {
    state.allowed = true
    state.dbOpens = 0
    state.desktopSessionLive = true
    state.nodes = [node(0)]
    state.listNodeCalls = 0
    state.listNodeOptions = []
    state.readableNames = []
    state.listReadableCalls = 0
    state.resealCalls = 0
    state.notifications = []
    state.publishCalls = []
    state.relayPaths = []
    state.keyringText = '{"revision":1}'
    state.publishResponse = undefined
    state.sessionApprovalResponse = ''
    state.relayHandler = null
    state.product = {
      actorUserId: USER_ID,
      agentWorkspaceId: WORKSPACE_ID,
      agentId: 'agent-octy',
      channelId: CHANNEL_ID,
      conversationProjectId: 'project-1',
      inGroup: false,
      intentCreatedAt: '2031-01-01T00:00:00.000Z',
      ownPrompt: false,
      sealedPrompt: 'sealed',
      triggerMessageId: 'trigger',
      workspaceId: WORKSPACE_ID,
    }
    state.attested = {
      deviceId: DEVICE_ID,
      answers: new Map<string, { status: number; body: unknown }>([
        ['status', { status: 200, body: {} }],
      ]),
      evidence: new Map(),
    }
  },
}
state.reset()

const actualDb = await import('@adea-ai/db')
const realDb = { ...actualDb }
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  resolveTemporaryUserSession: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'resolveTemporaryUserSession', args)
    return PRINCIPAL
  },
  resolveDesktopSessionWithMembershipAndScope: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'resolveDesktopSessionWithMembershipAndScope', args)
    return state.desktopSessionLive
      ? {
          data: {
            membership: { role: 'owner', userId: USER_ID, workspaceId: WORKSPACE_ID },
            scope: { workspaceId: CP_WORKSPACE },
          },
          session: {
            email: 'person@example.test',
            userId: USER_ID,
            sessionId: SESSION_ID,
            expiresAt: Date.now() + 86_400_000,
          },
        }
      : { data: { membership: null, scope: null }, session: null }
  },
  findWorkspaceMembershipAndScope: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'findWorkspaceMembershipAndScope', args)
    return {
      membership: { role: 'owner', userId: USER_ID, workspaceId: WORKSPACE_ID },
      scope: { workspaceId: CP_WORKSPACE },
    }
  },
  findWorkspaceMembership: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'findWorkspaceMembership', args)
    return { role: 'owner', userId: USER_ID, workspaceId: WORKSPACE_ID }
  },
  recordWorkspaceAuthorizationDecision: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'recordWorkspaceAuthorizationDecision', args)
    return undefined
  },
  controlPlaneScopeIds: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'controlPlaneScopeIds', args)
    return { workspaceId: CP_WORKSPACE }
  },
  admittedToAnyGroup: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'admittedToAnyGroup', args)
    return false
  },
  runtimeNodeIdsOwnedBy: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'runtimeNodeIdsOwnedBy', args)
    return new Set(state.nodes.map((entry) => entry.id))
  },
  listRuntimeNodesForUser: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'listRuntimeNodesForUser', args)
    state.listNodeCalls += 1
    state.listNodeOptions.push(args[2])
    return state.nodes
  },
  listReadableNames: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'listReadableNames', args)
    state.listReadableCalls += 1
    return { next: null, records: state.readableNames }
  },
  resealNames: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'resealNames', args)
    state.resealCalls += 1
    return (args[3] as unknown[]).length
  },
  relayMachineOf: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'relayMachineOf', args)
    return { deviceId: DEVICE_ID, owner: USER_ID, pairingState: 'paired' }
  },
  runtimeNodeOwner: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'runtimeNodeOwner', args)
    return USER_ID
  },
  holdsRuntimeInvoke: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'holdsRuntimeInvoke', args)
    return true
  },
  groupMemberLeadTurn: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'groupMemberLeadTurn', args)
    return false
  },
  withCurrentLeadTurnProduct: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'withCurrentLeadTurnProduct', args)
    const callback = args[3] as (product: unknown) => Promise<unknown>
    return callback(state.product)
  },
  readLeadTurnStatusRecord: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'readLeadTurnStatusRecord', args)
    return { runtime: { runtimeNodeRefId: DEVICE_ID } }
  },
  readLeadTurnRuntime: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'readLeadTurnRuntime', args)
    return { runtimeNodeRefId: DEVICE_ID }
  },
  retainLeadPublicationRefusal: async (...args: unknown[]) => {
    if (!pinning) return callActual(realDb, 'retainLeadPublicationRefusal', args)
    return undefined
  },
}))

const actualAuthorization = await import('../src/server/workspace-authorization')
const realAuthorization = { ...actualAuthorization }
mock.module('../src/server/workspace-authorization', () => ({
  ...actualAuthorization,
  authorizeWorkspace: (...args: unknown[]) =>
    pinning
      ? Promise.resolve({ allowed: state.allowed })
      : callActual(realAuthorization, 'authorizeWorkspace', args),
  authorizeWorkspaceEffect: (...args: unknown[]) =>
    pinning
      ? Effect.sync(() => {
          const options = args[3] as
            | { recordGrant?: (record: { decision: 'allowed'; permission: string }) => void }
            | undefined
          if (state.allowed && options?.recordGrant)
            options.recordGrant({ decision: 'allowed', permission: String(args[1]) })
          return { allowed: state.allowed }
        })
      : callActual(realAuthorization, 'authorizeWorkspaceEffect', args),
}))

const actualPrincipalEdge = await import('../src/server/workspace-principal-edge')
const realPrincipalEdge = { ...actualPrincipalEdge }
mock.module('../src/server/workspace-principal-edge', () => ({
  ...actualPrincipalEdge,
  resolveWorkspacePrincipalAtEdgeEffect: (request: Request, options: Record<string, unknown>) =>
    pinning
      ? Effect.gen(function* () {
          if (
            typeof options.desktopSessionRead === 'function' &&
            request.headers.get('authorization')?.startsWith('Desktop ')
          ) {
            const read = options.desktopSessionRead as (
              database: unknown,
              lookup: unknown,
              allowedEmails: unknown
            ) => Promise<unknown>
            const session = yield* Effect.promise(() =>
              read(options.database, { token: 'desktop-token' }, null)
            )
            if (!session) return null
          }
          return {
            clearTemporaryCredential: false,
            principal: PRINCIPAL,
            sessionRotated: false,
            temporary: false,
          }
        })
      : callActual(realPrincipalEdge, 'resolveWorkspacePrincipalAtEdgeEffect', [request, options]),
}))

const actualDatabase = await import('../src/server/database')
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    pinning
      ? Effect.provide(
          program,
          requestDatabaseLayer(() => {
            state.dbOpens += 1
            return FAKE_DATABASE
          })
        )
      : actualDatabase.provideRequestDatabase(program),
}))

const actualNotify = await import('../src/server/push/notify')
const realNotify = { ...actualNotify }
mock.module('../src/server/push/notify', () => ({
  ...actualNotify,
  notifyAfterResponse: (...args: unknown[]) => {
    if (!pinning) return callActual(realNotify, 'notifyAfterResponse', args)
    state.notifications.push(...((args[0] as unknown[]) ?? []))
    return undefined
  },
}))

const actualReader = await import('../src/server/lead-product-reader')
const realReader = { ...actualReader }
mock.module('../src/server/lead-product-reader', () => ({
  ...actualReader,
  leadIntentEvidence: (...args: unknown[]) =>
    pinning ? { intent: 'sealed-intent' } : callActual(realReader, 'leadIntentEvidence', args),
  readFenceEnvelope: (...args: unknown[]) =>
    pinning ? null : callActual(realReader, 'readFenceEnvelope', args),
}))

const actualRelayTurn = await import('../src/server/lead-turn-relay')
const realRelayTurn = { ...actualRelayTurn }
mock.module('../src/server/lead-turn-relay', () => ({
  ...actualRelayTurn,
  attestedLeadAnswersEffect: (...args: unknown[]) =>
    pinning
      ? Effect.succeed(state.attested)
      : callActual(realRelayTurn, 'attestedLeadAnswersEffect', args),
}))

const actualProduct = await import('../src/server/lead-turn-product')
const realProduct = { ...actualProduct }
const fakeProduct = {
  childCancel: () => Effect.succeed({ cancelled: true }),
  childTarget: () => Effect.succeed({ target: 'child' }),
  children: () => Effect.succeed({ children: [] }),
  cancel: () => Effect.succeed({ state: 'cancelled' }),
  dispatch: () => Effect.succeed({ state: 'dispatched' }),
  prepare: () => Effect.succeed({ state: 'prepared' }),
  progress: () => Effect.succeed({ events: [] }),
  publishChildren: () => Effect.succeed({ published: true }),
  snapshot: () => Effect.succeed({ snapshot: true }),
  status: () => Effect.succeed({ state: 'status' }),
}
mock.module('../src/server/lead-turn-product', () => ({
  ...actualProduct,
  createLeadTurnProductEffect: (...args: unknown[]) =>
    pinning ? fakeProduct : callActual(realProduct, 'createLeadTurnProductEffect', args),
}))

const actualRelay = await import('../src/server/pi-device-relay')
const realRelay = { ...actualRelay }
mock.module('../src/server/pi-device-relay', () => ({
  ...actualRelay,
  publishRelayKeyringEffect: (...args: unknown[]) => {
    if (!pinning) return callActual(realRelay, 'publishRelayKeyringEffect', args)
    state.publishCalls.push(args.slice(1))
    return Effect.succeed(state.publishResponse)
  },
}))

const routes = await import('../src/server/pi-device-relay-routes')
const cache = await import('../src/server/relay-access-cache')
const primary = await import('../src/server/pi-device-relay-primary')

const deviceKey = await generateRelaySigningKeyPair('device')
const signedKeyring = await signAuthorizedSenderKeyring(
  {
    keyringVersion: 1,
    workspaceId: CP_WORKSPACE,
    revision: 1,
    issuedAt: '2031-01-01T00:00:00.000Z',
    primaryDeviceId: DEVICE_ID,
    primarySigningKeyId: deviceKey.keyId,
    entries: [
      {
        senderKeyId: deviceKey.keyId,
        kind: 'device',
        principalId: `user:${USER_ID}`,
        deviceId: DEVICE_ID,
        signingPublicKey: deviceKey.publicKey,
        approvedAt: '2031-01-01T00:00:00.000Z',
      },
    ],
  },
  deviceKey
)
const signedKeyringText = JSON.stringify(signedKeyring)

const namespace = {
  idFromName: () => 'relay',
  get: () => ({
    fetch: async (request: Request) => {
      const url = new URL(request.url)
      state.relayPaths.push(`${request.method} ${url.pathname}`)
      if (state.relayHandler) return state.relayHandler(request)
      if (url.pathname === '/machines' && request.method === 'GET') {
        return Response.json({
          keyring: state.keyringText,
          presence: { machines: [] },
          octyHost: { host: null, updatedAt: null },
        })
      }
      if (url.pathname === '/keyring' && request.method === 'GET') {
        return new Response(state.keyringText, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/octy-host' && request.method === 'PUT') {
        return Response.json({ host: null, updatedAt: null })
      }
      if (url.pathname === '/session-approvals' && request.method === 'POST') {
        return new Response(state.sessionApprovalResponse, {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/content-keys' && request.method === 'GET') {
        return Response.json({ wraps: [] })
      }
      if (url.pathname === '/queued') return Response.json({ state: 'queued' })
      return new Response(null, { status: 404 })
    },
  }),
}

const path = (route: string) => `https://adea.test/api/v1/workspaces/${WORKSPACE_ID}/${route}`
const guest = (route: string, method = 'GET', body?: string) =>
  new Request(path(route), {
    method,
    headers: {
      authorization: `Temporary ${CREDENTIAL}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body }),
  })
const desktop = (route: string) =>
  new Request(path(route), {
    headers: {
      authorization: `Desktop ${'d'.repeat(43)}`,
      origin: DESKTOP_ORIGIN,
      'x-adea-desktop-session': SESSION_ID,
    },
  })
const params = { workspaceId: WORKSPACE_ID }
const intentParams = { workspaceId: WORKSPACE_ID, intentId: INTENT_ID }
const stepParams = { ...intentParams, step: 'status' }

const spyJsonParse = () => {
  const real = JSON.parse
  let calls = 0
  JSON.parse = function (...args: Parameters<typeof real>) {
    calls += 1
    return real(...args)
  } as typeof JSON.parse
  return {
    count: () => calls,
    restore: () => {
      JSON.parse = real
    },
  }
}

beforeEach(() => {
  state.reset()
  routes.forgetRelayRouteCaches()
  primary.forgetVerifiedRelayKeyrings()
  cache.clearRelayAccessCache()
})

beforeAll(() => {
  pinning = true
})
afterAll(() => {
  pinning = false
})

describe('relay route hot paths', () => {
  test('unchanged keyring polls parse the stored keyring once and keep revisions apart', async () => {
    const first = JSON.stringify({
      workspaceId: CP_WORKSPACE,
      revision: 1,
      entries: Array.from({ length: 30 }, (_, index) => ({ index })),
    })
    const second = JSON.stringify({
      workspaceId: CP_WORKSPACE,
      revision: 2,
      entries: Array.from({ length: 30 }, (_, index) => ({ index: index + 1 })),
    })
    const firstExpected = JSON.stringify({ keyring: JSON.parse(first) })
    const secondExpected = JSON.stringify({ keyring: JSON.parse(second) })
    state.keyringText = first
    routes.forgetRelayRouteCaches()
    const spy = spyJsonParse()
    try {
      const response = await routes.handlePiDeviceRelayKeyringRead(guest('relay/keyring'), params, {
        namespace,
      })
      expect(response.status).toBe(200)
      const firstBody = await response.text()
      expect(spy.count()).toBe(1)
      expect(firstBody).toBe(firstExpected)

      const repeat = await routes.handlePiDeviceRelayKeyringRead(guest('relay/keyring'), params, {
        namespace,
      })
      expect(await repeat.text()).toBe(firstBody)
      expect(spy.count()).toBe(1)

      state.keyringText = second
      const changed = await routes.handlePiDeviceRelayKeyringRead(guest('relay/keyring'), params, {
        namespace,
      })
      expect(await changed.text()).toBe(secondExpected)
      expect(spy.count()).toBe(2)

      state.keyringText = first
      const again = await routes.handlePiDeviceRelayKeyringRead(guest('relay/keyring'), params, {
        namespace,
      })
      expect(await again.text()).toBe(firstBody)
      expect(spy.count()).toBe(2)
    } finally {
      spy.restore()
    }
  })

  test('the keyring parse cache is bounded and evicts old texts', async () => {
    routes.forgetRelayRouteCaches()
    const spy = spyJsonParse()
    try {
      for (let revision = 1; revision <= 140; revision += 1) {
        state.keyringText = JSON.stringify({ revision, pad: 'x'.repeat(32) })
        const response = await routes.handlePiDeviceRelayKeyringRead(
          guest('relay/keyring'),
          params,
          { namespace }
        )
        expect(response.status).toBe(200)
        await response.body?.cancel()
      }
      expect(spy.count()).toBe(140)
      state.keyringText = JSON.stringify({ revision: 1, pad: 'x'.repeat(32) })
      const evicted = await routes.handlePiDeviceRelayKeyringRead(guest('relay/keyring'), params, {
        namespace,
      })
      expect(evicted.status).toBe(200)
      await evicted.body?.cancel()
      expect(spy.count()).toBe(141)
    } finally {
      spy.restore()
    }
  })

  test('batch keyring revisions reuse cached parses on unchanged polls', async () => {
    state.keyringText = JSON.stringify({ revision: 100 })
    const revisions = Array.from({ length: 8 }, (_, index) =>
      JSON.stringify({ revision: index + 1, workspaceId: CP_WORKSPACE })
    )
    state.relayHandler = async (request) => {
      if (new URL(request.url).pathname === '/keyring/revisions')
        return Response.json({ keyrings: revisions })
      return new Response(state.keyringText, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    routes.forgetRelayRouteCaches()
    const spy = spyJsonParse()
    try {
      const first = await routes.handlePiDeviceRelayKeyringRead(
        guest('relay/keyring?after=1'),
        params,
        { namespace }
      )
      expect(first.status).toBe(200)
      const firstBody = await first.text()
      expect(spy.count()).toBe(revisions.length + 1)
      const repeat = await routes.handlePiDeviceRelayKeyringRead(
        guest('relay/keyring?after=1'),
        params,
        { namespace }
      )
      expect(await repeat.text()).toBe(firstBody)
      expect(spy.count()).toBe(revisions.length + 1)
    } finally {
      spy.restore()
    }
  })

  test('stored keyring revision is read from the parsed keyring, not parsed again', async () => {
    state.nodes = [
      {
        ...node(0),
        keys: [{ publicKey: deviceKey.publicKey, retiredAt: null, role: 'signing' }],
      },
    ]
    state.keyringText = '{not-json'
    state.publishResponse = undefined
    const candidate = JSON.stringify(signedKeyring)
    const spy = spyJsonParse()
    try {
      const response = await routes.handlePiDeviceRelayKeyring(
        guest('relay/keyring', 'PUT', candidate),
        params,
        { namespace }
      )
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ delivered: false })
      expect(spy.count()).toBe(2)
      expect(state.publishCalls).toEqual([[CP_WORKSPACE, candidate, 0]])
    } finally {
      spy.restore()
    }
  })

  test('session approval creation parses the relay body once and notifies once', async () => {
    const approval = {
      requestId: 'b'.repeat(32),
      principalId: `user:${USER_ID}`,
      label: 'Browser',
      signingPublicKey: deviceKey.publicKey,
      encryptionPublicKey: Buffer.alloc(32, 9).toString('base64url'),
      encryptionKeySignature: Buffer.alloc(64, 10).toString('base64url'),
      requestedAt: '2031-01-01T00:00:00.000Z',
      expiresAt: '2031-01-01T00:10:00.000Z',
    }
    state.sessionApprovalResponse = JSON.stringify(approval)
    const realClone = Response.prototype.clone
    const realJson = Response.prototype.json
    let clones = 0
    let jsonReads = 0
    Response.prototype.clone = function () {
      clones += 1
      return realClone.call(this)
    }
    Response.prototype.json = function () {
      jsonReads += 1
      return realJson.call(this)
    }
    try {
      const response = await routes.handlePiDeviceRelaySessionApprovals(
        guest(
          'relay/session-approvals',
          'POST',
          JSON.stringify({
            label: 'Browser',
            signingPublicKey: deviceKey.publicKey,
            encryptionPublicKey: Buffer.alloc(32, 9).toString('base64url'),
            encryptionKeySignature: Buffer.alloc(64, 10).toString('base64url'),
          })
        ),
        params,
        { namespace }
      )
      expect(response.status).toBe(201)
      expect(clones).toBe(0)
      expect(jsonReads).toBe(1)
      const responseText = await response.text()
      expect(JSON.parse(responseText)).toEqual(approval)
      expect(state.notifications).toEqual([
        {
          eventKey: `device:${approval.requestId}`,
          kind: 'device_request',
          link: { workspaceId: WORKSPACE_ID },
          userId: USER_ID,
        },
      ])
    } finally {
      Response.prototype.clone = realClone
      Response.prototype.json = realJson
    }
  })

  test('a malformed created approval still answers 201 without a notification', async () => {
    state.sessionApprovalResponse = JSON.stringify({ id: 'not-an-approval' })
    const response = await routes.handlePiDeviceRelaySessionApprovals(
      guest(
        'relay/session-approvals',
        'POST',
        JSON.stringify({
          label: 'Browser',
          signingPublicKey: deviceKey.publicKey,
          encryptionPublicKey: Buffer.alloc(32, 9).toString('base64url'),
          encryptionKeySignature: Buffer.alloc(64, 10).toString('base64url'),
        })
      ),
      params,
      { namespace }
    )
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ id: 'not-an-approval' })
    expect(state.notifications).toEqual([])
  })

  test('readable-names skips the approver presence round trip but still refuses unsealed workspaces', async () => {
    state.nodes = [
      {
        ...node(0),
        keys: [{ publicKey: deviceKey.publicKey, retiredAt: null, role: 'signing' }],
      },
    ]
    state.keyringText = signedKeyringText
    state.readableNames = [{ id: NODE_ID, kind: 'channel', version: 1 }]
    const ok = await routes.handlePiDeviceRelayReadableNames(
      guest('relay/readable-names'),
      params,
      { namespace }
    )
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ next: null, records: state.readableNames })
    expect(state.relayPaths).toEqual(['GET /keyring'])
    expect(state.listReadableCalls).toBe(1)

    state.nodes = [
      {
        ...node(0, { version: '0.100.0' }),
        keys: [{ publicKey: deviceKey.publicKey, retiredAt: null, role: 'signing' }],
      },
    ]
    const refused = await routes.handlePiDeviceRelayReadableNames(
      guest('relay/readable-names'),
      params,
      { namespace }
    )
    expect(refused.status).toBe(404)
    expect(state.relayPaths).toEqual(['GET /keyring', 'GET /keyring'])
    expect(state.listReadableCalls).toBe(1)
  })

  test('readable-names accepts a release at the sealing threshold', async () => {
    state.nodes = [
      {
        ...node(0, { version: SEALED_NAMES_MINIMUM_SOFTWARE_VERSION }),
        keys: [{ publicKey: deviceKey.publicKey, retiredAt: null, role: 'signing' }],
      },
    ]
    state.keyringText = signedKeyringText
    const response = await routes.handlePiDeviceRelayReadableNames(
      guest('relay/readable-names'),
      params,
      { namespace }
    )
    expect(response.status).toBe(200)
  })

  test('Octy host chooses only a paired machine with a keys-free node list', async () => {
    state.nodes = [node(0), node(1, { pairingState: 'revoked' })]
    const response = await routes.handlePiDeviceRelayOctyHost(
      guest('relay/octy-host', 'PUT', JSON.stringify({ host: DEVICE_ID })),
      params,
      { namespace }
    )
    expect(response.status).toBe(200)
    expect(state.listNodeCalls).toBe(1)
    expect(state.listNodeOptions).toEqual([{ withKeys: false }])
    state.relayPaths = []

    const refused = await routes.handlePiDeviceRelayOctyHost(
      guest(
        'relay/octy-host',
        'PUT',
        JSON.stringify({ host: `rnr_${String(1).padStart(26, '0')}` })
      ),
      params,
      { namespace }
    )
    expect(refused.status).toBe(400)
    expect(state.relayPaths).not.toContain('PUT /octy-host')
  })

  test('cached desktop machines open one lazy database client and scan once', async () => {
    const tracked = trackedNodes([node(0), node(1), node(2, { forgotten: true }), node(3)])
    state.nodes = tracked.list
    const first = await routes.handlePiDeviceRelayMachines(desktop('relay/machines'), params, {
      namespace,
    })
    expect(first.status).toBe(200)
    state.dbOpens = 0
    const second = await routes.handlePiDeviceRelayMachines(desktop('relay/machines'), params, {
      namespace,
    })
    expect(second.status).toBe(200)
    expect(state.dbOpens).toBe(1)
    expect(tracked.counts.filterCalls).toBe(0)
    expect(tracked.counts.mapCalls).toBe(0)
    expect(await second.json()).toMatchObject({
      nodes: [{ id: node(0).id }, { id: node(1).id }, { id: node(3).id }],
    })
    expect(state.listNodeOptions).toEqual([
      { decision: { decision: 'allowed', permission: 'runtime.invoke' }, withKeys: false },
      { decision: { decision: 'allowed', permission: 'runtime.invoke' }, withKeys: false },
    ])
  })

  test('conversation references are cached per member and do not collide', async () => {
    const realDigest = crypto.subtle.digest
    const realEncoder = globalThis.TextEncoder
    let digests = 0
    let encoders = 0
    crypto.subtle.digest = (async (...args: Parameters<typeof realDigest>) => {
      digests += 1
      return realDigest.apply(crypto.subtle, args)
    }) as typeof crypto.subtle.digest
    globalThis.TextEncoder = class extends realEncoder {
      constructor(...args: ConstructorParameters<typeof realEncoder>) {
        super(...args)
        encoders += 1
      }
    } as typeof TextEncoder
    try {
      routes.forgetRelayRouteCaches()
      const first = await routes.handlePiDeviceRelayLeadIntent(
        guest(`lead-turns/${INTENT_ID}/relay-intent`),
        intentParams,
        { namespace }
      )
      expect(first.status).toBe(200)
      const firstBody = await first.text()
      expect(digests).toBe(1)
      expect(encoders).toBe(0)

      const repeat = await routes.handlePiDeviceRelayLeadIntent(
        guest(`lead-turns/${INTENT_ID}/relay-intent`),
        intentParams,
        { namespace }
      )
      expect(await repeat.text()).toBe(firstBody)
      expect(digests).toBe(1)
      expect(encoders).toBe(0)

      const otherMember = await routes.conversationSessionRef('ab', 'c', undefined, undefined)
      const otherSplit = await routes.conversationSessionRef('a', 'bc', undefined, undefined)
      expect(otherMember).toMatch(/^conv_[0-9a-f]{64}$/)
      expect(otherSplit).toMatch(/^conv_[0-9a-f]{64}$/)
      expect(otherMember).not.toBe(otherSplit)
    } finally {
      crypto.subtle.digest = realDigest
      globalThis.TextEncoder = realEncoder
    }
  })

  test('lead-turn step validation is constant-time and does not copy the node list', async () => {
    const tracked = trackedNodes([node(0), node(1), node(2)])
    state.nodes = tracked.list
    state.keyringText = JSON.stringify({ revision: 1 })
    const response = await routes.handleLeadTurnRelay(
      guest(`lead-turns/${INTENT_ID}/relay/status`, 'POST', '{"answers":{}}'),
      stepParams,
      { namespace }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ leadTurn: { state: 'status' } })
    expect(tracked.counts.filterCalls).toBe(0)
    expect(tracked.counts.mapCalls).toBe(0)

    const unknown = await routes.handleLeadTurnRelay(
      guest(`lead-turns/${INTENT_ID}/relay/restart`, 'POST', '{"answers":{}}'),
      { ...stepParams, step: 'restart' },
      { namespace }
    )
    expect(unknown.status).toBe(404)
    expect(state.relayPaths).toEqual(['GET /keyring'])
  })

  test('malformed request bodies allocate no per-request decoder and write nothing', async () => {
    const realDecoder = globalThis.TextDecoder
    let decoders = 0
    globalThis.TextDecoder = class extends realDecoder {
      constructor(...args: ConstructorParameters<typeof realDecoder>) {
        super(...args)
        decoders += 1
      }
    } as typeof TextDecoder
    try {
      state.nodes = [node(0)]
      const response = await routes.handlePiDeviceRelayOctyHost(
        guest('relay/octy-host', 'PUT', '{not-json'),
        params,
        { namespace }
      )
      expect(response.status).toBe(400)
      expect(decoders).toBe(0)
      expect(state.listNodeCalls).toBe(0)
      expect(state.relayPaths).toEqual([])
    } finally {
      globalThis.TextDecoder = realDecoder
    }
  })

  test('denied access is still refused before the relay or a node scan', async () => {
    state.allowed = false
    const response = await routes.handlePiDeviceRelayPresence(guest('relay/presence'), params, {
      namespace,
    })
    expect(response.status).toBe(404)
    expect(state.relayPaths).toEqual([])
    expect(state.listNodeCalls).toBe(0)
  })
})
