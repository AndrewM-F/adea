import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
// Pins the status, headers and JSON body (success and each error path) of the relay and lead-turn
// routes before they move onto the Effect request boundary (adea#286). The DB store calls, the
// principal and authorization seams, the device relay objects and the lead-turn product are
// replaced; the route modules, the shared relay routes module, the request scope, the desktop guard
// and the response helpers are the real ones. Outside this file's tests every seam hands the call
// to the real module, so other suites in the same run see the real code.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  parsePiDeviceRelayPresence,
  piRelayDeviceDenialSigningInput,
  SEALED_NAMES_MINIMUM_SOFTWARE_VERSION,
} from '@adea-ai/types/pi-device-relay'
import {
  generateRelaySigningKeyPair,
  encodeBase64Url,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { Effect } from 'effect'
import { familyProblems } from './contracts/route-families-encoded'
import { requestDatabaseLayer } from '../src/server/effect/database'
import { derivePiDeviceIdentity } from '../../desktop/shell/src/pi-device/identity'
import { requestRelayDeviceApproval } from '../../desktop/shell/src/pi-device/relay-keyring'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const NODE_ID = '00000000-0000-4000-8000-0000000000bb'
const INTENT_ID = '00000000-0000-4000-8000-0000000000cc'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000dd'
const CONVERSATION_REF = 'conv_612a58761874ee823b158dacbf4946bf29f6739444800dab919328232dd7c9d4'
const REQUEST_ID = 'a'.repeat(32)
const COMMAND_ID = 'cmd_abcdefgh1234'
const DELEGATION_ID = 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const SENDER_KEY_ID = `spk_${'b'.repeat(32)}`
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const SIGNING_KEY = 'A'.repeat(43)
const NODE = {
  controlPlaneRuntimeNodeRefId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
  displayName: 'Desk',
  id: NODE_ID,
  keys: [{ publicKey: SIGNING_KEY, retiredAt: null, role: 'signing' }],
  kind: 'local_device',
  pairedAt: '2031-01-01T00:00:00.000Z',
  pairingState: 'paired',
}
const CP_WORKSPACE = 'cp-workspace-1'
const REFUSAL_KEY = 'pi-durable.lead.publication.current'
const CHILD_REFUSAL_KEY = 'pi-durable.child.publication.current'
const REFUSAL_BODY = {
  error: {
    class: 'conflict',
    code: 'PI_LEAD_PUBLICATION_REFUSED',
    details: {
      diagnostics: { refusalId: `sha256:${'c'.repeat(64)}`, refusedAt: '2031-01-01T00:00:00.000Z' },
      reasonCode: 'PUBLICATION_STALE',
    },
    retryable: false,
  },
}
const CHILD_REFUSAL_BODY = {
  error: {
    ...REFUSAL_BODY.error,
    code: 'PI_CHILD_PUBLICATION_REFUSED',
  },
}

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports them,
// and a mock that leaves them out fails that file's link step. The real module does not load under bun.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

// Every replacement hands the call to the real module unless this file's tests are running.
let pinning = false
const through =
  (source: object, name: string, fake: (...args: any[]) => unknown) =>
  (...args: unknown[]) =>
    pinning
      ? fake(...args)
      : (source as Record<string, (...values: unknown[]) => unknown>)[name]!(...args)

type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: 'user' | 'none' | 'outage' = 'user'
let objectReply: (path: string, init?: RequestInit) => Response = () => Response.json({})
let envelopeReply: (input: { queue: boolean }) => unknown = () => ({
  body: '{}',
  kind: 'answered',
  status: 200,
})
let keyringReply: () => unknown = () => undefined
let attestedAnswers = new Map<string, { body: unknown; status: number }>()
let attestedEvidence = new Map<string, unknown>()
let captured: ((method: string, operation: string, parameters: object) => Promise<unknown>) | null =
  null
let productOverride: Record<string, unknown> = {}

const record = (name: string, args: unknown[]) => calls.push({ args, name })
const has = (name: string) => failures.has(name)
const failing = (name: string) => {
  if (failures.has(name)) throw failures.get(name)
}

const actualDb = await import('@adea-ai/db')
const realDb = { ...actualDb }
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  controlPlaneScopeIds: through(realDb, 'controlPlaneScopeIds', async (...args: unknown[]) => {
    record('controlPlaneScopeIds', [args[1]])
    failing('scopeBoom')
    return has('noScope') ? null : { workspaceId: CP_WORKSPACE }
  }),
  // The relay access check reads the membership and the scope in one statement (adea#292). The
  // permission seam below decides on its own, so only the scope part of this read matters here.
  findWorkspaceMembershipAndScope: through(
    realDb,
    'findWorkspaceMembershipAndScope',
    async (...args: unknown[]) => {
      record('findWorkspaceMembershipAndScope', [args[1]])
      failing('scopeBoom')
      return {
        membership: { role: 'owner', userId: PRINCIPAL.userId, workspaceId: WORKSPACE_ID },
        scope: has('noScope') ? null : { workspaceId: CP_WORKSPACE },
      }
    }
  ),
  listRuntimeNodesForUser: through(
    realDb,
    'listRuntimeNodesForUser',
    async (...args: unknown[]) => {
      record('listRuntimeNodesForUser', args.slice(1))
      failing('listNodes')
      const primarySigningPublicKey = failures.get('primarySigningPublicKey')
      return typeof primarySigningPublicKey === 'string'
        ? [
            {
              ...NODE,
              keys: [{ ...NODE.keys[0]!, publicKey: primarySigningPublicKey }],
              softwareVersion: failures.get('softwareVersion') ?? null,
            },
          ]
        : [NODE]
    }
  ),
  listReadableNames: through(realDb, 'listReadableNames', async (...args: unknown[]) => {
    record('listReadableNames', args.slice(1))
    return { next: null, records: [] }
  }),
  resealNames: through(realDb, 'resealNames', async (...args: unknown[]) => {
    record('resealNames', args.slice(1))
    return (args[3] as unknown[]).length
  }),
  readLeadTurnRuntime: through(realDb, 'readLeadTurnRuntime', async (...args: unknown[]) => {
    record('readLeadTurnRuntime', args.slice(1))
    failing('bindRead')
    return {
      runtimeNodeRefId: has('boundElsewhere') ? 'other-device' : 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
    }
  }),
  // A poll (status, children, progress) reads the turn once and hands it to the service.
  readLeadTurnStatusRecord: through(
    realDb,
    'readLeadTurnStatusRecord',
    async (...args: unknown[]) => {
      record('readLeadTurnStatusRecord', args.slice(1))
      failing('bindRead')
      return {
        authority: {},
        refusals: [],
        runtime: {
          runtimeNodeRefId: has('boundElsewhere')
            ? 'other-device'
            : 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        },
      }
    }
  ),
  // Every machine here is a workspace machine whose owner may run work (#388).
  runtimeNodeOwner: through(realDb, 'runtimeNodeOwner', async () => undefined),
  holdsRuntimeInvoke: through(realDb, 'holdsRuntimeInvoke', async () => true),
  relayMachineOf: through(realDb, 'relayMachineOf', async (...args: unknown[]) => {
    record('relayMachineOf', args.slice(1))
    if (has('nodeMissing')) return undefined
    return {
      deviceId: NODE.controlPlaneRuntimeNodeRefId,
      owner: undefined,
      pairingState: has('nodeRevoked') ? 'revoked' : 'paired',
    }
  }),
  retainLeadPublicationRefusal: through(
    realDb,
    'retainLeadPublicationRefusal',
    async (...args: unknown[]) => {
      record('retainLeadPublicationRefusal', args.slice(1))
      failing('retain')
    }
  ),
  withCurrentLeadTurnProduct: through(
    realDb,
    'withCurrentLeadTurnProduct',
    async (...args: unknown[]) => {
      const [, workspaceId, intentId, callback] = args as [
        unknown,
        string,
        string,
        (product: unknown) => Promise<unknown>,
      ]
      record('withCurrentLeadTurnProduct', [workspaceId, intentId])
      failing('product')
      return callback({
        actorUserId: PRINCIPAL.userId,
        agentWorkspaceId: WORKSPACE_ID,
        channelId: CHANNEL_ID,
        conversationProjectId: undefined,
        intentCreatedAt: '2031-01-01T00:00:00.000Z',
        sealedPrompt: 'sealed-prompt',
        workspaceId: WORKSPACE_ID,
        ...productOverride,
      })
    }
  ),
}))

const actualDatabase = await import('../src/server/database')
const realDatabase = { ...actualDatabase }
const DATABASE = { label: 'application-database' }
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    pinning
      ? Effect.provide(
          program,
          requestDatabaseLayer(() => {
            record('applicationDatabase', [])
            return DATABASE as never
          })
        )
      : (realDatabase.provideRequestDatabase as (program: unknown) => unknown)(program),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
const realPrincipal = { ...actualPrincipal }
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: through(
      realPrincipal,
      'resolveWorkspacePrincipal',
      async (...args: unknown[]) => {
        record('resolveWorkspacePrincipal', [])
        if (principalMode === 'outage') throw new Error('session store down')
        if (principalMode === 'none') return null
        void args
        return {
          clearTemporaryCredential: false,
          principal: PRINCIPAL,
          sessionRotated: false,
          temporary: false,
        }
      }
    ),
  }))
)

const actualAuthorization = await import('../src/server/workspace-authorization')
const realAuthorization = { ...actualAuthorization }
mock.module(
  '../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    ...actualAuthorization,
    authorizeWorkspace: through(
      realAuthorization,
      'authorizeWorkspace',
      async (...args: unknown[]) => {
        const [, permission, workspaceId] = args as [unknown, string, string]
        record('authorizeWorkspace', [permission, workspaceId])
        if (has('authorize')) return { allowed: false }
        if (permission === 'workspace.update' && has('denyUpdate')) return { allowed: false }
        return { allowed: true }
      }
    ),
  }))
)

const actualRelay = await import('../src/server/pi-device-relay')
const realRelay = { ...actualRelay }
mock.module(
  '../src/server/pi-device-relay',
  withNativeAuthorityPorts(() => ({
    ...actualRelay,
    publishRelayKeyring: through(realRelay, 'publishRelayKeyring', async (...args: unknown[]) => {
      record('publishRelayKeyring', [args[1], args[2]])
      return keyringReply()
    }),
    relayEnvelope: through(realRelay, 'relayEnvelope', async (...args: unknown[]) => {
      const [, workspaceId, input] = args as [
        unknown,
        string,
        { queue: boolean; targetDeviceId: string; keyringRevision?: number },
      ]
      record('relayEnvelope', [
        workspaceId,
        input.targetDeviceId,
        input.queue,
        ...(input.keyringRevision === undefined ? [] : [input.keyringRevision]),
      ])
      return envelopeReply(input)
    }),
    relayObject: through(realRelay, 'relayObject', (...args: unknown[]) => {
      const [, workspaceId, path, init] = args as [unknown, string, string, RequestInit | undefined]
      record('relayObject', [workspaceId, path, init?.method ?? 'GET'])
      return Promise.resolve(objectReply(path, init))
    }),
  }))
)

const NAMESPACE = { get: () => undefined, idFromName: () => undefined }
const actualBindings = await import('../src/server/worker-bindings')
const realBindings = { ...actualBindings }
mock.module('../src/server/worker-bindings', () => ({
  ...actualBindings,
  workerBindings: through(realBindings, 'workerBindings', () =>
    has('noNamespace') ? undefined : { PI_DEVICE_RELAY: NAMESPACE }
  ),
}))

const actualReader = await import('../src/server/lead-product-reader')
const realReader = { ...actualReader }
mock.module('../src/server/lead-product-reader', () => ({
  ...actualReader,
  leadIntentEvidence: through(realReader, 'leadIntentEvidence', () => {
    record('leadIntentEvidence', [])
    return has('noIntent') ? undefined : { intent: 'sealed-intent' }
  }),
  readFenceEnvelope: through(realReader, 'readFenceEnvelope', () => {
    record('readFenceEnvelope', [])
    return has('fenced') ? { fence: true } : null
  }),
}))

const actualAttested = await import('../src/server/lead-turn-relay')
const realAttested = { ...actualAttested }
mock.module(
  '../src/server/lead-turn-relay',
  withNativeAuthorityPorts(() => ({
    ...actualAttested,
    attestedLeadAnswers: through(
      realAttested,
      'attestedLeadAnswers',
      async (...args: unknown[]) => {
        const input = args[0] as { workspaceId: string }
        record('attestedLeadAnswers', [input.workspaceId])
        if (has('unattested')) return undefined
        return {
          answers: attestedAnswers,
          deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
          evidence: attestedEvidence,
        }
      }
    ),
  }))
)

const actualComposition = await import('../src/server/lead-turn-composition')
const realComposition = { ...actualComposition }
mock.module('../src/server/lead-turn-composition', () => ({
  ...actualComposition,
  leadTurnDependencies: through(realComposition, 'leadTurnDependencies', (...args: unknown[]) => {
    record('leadTurnDependencies', [args[0]])
    captured = args[1] as typeof captured
    return {}
  }),
}))

const actualProduct = await import('../src/server/lead-turn-product')
const realProduct = { ...actualProduct }

const consult = async (operation: string, parameters: object = {}) => {
  const spec = failures.get('invoke') as
    | { delegationId?: string; name: string; only?: string; swallow?: boolean }
    | undefined
  if (!spec || !captured) return
  if (spec.only && spec.only !== operation) return
  try {
    await captured('POST', spec.name, {
      ...parameters,
      ...(spec.delegationId ? { delegationId: spec.delegationId } : {}),
    })
  } catch (error) {
    if (!spec.swallow) throw error
  }
}

const op =
  (name: string, result: (...args: unknown[]) => unknown) =>
  async (...args: unknown[]) => {
    record(`service.${name}`, args.slice(0, 2))
    await consult(name)
    failing(`service.${name}`)
    return result(...args)
  }

/** The fake lead-turn service: each operation records its call, and may drive a relayed answer. */
function fakeService() {
  return {
    childCancel: op('childCancel', () => ({ cancelled: true })),
    childTarget: op('childTarget', () => ({ target: 'child' })),
    children: op('children', () => ({ children: [] })),
    cancel: op('cancel', () => ({ state: 'cancelled' })),
    dispatch: op('dispatch', () => ({ state: 'dispatched' })),
    prepare: op('prepare', () => ({ state: 'prepared' })),
    progress: op('progress', () => ({ events: [] })),
    publishChildren: op('publishChildren', () => ({ published: true })),
    snapshot: op('snapshot', () => ({ snapshot: true })),
    status: op('status', () => ({ state: 'status' })),
  }
}
mock.module(
  '../src/server/lead-turn-product',
  withNativeAuthorityPorts(() => ({
    ...actualProduct,
    createLeadTurnProduct: through(realProduct, 'createLeadTurnProduct', (...args: unknown[]) => {
      record('createLeadTurnProduct', [
        args[1] && (args[1] as { runtimeNodeRefId?: string }).runtimeNodeRefId,
      ])
      return fakeService()
    }),
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const { conversationSessionRef } = await import('../src/server/pi-device-relay-routes')
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const presenceRoute = await load(`${base}/relay/presence`)
const octyHostRoute = await load(`${base}/relay/octy-host`)
const backgroundRoute = await load(`${base}/relay/background`)
const queuedRoute = await load(`${base}/relay/queued/$commandId`)
const keyringRoute = await load(`${base}/relay/keyring`)
const readableNamesRoute = await load(`${base}/relay/readable-names`)
const contentKeysRoute = await load(`${base}/relay/content-keys/index`)
const contentKeyRoute = await load(`${base}/relay/content-keys/$recipientKeyId`)
const approvalsRoute = await load(`${base}/relay/session-approvals/index`)
const approvalRoute = await load(`${base}/relay/session-approvals/$requestId`)
const leadIntentRoute = await load(`${base}/lead-turns/$intentId/relay-intent`)
const leadStepRoute = await load(`${base}/lead-turns/$intentId/relay/$step`)
const envelopeRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/relay`)

type Options = {
  body?: string | unknown
  desktop?: boolean
  origin?: string
  search?: string
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers()
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}${options.search ?? ''}`, {
    body: method === 'GET' || method === 'DELETE' ? undefined : body,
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

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, status })
const text = (status: number, body: string) => new Response(body, { status })
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const params = { workspaceId: WORKSPACE_ID }
const relayPath = `/api/v1/workspaces/${WORKSPACE_ID}/relay`
const names = () => calls.map((call) => call.name)
const callsNamed = (name: string) => calls.filter((call) => call.name === name)

/** The relay object calls of an approval, apart from the stored keyring read to learn its managers. */
const approvalCalls = () =>
  callsNamed('relayObject')
    .filter(({ args }) => args[1] !== '/keyring')
    .map(({ args }) => args[2])

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = 'user'
  objectReply = () => Response.json({})
  envelopeReply = () => ({ body: '{}', kind: 'answered', status: 200 })
  keyringReply = () => undefined
  attestedAnswers = new Map()
  attestedEvidence = new Map()
  captured = null
  productOverride = {}
})

beforeAll(() => {
  pinning = true
})
afterAll(() => {
  pinning = false
})

const keptOctyHost = (host: string | null) => ({ host, updatedAt: '2031-01-02T00:00:00.000Z' })

describe('relay Octy host', () => {
  const DEVICE = NODE.controlPlaneRuntimeNodeRefId

  test('every member reads the one choice, with private no-store caching', async () => {
    objectReply = () => json(200, { host: null, updatedAt: null })
    const shot = await snapshot(
      await octyHostRoute.GET!({ request: send('GET', `${relayPath}/octy-host`), params })
    )
    expect(shot).toMatchObject({
      body: { host: null, updatedAt: null },
      cacheControl: 'private, no-store',
      status: 200,
    })
    expect(callsNamed('authorizeWorkspace').map(({ args }) => args[0])).toEqual(['workspace.read'])
    expect(callsNamed('relayObject')[0]!.args).toEqual([CP_WORKSPACE, '/octy-host', 'GET'])
  })

  test('a relay answer outside the surface is 503, never passed on', async () => {
    objectReply = () => json(200, { host: 'desk', updatedAt: null })
    const response = await octyHostRoute.GET!({
      request: send('GET', `${relayPath}/octy-host`),
      params,
    })
    expect(response.status).toBe(503)
  })

  test('a manager moves Octy to a paired machine, turns it off, or back to the default', async () => {
    for (const host of [DEVICE, 'off', null]) {
      calls.length = 0
      objectReply = (_path, init) => json(200, keptOctyHost(JSON.parse(String(init?.body)).host))
      const shot = await snapshot(
        await octyHostRoute.PUT!({
          request: send('PUT', `${relayPath}/octy-host`, { body: { host } }),
          params,
        })
      )
      expect(shot).toMatchObject({ body: keptOctyHost(host), status: 200 })
      expect(callsNamed('authorizeWorkspace').map(({ args }) => args[0])).toEqual([
        'workspace.read',
        'workspace.update',
      ])
      expect(callsNamed('relayObject')[0]!.args).toEqual([CP_WORKSPACE, '/octy-host', 'PUT'])
    }
  })

  test('a member who does not manage the workspace cannot move Octy', async () => {
    failures.set('denyUpdate', true)
    const response = await octyHostRoute.PUT!({
      request: send('PUT', `${relayPath}/octy-host`, { body: { host: DEVICE } }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('relayObject')
  })

  test('only a machine the workspace paired, off or null is kept', async () => {
    for (const body of [
      { host: `rnr_${'Z'.repeat(26)}` },
      { host: 'desk' },
      { host: 7 },
      {},
      'not json',
    ]) {
      calls.length = 0
      const response = await octyHostRoute.PUT!({
        request: send('PUT', `${relayPath}/octy-host`, { body }),
        params,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
      expect(names()).not.toContain('relayObject')
    }
  })
})

describe('background work across the workspace', () => {
  const kept = { state: 'paused', revision: 4, changedAt: '2026-12-25T00:20:42.000Z' }
  const change = { agentId: 'agent-octy', state: 'paused', expectedRevision: 3 }

  test('every member reads it, with private no-store caching', async () => {
    objectReply = () => json(200, kept)
    const shot = await snapshot(
      await backgroundRoute.GET!({
        request: send('GET', `${relayPath}/background`, { search: '?agent=agent-octy' }),
        params,
      })
    )
    expect(shot).toMatchObject({ body: kept, cacheControl: 'private, no-store', status: 200 })
    expect(callsNamed('authorizeWorkspace').map(({ args }) => args[0])).toEqual(['workspace.read'])
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      '/background?agent=agent-octy',
      'GET',
    ])
  })

  test('a manager pauses it; a change decided against an older revision is 409', async () => {
    let sent: unknown
    objectReply = (_path, init) => {
      sent = JSON.parse(String(init?.body))
      return json(200, kept)
    }
    const put = () =>
      backgroundRoute.PUT!({
        request: send('PUT', `${relayPath}/background`, { body: change }),
        params,
      })
    expect(await snapshot(await put())).toMatchObject({ body: kept, status: 200 })
    expect(sent).toEqual(change)
    objectReply = () => new Response(null, { status: 409 })
    expect(await snapshot(await put())).toMatchObject({
      body: { code: 'background_revision_conflict' },
      status: 409,
    })
  })

  test('a member who does not manage the workspace cannot change it', async () => {
    failures.set('denyUpdate', true)
    const response = await backgroundRoute.PUT!({
      request: send('PUT', `${relayPath}/background`, { body: change }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('relayObject')
  })

  test('malformed reads and changes never reach the relay', async () => {
    for (const search of ['', '?agent=', '?agent=a%2Fb']) {
      const response = await backgroundRoute.GET!({
        request: send('GET', `${relayPath}/background`, { search }),
        params,
      })
      expect(response.status).toBe(400)
    }
    for (const body of [
      { ...change, state: 'stopped' },
      { ...change, expectedRevision: -1 },
      { ...change, extra: 1 },
      'nope',
    ]) {
      const response = await backgroundRoute.PUT!({
        request: send('PUT', `${relayPath}/background`, { body }),
        params,
      })
      expect(response.status).toBe(400)
    }
    expect(names()).not.toContain('relayObject')
  })
})

describe('relay presence', () => {
  test('lists the machines with private no-store caching, checking workspace.read', async () => {
    // The relay object answers `{ machines }` (pi-device-relay.ts, `/presence`), the shape the client parses.
    objectReply = () =>
      json(200, {
        machines: [{ deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA', online: true, lastSeenAt: null }],
      })
    const response = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params,
    })
    const shot = await snapshot(response)
    expect(parsePiDeviceRelayPresence(shot.body)).toEqual([
      { deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA', online: true, lastSeenAt: null },
    ])
    expect(shot).toEqual({
      body: {
        machines: [{ deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA', online: true, lastSeenAt: null }],
      },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['workspace.read', WORKSPACE_ID])
    expect(callsNamed('relayObject')[0]!.args).toEqual([CP_WORKSPACE, '/presence', 'GET'])
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(names()).not.toContain('resolveWorkspacePrincipal')
  })

  test('answers 404 for a malformed workspace id without resolving the principal', async () => {
    const response = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params: { workspaceId: 'not-a-uuid' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('resolveWorkspacePrincipal')
  })

  test('answers 401 without a principal, 404 when workspace.read is denied', async () => {
    principalMode = 'none'
    const unauthenticated = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params,
    })
    expect(await snapshot(unauthenticated)).toMatchObject({ body: unavailable, status: 401 })
    principalMode = 'user'
    failures.set('authorize', true)
    const denied = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('relayObject')
  })

  test('rethrows a principal outage as a defect', async () => {
    principalMode = 'outage'
    await expect(
      presenceRoute.GET!({ request: send('GET', `${relayPath}/presence`), params })
    ).rejects.toThrow('session store down')
  })

  test('answers 503 without the relay binding, 404 without a Control Plane scope', async () => {
    failures.set('noNamespace', true)
    const noBinding = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params,
    })
    expect(await snapshot(noBinding)).toMatchObject({ body: unavailable, status: 503 })
    failures.clear()
    failures.set('noScope', true)
    const noScope = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params,
    })
    expect(await snapshot(noScope)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('relayObject')
  })

  test('answers 503 when the relay object does not answer 200', async () => {
    objectReply = () => text(500, 'boom')
    const response = await presenceRoute.GET!({
      request: send('GET', `${relayPath}/presence`),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 503 })
  })
})

describe('relay queued', () => {
  const path = `${relayPath}/queued/${COMMAND_ID}`
  const queuedParams = { commandId: COMMAND_ID, workspaceId: WORKSPACE_ID }

  test('reads a command still waiting for its machine, checking runtime.invoke', async () => {
    // The Durable Object answers `{ state, deviceId, expiresAt }` (pi-device-relay.ts queuedResult).
    objectReply = () =>
      json(200, {
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        expiresAt: '2031-01-02T00:00:00.000Z',
        state: 'queued',
      })
    const response = await queuedRoute.GET!({ request: send('GET', path), params: queuedParams })
    const shot = await snapshot(response)
    expect(familyProblems('relayQueued', shot.body)).toEqual([])
    expect(shot).toEqual({
      body: {
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        expiresAt: '2031-01-02T00:00:00.000Z',
        state: 'queued',
      },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['runtime.invoke', WORKSPACE_ID])
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      `/queued?principal=user%3Auser-1&command=${COMMAND_ID}`,
      'GET',
    ])
  })

  test('reads an answered command with its sealed result parsed, or null when unparsable', async () => {
    objectReply = () =>
      json(200, {
        body: '{"ok":true}',
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        state: 'answered',
        status: 200,
      })
    const parsedBody = await queuedRoute.GET!({ request: send('GET', path), params: queuedParams })
    const answered = await snapshot(parsedBody)
    expect(familyProblems('relayQueued', answered.body)).toEqual([])
    expect(answered).toMatchObject({
      body: {
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        result: { ok: true },
        state: 'answered',
        status: 200,
      },
      status: 200,
    })
    objectReply = () =>
      json(200, {
        body: '',
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        state: 'answered',
        status: 204,
      })
    const emptyBody = await queuedRoute.GET!({ request: send('GET', path), params: queuedParams })
    expect(await snapshot(emptyBody)).toMatchObject({
      body: {
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        result: null,
        state: 'answered',
        status: 204,
      },
    })
    objectReply = () =>
      json(200, {
        body: '{not json',
        deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
        state: 'answered',
        status: 200,
      })
    const badBody = await queuedRoute.GET!({ request: send('GET', path), params: queuedParams })
    expect(await snapshot(badBody)).toMatchObject({ body: { result: null, state: 'answered' } })
  })

  test('answers 404 for a missing command, 503 for any other relay failure on read', async () => {
    objectReply = () => text(404, '')
    const missing = await queuedRoute.GET!({ request: send('GET', path), params: queuedParams })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
    objectReply = () => text(500, '')
    const broken = await queuedRoute.GET!({ request: send('GET', path), params: queuedParams })
    expect(await snapshot(broken)).toMatchObject({ body: unavailable, status: 503 })
  })

  test('withdraws a waiting command on DELETE: 200 when removed, 404 or 503 otherwise', async () => {
    objectReply = (_path, init) =>
      init?.method === 'DELETE' ? new Response(null, { status: 204 }) : text(500, '')
    const withdrawn = await queuedRoute.DELETE!({
      request: send('DELETE', path),
      params: queuedParams,
    })
    expect(await snapshot(withdrawn)).toEqual({
      body: { withdrawn: true },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    objectReply = () => text(404, '')
    const gone = await queuedRoute.DELETE!({ request: send('DELETE', path), params: queuedParams })
    expect(await snapshot(gone)).toMatchObject({ body: unavailable, status: 404 })
    objectReply = () => text(200, '')
    const other = await queuedRoute.DELETE!({
      request: send('DELETE', path),
      params: queuedParams,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 503 })
  })

  test('answers 400 for a command id that is not valid, writing nothing', async () => {
    const response = await queuedRoute.GET!({
      request: send('GET', `${relayPath}/queued/bad`),
      params: { commandId: 'bad', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('relayObject')
  })
})

/** The workspace's machine signed its keyring and runs this release. */
const machineRuns = async (softwareVersion: string) => {
  const machine = await generateRelaySigningKeyPair('device')
  failures.set('primarySigningPublicKey', machine.publicKey)
  failures.set('softwareVersion', softwareVersion)
  const deviceId = NODE.controlPlaneRuntimeNodeRefId
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: CP_WORKSPACE,
      revision: 1,
      issuedAt: '2031-01-01T00:00:00.000Z',
      primaryDeviceId: deviceId,
      primarySigningKeyId: machine.keyId,
      entries: [
        {
          senderKeyId: machine.keyId,
          kind: 'device',
          principalId: 'user:user-1',
          deviceId,
          signingPublicKey: machine.publicKey,
          approvedAt: '2031-01-01T00:00:00.000Z',
        },
      ],
    },
    machine
  )
  objectReply = () => json(200, keyring)
}
/** Whether a request reached the stored names. */
const touched = () =>
  names().filter((name) => name === 'listReadableNames' || name === 'resealNames')

describe('names stored before the workspace sealed them', () => {
  const path = `${relayPath}/readable-names`
  const stored = { id: NODE_ID, kind: 'channel', title: 'sealed', version: 1 }
  const post = (body: unknown) =>
    readableNamesRoute.POST!({ params, request: send('POST', path, { body }) })
  const list = (search = '') =>
    readableNamesRoute.GET!({ params, request: send('GET', path, { search }) })

  test('are listed and sealed for the asking member once every machine opens sealed names', async () => {
    await machineRuns(SEALED_NAMES_MINIMUM_SOFTWARE_VERSION)
    const after = `task:${NODE_ID}`
    expect(await snapshot(await list(`?after=${after}`))).toMatchObject({
      body: { next: null, records: [] },
      cacheControl: 'private, no-store',
      status: 200,
    })
    expect(callsNamed('listReadableNames')[0]!.args).toEqual([WORKSPACE_ID, PRINCIPAL, after])
    expect(await snapshot(await post({ records: [stored] }))).toMatchObject({
      body: { sealed: 1 },
      status: 200,
    })
    expect(callsNamed('resealNames')[0]!.args).toEqual([WORKSPACE_ID, PRINCIPAL, [stored]])
  })

  test('are left alone while a machine is too old, the keyring is missing or does not verify', async () => {
    await machineRuns('0.1.0')
    const tooOld = objectReply
    for (const reply of [tooOld, () => text(404, ''), () => json(200, { revision: 1 })]) {
      objectReply = reply
      expect((await list()).status).toBe(404)
      expect((await post({ records: [stored] })).status).toBe(404)
    }
    objectReply = () => text(500, '')
    expect((await list()).status).toBe(503)
    expect((await post({ records: [stored] })).status).toBe(503)
    expect(touched()).toEqual([])
  })

  test('are left alone by a request of another shape or without membership', async () => {
    await machineRuns(SEALED_NAMES_MINIMUM_SOFTWARE_VERSION)
    for (const search of ['?after=task', '?after=message:1', `?after=task:${NODE_ID}:x`])
      expect((await list(search)).status).toBe(400)
    for (const body of [
      '{',
      {},
      { records: [] },
      { records: Array.from({ length: 11 }, () => stored) },
      { records: [null] },
      { records: [{ ...stored, kind: 'message' }] },
      { records: [{ ...stored, id: 'x' }] },
      { records: [{ ...stored, version: '1' }] },
      { records: [{ ...stored, followUps: [null] }] },
    ])
      expect((await post(body)).status).toBe(400)
    failures.set('authorize', true)
    expect((await list()).status).toBe(404)
    expect((await post({ records: [stored] })).status).toBe(404)
    expect(touched()).toEqual([])
  })
})

describe('relay keyring', () => {
  const path = `${relayPath}/keyring`

  test('says a keyring may be reused only when the relay object itself says it guards it', async () => {
    const keyring = { revision: 3, workspaceId: CP_WORKSPACE }
    const read = async (headers: Record<string, string>) => {
      objectReply = () => Response.json(keyring, { headers })
      return (await snapshot(await keyringRoute.GET!({ request: send('GET', path), params }))).body
    }
    // An object that still runs the code from before a deploy says nothing.
    expect(await read({})).toEqual({ keyring })
    expect(await read({ 'x-pi-relay-keyring-guard': '1' })).toEqual({ keyring, guarded: true })
  })

  test('answers the stored keyring with private no-store caching, checking workspace.read', async () => {
    objectReply = () => json(200, { revision: 3, workspaceId: CP_WORKSPACE })
    const response = await keyringRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(response)).toEqual({
      body: { keyring: { revision: 3, workspaceId: CP_WORKSPACE } },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['workspace.read', WORKSPACE_ID])
  })

  test('answers keyring null when none is stored, 503 for an unreadable keyring or relay failure', async () => {
    objectReply = () => text(404, '')
    const none = await keyringRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(none)).toMatchObject({ body: { keyring: null }, status: 200 })
    // A device waiting for approval asks who can approve it: before a keyring, the first machine.
    const approvers = await keyringRoute.GET!({
      request: send('GET', `${path}?approvers=1`),
      params,
    })
    expect(await snapshot(approvers)).toMatchObject({
      body: {
        keyring: null,
        approvers: [{ deviceId: NODE.controlPlaneRuntimeNodeRefId, name: 'Desk' }],
        // No keyring is a plain no: there is no key to seal a name with.
        sealedNames: false,
      },
      status: 200,
    })
    objectReply = () => text(200, '[1,2]')
    const unreadable = await keyringRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(unreadable)).toMatchObject({ body: unavailable, status: 503 })
    objectReply = () => text(500, '')
    const broken = await keyringRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(broken)).toMatchObject({ body: unavailable, status: 503 })
  })

  test('reads the stored keyring once when it also names the approvers (adea#324)', async () => {
    objectReply = () => json(200, { revision: 3, workspaceId: CP_WORKSPACE })
    const response = await keyringRoute.GET!({
      request: send('GET', `${path}?approvers=1`),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: {
        keyring: { revision: 3, workspaceId: CP_WORKSPACE },
        // This stub keyring is unsigned, so the anchor machine alone can approve.
        approvers: [{ deviceId: NODE.controlPlaneRuntimeNodeRefId, name: 'Desk' }],
        // And whether names are sealed cannot be told, which is not a no.
        sealedNames: null,
      },
      status: 200,
    })
    // The keyring is read once; naming approvers also reads presence (8b5aa2e1e, recovery key).
    const reads = callsNamed('relayObject').map(({ args }) => args[1])
    expect(reads.filter((read) => read === '/keyring')).toEqual(['/keyring'])
    expect(reads.toSorted()).toEqual(['/keyring', '/presence'])
  })

  test('says that a server without a relay has no keyring, only to a read that asks for approvers', async () => {
    failures.set('noNamespace', true)
    const asked = await keyringRoute.GET!({ request: send('GET', `${path}?approvers=1`), params })
    expect(await snapshot(asked)).toMatchObject({
      body: { code: 'relay_not_configured' },
      status: 503,
    })
    const plain = await keyringRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(plain)).toMatchObject({ body: unavailable, status: 503 })
  })

  test('publishes the keyring: 202 when no machine is connected, the machine answer otherwise', async () => {
    // A keyring the workspace's first paired machine signed, as every machine verifies it.
    const genesis = await generateRelaySigningKeyPair('device')
    failures.set('primarySigningPublicKey', genesis.publicKey)
    objectReply = (target) => (target === '/keyring' ? text(404, '') : Response.json({}))
    const signed = (revision: number, signer = genesis) =>
      signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId: CP_WORKSPACE,
          revision,
          issuedAt: '2031-01-01T00:00:00.000Z',
          primaryDeviceId: NODE.controlPlaneRuntimeNodeRefId,
          primarySigningKeyId: signer.keyId,
          entries: [
            {
              senderKeyId: signer.keyId,
              kind: 'device',
              principalId: 'user:user-1',
              deviceId: NODE.controlPlaneRuntimeNodeRefId,
              signingPublicKey: signer.publicKey,
              approvedAt: '2031-01-01T00:00:00.000Z',
            },
          ],
        },
        signer
      )
    // A keyring no manager signed is never kept or handed on.
    const forged = await keyringRoute.PUT!({
      request: send('PUT', path, {
        body: await signed(4, await generateRelaySigningKeyPair('device')),
      }),
      params,
    })
    expect(await snapshot(forged)).toMatchObject({
      body: { code: 'RELAY_KEYRING_REFUSED' },
      status: 409,
    })
    expect(names()).not.toContain('publishRelayKeyring')
    const keyring = await signed(4)
    const offline = await keyringRoute.PUT!({
      request: send('PUT', path, { body: keyring }),
      params,
    })
    expect(await snapshot(offline)).toMatchObject({ body: { delivered: false }, status: 202 })
    expect(callsNamed('publishRelayKeyring')[0]!.args).toEqual([
      CP_WORKSPACE,
      JSON.stringify(keyring),
    ])
    keyringReply = () => ({ body: '{"accepted":true}', status: 201 })
    const answered = await keyringRoute.PUT!({
      request: send('PUT', path, { body: keyring }),
      params,
    })
    expect(await snapshot(answered)).toMatchObject({ body: { accepted: true }, status: 201 })
    // Once revision 5 is stored, an older revision is a rollback and is refused.
    const newer = JSON.stringify(await signed(5))
    objectReply = (target) => (target === '/keyring' ? text(200, newer) : Response.json({}))
    const rollback = await keyringRoute.PUT!({
      request: send('PUT', path, { body: keyring }),
      params,
    })
    expect(await snapshot(rollback)).toMatchObject({
      body: { code: 'RELAY_KEYRING_REFUSED' },
      status: 409,
    })
    expect(callsNamed('publishRelayKeyring')).toHaveLength(2)
    // A stored keyring that no longer verifies is never replaced unchecked: a lower revision, or
    // anything else, would follow it.
    const damaged = JSON.stringify({ ...JSON.parse(newer), signature: 'A'.repeat(86) })
    objectReply = (target) => (target === '/keyring' ? text(200, damaged) : Response.json({}))
    const overDamaged = await keyringRoute.PUT!({
      request: send('PUT', path, { body: await signed(6) }),
      params,
    })
    expect(await snapshot(overDamaged)).toMatchObject({
      body: { code: 'RELAY_KEYRING_REFUSED' },
      status: 409,
    })
    expect(callsNamed('publishRelayKeyring')).toHaveLength(2)
  })

  test('answers 400 for an empty, unreadable or foreign keyring, writing nothing', async () => {
    const empty = await keyringRoute.PUT!({ request: send('PUT', path, { body: '' }), params })
    expect(await snapshot(empty)).toMatchObject({ body: invalid, status: 400 })
    const unreadable = await keyringRoute.PUT!({
      request: send('PUT', path, { body: '{' }),
      params,
    })
    expect(await snapshot(unreadable)).toMatchObject({ body: invalid, status: 400 })
    const foreign = await keyringRoute.PUT!({
      request: send('PUT', path, { body: { revision: 1, workspaceId: 'other' } }),
      params,
    })
    expect(await snapshot(foreign)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('publishRelayKeyring')
  })
})

describe('relay content keys', () => {
  const path = `${relayPath}/content-keys`

  test('hands one recipient its wraps with private no-store caching, checking workspace.read', async () => {
    objectReply = () => json(200, { wraps: ['w1'] })
    const response = await contentKeyRoute.GET!({
      request: send('GET', `${path}/${SENDER_KEY_ID}`),
      params: { recipientKeyId: SENDER_KEY_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { wraps: ['w1'] },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['workspace.read', WORKSPACE_ID])
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      `/content-keys?recipient=${SENDER_KEY_ID}`,
      'GET',
    ])
  })

  test('answers 400 for a recipient key id that is not valid, 503 when the relay fails', async () => {
    const invalidKey = await contentKeyRoute.GET!({
      request: send('GET', `${path}/nope`),
      params: { recipientKeyId: 'nope', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(invalidKey)).toMatchObject({ body: invalid, status: 400 })
    objectReply = () => text(500, '')
    const broken = await contentKeyRoute.GET!({
      request: send('GET', `${path}/${SENDER_KEY_ID}`),
      params: { recipientKeyId: SENDER_KEY_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(broken)).toMatchObject({ body: unavailable, status: 503 })
  })

  test('keeps the primary device wraps (PUT, checking runtime.invoke) and answers 204', async () => {
    objectReply = () => new Response(null, { status: 204 })
    const wraps = JSON.stringify({ wraps: [] })
    const response = await contentKeysRoute.PUT!({
      request: send('PUT', path, { body: wraps }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: null,
      cacheControl: null,
      contentType: null,
      setCookie: null,
      status: 204,
    })
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['runtime.invoke', WORKSPACE_ID])
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      `/content-keys?workspace=${CP_WORKSPACE}`,
      'POST',
    ])
  })

  test('answers 400 for an empty or oversized publication, 400 when the relay refuses it, 503 otherwise', async () => {
    const empty = await contentKeysRoute.PUT!({ request: send('PUT', path, { body: '' }), params })
    expect(await snapshot(empty)).toMatchObject({ body: invalid, status: 400 })
    const huge = await contentKeysRoute.PUT!({
      request: send('PUT', path, { body: 'x'.repeat(256 * 1_024 + 1) }),
      params,
    })
    expect(await snapshot(huge)).toMatchObject({ body: invalid, status: 400 })
    objectReply = () => text(400, '')
    const refused = await contentKeysRoute.PUT!({
      request: send('PUT', path, { body: '{}' }),
      params,
    })
    expect(await snapshot(refused)).toMatchObject({ body: invalid, status: 400 })
    // Wraps no manager signed get an answer of their own; a desktop publishes again on its next round.
    objectReply = () => text(403, '')
    const unsigned = await contentKeysRoute.PUT!({
      request: send('PUT', path, { body: '{}' }),
      params,
    })
    expect(await snapshot(unsigned)).toMatchObject({
      body: { code: 'RELAY_CONTENT_KEY_WRAPS_REFUSED' },
      status: 403,
    })
    objectReply = () => text(200, '')
    const other = await contentKeysRoute.PUT!({
      request: send('PUT', path, { body: '{}' }),
      params,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 503 })
  })
})

describe('relay session approvals', () => {
  const path = `${relayPath}/session-approvals`

  test('lists the member own approval requests without caching headers', async () => {
    objectReply = () => json(200, { requests: [{ id: REQUEST_ID }] })
    const response = await approvalsRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(response)).toEqual({
      body: { requests: [{ id: REQUEST_ID }] },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      '/session-approvals?principal=user%3Auser-1',
      'GET',
    ])
  })

  test('lists every member requests for a manager, and refuses that to a member', async () => {
    objectReply = () => json(200, { requests: [] })
    const manager = await approvalsRoute.GET!({
      request: send('GET', path, { search: '?members=all' }),
      params,
    })
    expect(await snapshot(manager)).toMatchObject({ body: { requests: [] }, status: 200 })
    expect(callsNamed('authorizeWorkspace').map((call) => call.args[0])).toEqual([
      'workspace.read',
      'workspace.update',
    ])
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      '/session-approvals?all=1',
      'GET',
    ])
    failures.set('denyUpdate', true)
    const member = await approvalsRoute.GET!({
      request: send('GET', path, { search: '?members=all' }),
      params,
    })
    expect(await snapshot(member)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 503 when the listing does not answer 200', async () => {
    objectReply = () => text(500, '')
    const response = await approvalsRoute.GET!({ request: send('GET', path), params })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 503 })
  })

  test('asks for an approval: 201 with the relay body, 400, 429 and 503 refusals', async () => {
    objectReply = () => json(201, { id: REQUEST_ID, state: 'pending' })
    const created = await approvalsRoute.POST!({
      request: send('POST', path, { body: { keyId: SENDER_KEY_ID } }),
      params,
    })
    expect(await snapshot(created)).toEqual({
      body: { id: REQUEST_ID, state: 'pending' },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    const long = await approvalsRoute.POST!({
      request: send('POST', path, { body: 'x'.repeat(1_025) }),
      params,
    })
    expect(await snapshot(long)).toMatchObject({ body: invalid, status: 400 })
    objectReply = () => text(400, '')
    const refused = await approvalsRoute.POST!({
      request: send('POST', path, { body: '{}' }),
      params,
    })
    expect(await snapshot(refused)).toMatchObject({ body: invalid, status: 400 })
    objectReply = () => text(429, '')
    const full = await approvalsRoute.POST!({
      request: send('POST', path, { body: '{}' }),
      params,
    })
    expect(await snapshot(full)).toMatchObject({
      body: { code: 'RELAY_APPROVALS_FULL' },
      status: 429,
    })
    objectReply = () => text(200, '')
    const other = await approvalsRoute.POST!({
      request: send('POST', path, { body: '{}' }),
      params,
    })
    expect(await snapshot(other)).toMatchObject({ body: unavailable, status: 503 })
  })

  const askForMachine = (deviceId: string, signingPublicKey: string) =>
    approvalsRoute.POST!({
      request: send('POST', path, {
        body: {
          label: 'Office laptop',
          deviceId,
          signingPublicKey,
          encryptionPublicKey: Buffer.alloc(32, 9).toString('base64url'),
          encryptionKeySignature: Buffer.alloc(64, 10).toString('base64url'),
        },
      }),
      params,
    })

  test('refuses a machine approval request whose key is not the named machine own signing key', async () => {
    const key = Buffer.alloc(32, 8).toString('base64url')
    failures.set('primarySigningPublicKey', key)
    objectReply = () => json(201, { id: REQUEST_ID, state: 'pending' })
    const own = NODE.controlPlaneRuntimeNodeRefId
    const otherKey = Buffer.alloc(32, 7).toString('base64url')
    expect(await snapshot(await askForMachine(own, otherKey))).toMatchObject({
      body: invalid,
      status: 400,
    })
    expect((await askForMachine(`rnr_${'3'.repeat(26)}`, key)).status).toBe(400)
    expect(callsNamed('relayObject')).toEqual([])
    expect((await askForMachine(own, key)).status).toBe(201)
  })

  test('takes the request a paired desktop sends, and no longer once its key was replaced', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
    // Pairing answers this reference only while the machine's own signing key is the current one.
    failures.set('primarySigningPublicKey', identity.signingPublicKey)
    let body: Record<string, unknown> = {}
    objectReply = () =>
      json(201, {
        ...body,
        requestId: REQUEST_ID,
        principalId: 'user:user-1',
        requestedAt: '2031-01-01T00:00:00.000Z',
        expiresAt: '2031-01-01T00:10:00.000Z',
      })
    const statuses: number[] = []
    const ask = (retryRequestId?: string) =>
      requestRelayDeviceApproval({
        cloudOrigin: 'https://adea.test',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE_ID,
        statePath: '/unused/keyring.json',
        identity,
        pairing: {
          runtimeNodeRefId: NODE.controlPlaneRuntimeNodeRefId,
          controlPlaneWorkspaceId: CP_WORKSPACE,
          relay: {
            principalId: 'user:user-1',
            primaryDeviceId: `rnr_${'3'.repeat(26)}`,
            primarySigningPublicKey: Buffer.alloc(32, 5).toString('base64url'),
          },
        } as never,
        label: 'Studio desktop',
        ...(retryRequestId ? { retryRequestId } : {}),
        fetchImpl: (async (url: string, init: RequestInit) => {
          body = JSON.parse(String(init.body))
          const { pathname, search } = new URL(url)
          const response = await approvalsRoute.POST!({
            request: send('POST', pathname, { body, search }),
            params,
          })
          statuses.push(response.status)
          return response
        }) as typeof fetch,
      })
    expect(await ask()).toMatchObject({ requestId: REQUEST_ID })
    expect(await ask(REQUEST_ID)).toMatchObject({ requestId: REQUEST_ID })
    failures.set('primarySigningPublicKey', Buffer.alloc(32, 8).toString('base64url'))
    expect(await ask()).toBe('refused')
    expect(statuses).toEqual([201, 201, 400])
  })

  test('closes an approval request for the member, 400 for a bad id or principal', async () => {
    objectReply = () => new Response(null, { status: 204 })
    const own = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/${REQUEST_ID}`),
      params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(own)).toMatchObject({ body: { closed: true }, status: 200 })
    expect(callsNamed('relayObject')[0]!.args).toEqual([
      CP_WORKSPACE,
      `/session-approvals?principal=user%3Auser-1&request=${REQUEST_ID}`,
      'DELETE',
    ])
    const badId = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/short`),
      params: { requestId: 'short', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badId)).toMatchObject({ body: invalid, status: 400 })
    const badPrincipal = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/${REQUEST_ID}?principal=nope`, {}),
      params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badPrincipal)).toMatchObject({ body: invalid, status: 400 })
  })

  test('keeps only a denial a manager device signed for the exact device request', async () => {
    const primary = await generateRelaySigningKeyPair('device')
    failures.set('primarySigningPublicKey', primary.publicKey)
    const approval = {
      requestId: REQUEST_ID,
      principalId: 'user:user-1',
      deviceId: 'rnr_01JABCDEF0123456789ABCDEFJ',
      label: 'Office laptop',
      signingPublicKey: Buffer.alloc(32, 8).toString('base64url'),
      encryptionPublicKey: Buffer.alloc(32, 9).toString('base64url'),
      encryptionKeySignature: Buffer.alloc(64, 10).toString('base64url'),
      requestedAt: '2031-01-01T00:00:00.000Z',
      expiresAt: '2031-01-01T00:10:00.000Z',
    }
    const sign = async (workspaceId: string) =>
      encodeBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            primary.privateKey,
            piRelayDeviceDenialSigningInput(workspaceId, approval)
          )
        )
      )
    objectReply = (_path, init) =>
      init?.method === 'PUT' ? new Response(null, { status: 204 }) : json(200, approval)
    const submit = (signature: string) =>
      approvalRoute.PUT!({
        request: send('PUT', `${path}/${REQUEST_ID}`, { body: signature }),
        params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
      })
    expect((await submit(await sign('different-workspace'))).status).toBe(400)
    expect(approvalCalls()).toEqual(['GET'])
    // A denial signed by a key that does not manage the keyring is refused too.
    const stranger = await generateRelaySigningKeyPair('device')
    const forged = encodeBase64Url(
      new Uint8Array(
        await crypto.subtle.sign(
          'Ed25519',
          stranger.privateKey,
          piRelayDeviceDenialSigningInput(CP_WORKSPACE, approval)
        )
      )
    )
    expect((await submit(forged)).status).toBe(400)
    expect(approvalCalls()).toEqual(['GET', 'GET'])
    expect(await snapshot(await submit(await sign(CP_WORKSPACE)))).toMatchObject({
      body: { denied: true },
      status: 200,
    })
    expect(approvalCalls()).toEqual(['GET', 'GET', 'GET', 'PUT'])
  })

  test("closes another member's request only for a manager, 404 for a member", async () => {
    objectReply = () => new Response(null, { status: 204 })
    const other = `?principal=user%3Aother-user`
    failures.set('denyUpdate', true)
    const refusedMember = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/${REQUEST_ID}${other}`),
      params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(refusedMember)).toMatchObject({ body: unavailable, status: 404 })
    failures.delete('denyUpdate')
    const manager = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/${REQUEST_ID}${other}`),
      params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(manager)).toMatchObject({ body: { closed: true }, status: 200 })
    expect(callsNamed('relayObject')[0]!.args[1]).toBe(
      `/session-approvals?principal=user%3Aother-user&request=${REQUEST_ID}`
    )
  })

  test('answers 404 for a missing request, 503 for any other relay failure on close', async () => {
    objectReply = () => text(404, '')
    const missing = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/${REQUEST_ID}`),
      params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
    objectReply = () => text(500, '')
    const broken = await approvalRoute.DELETE!({
      request: send('DELETE', `${path}/${REQUEST_ID}`),
      params: { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(broken)).toMatchObject({ body: unavailable, status: 503 })
  })
})

describe('relay lead intent', () => {
  const path = `${relayPath}/lead-turns/${INTENT_ID}/relay-intent`
  const intentParams = { intentId: INTENT_ID, workspaceId: WORKSPACE_ID }

  test('hands the admitted intent to its author with private no-store caching', async () => {
    const response = await leadIntentRoute.GET!({
      request: send('GET', path),
      params: intentParams,
    })
    expect(await snapshot(response)).toEqual({
      body: {
        admittedAt: '2031-01-01T00:00:00.000Z',
        conversationRef: CONVERSATION_REF,
        intent: { intent: 'sealed-intent' },
      },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['runtime.invoke', WORKSPACE_ID])
  })

  test('includes the conversation project beside the intent when the turn has one', async () => {
    productOverride = { conversationProjectId: 'project-1' }
    const response = await leadIntentRoute.GET!({
      request: send('GET', path),
      params: intentParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: {
        admittedAt: '2031-01-01T00:00:00.000Z',
        conversationProjectId: 'project-1',
        conversationRef: CONVERSATION_REF,
        intent: { intent: 'sealed-intent' },
      },
      status: 200,
    })
  })

  test('in a group, each person who asks has a session of their own', async () => {
    const own = await conversationSessionRef(WORKSPACE_ID, CHANNEL_ID, PRINCIPAL.userId)
    expect(own).toMatch(/^conv_[0-9a-f]{64}$/)
    expect(own).not.toBe(await conversationSessionRef(WORKSPACE_ID, CHANNEL_ID, 'someone-else'))
    // The direct chat the group was before keeps a session the group never reaches.
    expect(own).not.toBe(CONVERSATION_REF)
    productOverride = { inGroup: true }
    const response = await leadIntentRoute.GET!({
      request: send('GET', path),
      params: intentParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: { conversationRef: own }, status: 200 })
    // Another Agent of the group keeps a session apart from the lead's, and names what asked it.
    const asked = await conversationSessionRef(
      WORKSPACE_ID,
      CHANNEL_ID,
      PRINCIPAL.userId,
      'agent-ada'
    )
    expect(asked).not.toBe(own)
    productOverride = {
      agentId: 'agent-ada',
      inGroup: true,
      ownPrompt: true,
      triggerMessageId: 'asked-by',
    }
    expect(
      await snapshot(
        await leadIntentRoute.GET!({ request: send('GET', path), params: intentParams })
      )
    ).toMatchObject({
      body: { conversationRef: asked, triggerMessageId: 'asked-by' },
      status: 200,
    })
  })

  test('answers 404 for an invalid intent id, a fenced turn, a stale turn, or no evidence', async () => {
    const badId = await leadIntentRoute.GET!({
      request: send('GET', `${relayPath}/lead-turns/x/relay-intent`),
      params: { intentId: 'x', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badId)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('withCurrentLeadTurnProduct')
    failures.set('fenced', true)
    const fenced = await leadIntentRoute.GET!({ request: send('GET', path), params: intentParams })
    expect(await snapshot(fenced)).toMatchObject({ body: unavailable, status: 404 })
    failures.clear()
    failures.set('noIntent', true)
    const none = await leadIntentRoute.GET!({ request: send('GET', path), params: intentParams })
    expect(await snapshot(none)).toMatchObject({ body: unavailable, status: 404 })
    failures.clear()
    productOverride = { workspaceId: 'other-workspace' }
    const foreign = await leadIntentRoute.GET!({
      request: send('GET', path),
      params: intentParams,
    })
    expect(await snapshot(foreign)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 404 for the lead turn refusals it treats as not current, and rethrows any other failure', async () => {
    failures.set('product', new Error('Lead turn version conflict'))
    const conflict = await leadIntentRoute.GET!({
      request: send('GET', path),
      params: intentParams,
    })
    expect(await snapshot(conflict)).toMatchObject({ body: unavailable, status: 404 })
    failures.set('product', new Error('Lead turn unavailable'))
    const gone = await leadIntentRoute.GET!({ request: send('GET', path), params: intentParams })
    expect(await snapshot(gone)).toMatchObject({ body: unavailable, status: 404 })
    failures.set('product', new Error('database down'))
    await expect(
      leadIntentRoute.GET!({ request: send('GET', path), params: intentParams })
    ).rejects.toThrow('database down')
  })
})

function answers(operation = REFUSAL_KEY, status = 409, body: unknown = REFUSAL_BODY) {
  attestedAnswers = new Map([[operation, { body, status }]])
  attestedEvidence = new Map([[operation, { signed: true }]])
}

describe('relay lead-turn step', () => {
  const path = `${relayPath}/lead-turns/${INTENT_ID}/relay`
  const stepParams = (step: string) => ({ intentId: INTENT_ID, step, workspaceId: WORKSPACE_ID })
  const stepBody = { answers: {} }

  test('records the status step and answers its payload with private no-store caching', async () => {
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(response)).toEqual({
      body: { leadTurn: { state: 'status' } },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callsNamed('createLeadTurnProduct')[0]!.args).toEqual(['rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA'])
  })

  test('runs each lead step on the machine that answered, returning its payload shape', async () => {
    for (const step of ['prepare', 'dispatch', 'cancel']) {
      const response = await leadStepRoute.POST!({
        request: send('POST', `${path}/${step}`, { body: stepBody }),
        params: stepParams(step),
      })
      expect(await snapshot(response)).toMatchObject({
        body: { leadTurn: { state: expect.any(String) } },
        status: 200,
      })
    }
    const progress = await leadStepRoute.POST!({
      request: send('POST', `${path}/progress`, { body: { afterSequence: 4 } }),
      params: stepParams('progress'),
    })
    expect(await snapshot(progress)).toMatchObject({ body: { events: [] }, status: 200 })
    expect(callsNamed('service.progress')[0]!.args[1]).toBe(4)
    expect(callsNamed('readLeadTurnStatusRecord')).toHaveLength(1)
    const badProgress = await leadStepRoute.POST!({
      request: send('POST', `${path}/progress`, { body: { afterSequence: -1 } }),
      params: stepParams('progress'),
    })
    expect(await snapshot(badProgress)).toMatchObject({ body: invalid, status: 400 })
  })

  test('runs the child steps for a valid delegation, answering 400 for one that is not', async () => {
    const target = await leadStepRoute.POST!({
      request: send('POST', `${path}/child-target`, { body: { delegationId: DELEGATION_ID } }),
      params: stepParams('child-target'),
    })
    expect(await snapshot(target)).toMatchObject({ body: { target: 'child' }, status: 200 })
    const cancelled = await leadStepRoute.POST!({
      request: send('POST', `${path}/child-cancel`, { body: { delegationId: DELEGATION_ID } }),
      params: stepParams('child-cancel'),
    })
    expect(await snapshot(cancelled)).toMatchObject({ body: { cancelled: true }, status: 200 })
    const published = await leadStepRoute.POST!({
      request: send('POST', `${path}/child-publication`, { body: stepBody }),
      params: stepParams('child-publication'),
    })
    expect(await snapshot(published)).toMatchObject({ body: { published: true }, status: 200 })
    const noDelegation = await leadStepRoute.POST!({
      request: send('POST', `${path}/child-target`, { body: { delegationId: 'dlg_nope' } }),
      params: stepParams('child-target'),
    })
    expect(await snapshot(noDelegation)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers the children page, 400 for a page the Control Plane schema refuses', async () => {
    const page = await leadStepRoute.POST!({
      request: send('POST', `${path}/children`, { body: { page: {} } }),
      params: stepParams('children'),
    })
    expect(await snapshot(page)).toMatchObject({ body: { children: [] }, status: 200 })
    const badPage = await leadStepRoute.POST!({
      request: send('POST', `${path}/children`, { body: { page: { limit: 'many' } } }),
      params: stepParams('children'),
    })
    expect(await snapshot(badPage)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 404 for an unknown step or intent before reading the body', async () => {
    const unknownStep = await leadStepRoute.POST!({
      request: send('POST', `${path}/restart`, { body: stepBody }),
      params: stepParams('restart'),
    })
    expect(await snapshot(unknownStep)).toMatchObject({ body: unavailable, status: 404 })
    const badIntent = await leadStepRoute.POST!({
      request: send('POST', `${relayPath}/lead-turns/x/relay/status`, { body: stepBody }),
      params: { intentId: 'x', step: 'status', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badIntent)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('attestedLeadAnswers')
  })

  test('answers 400 for an unreadable body or answers that do not attest, writing nothing', async () => {
    const unreadable = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: '[]' }),
      params: stepParams('status'),
    })
    expect(await snapshot(unreadable)).toMatchObject({ body: invalid, status: 400 })
    failures.set('unattested', true)
    const unattested = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(unattested)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('createLeadTurnProduct')
  })

  test('refuses an answer from a machine other than the one that prepared the turn, with 409', async () => {
    failures.set('boundElsewhere', true)
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'LEAD_TURN_MACHINE_MISMATCH' },
      status: 409,
    })
  })

  test('treats an unreadable binding as unbound and continues with the answering machine', async () => {
    failures.set('bindRead', new Error('binding down'))
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(response)).toMatchObject({
      body: { leadTurn: { state: 'status' } },
      status: 200,
    })
  })

  test('retains an attested publication refusal and answers 409 PUBLICATION_WITHHELD', async () => {
    answers()
    failures.set('invoke', { name: REFUSAL_KEY, only: 'status' })
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(response)).toEqual({
      body: { code: 'PUBLICATION_WITHHELD', retained: true },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 409,
    })
    expect(callsNamed('retainLeadPublicationRefusal')).toHaveLength(1)
    expect(callsNamed('retainLeadPublicationRefusal')[0]!.args[3]).toMatchObject({
      deviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
      refusal: { code: 'PI_LEAD_PUBLICATION_REFUSED', reasonCode: 'PUBLICATION_STALE' },
    })
  })

  test('answers the snapshot when a refusal was retained inside a publication that still succeeded', async () => {
    answers()
    failures.set('invoke', { name: REFUSAL_KEY, only: 'status', swallow: true })
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(response)).toMatchObject({
      body: { leadTurn: { snapshot: true } },
      status: 200,
    })
    expect(callsNamed('retainLeadPublicationRefusal')).toHaveLength(1)
  })

  test('retains a child publication refusal for the delegation it names', async () => {
    answers(`${CHILD_REFUSAL_KEY}#${DELEGATION_ID}`, 409, CHILD_REFUSAL_BODY)
    failures.set('invoke', {
      delegationId: DELEGATION_ID,
      name: CHILD_REFUSAL_KEY,
      only: 'publishChildren',
    })
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/child-publication`, { body: stepBody }),
      params: stepParams('child-publication'),
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'PUBLICATION_WITHHELD', retained: true },
      status: 409,
    })
    expect(callsNamed('retainLeadPublicationRefusal')[0]!.args[3]).toMatchObject({
      delegationId: DELEGATION_ID,
      refusal: { code: 'PI_CHILD_PUBLICATION_REFUSED' },
    })
  })

  test('answers 404 for a refusal that is not retained for this step, and when retention fails', async () => {
    answers()
    failures.set('invoke', { name: REFUSAL_KEY, only: 'prepare' })
    const notForStep = await leadStepRoute.POST!({
      request: send('POST', `${path}/prepare`, { body: stepBody }),
      params: stepParams('prepare'),
    })
    expect(await snapshot(notForStep)).toMatchObject({ body: unavailable, status: 404 })
    expect(callsNamed('retainLeadPublicationRefusal')).toHaveLength(0)
    failures.clear()
    answers()
    failures.set('invoke', { name: REFUSAL_KEY, only: 'status' })
    failures.set('retain', new Error('retention down'))
    const unretained = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(unretained)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 404 for a failure that retained nothing, rethrowing nothing', async () => {
    failures.set('service.status', new Error('runtime down'))
    const response = await leadStepRoute.POST!({
      request: send('POST', `${path}/status`, { body: stepBody }),
      params: stepParams('status'),
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('runtime-node envelope relay', () => {
  const path = `/api/v1/workspaces/${WORKSPACE_ID}/runtime-nodes/${NODE_ID}/relay`
  const nodeParams = { runtimeNodeId: NODE_ID, workspaceId: WORKSPACE_ID }
  const envelope = {
    targetDeviceId: 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
    workspaceId: CP_WORKSPACE,
    frame: 'sealed',
  }

  test('answers the machine answer unchanged with its status', async () => {
    envelopeReply = () => ({ body: '{"ok":1}', kind: 'answered', status: 201 })
    const response = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope, search: '?queue=1' }),
      params: nodeParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { ok: 1 },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    expect(callsNamed('relayEnvelope')[0]!.args).toEqual([
      CP_WORKSPACE,
      'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
      true,
    ])
  })

  test('names the keyring revision a session reused to the relay, and answers 409 when it is not the newest', async () => {
    envelopeReply = () => ({ kind: 'keyring_stale' })
    const stale = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope, search: '?keyring=7' }),
      params: nodeParams,
    })
    expect(await snapshot(stale)).toMatchObject({
      body: { code: 'RELAY_KEYRING_STALE' },
      status: 409,
    })
    expect(callsNamed('relayEnvelope')[0]!.args).toEqual([
      CP_WORKSPACE,
      'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA',
      false,
      7,
    ])
    // A revision that is not one is refused, never sent on as if none was named.
    for (const search of ['?keyring=', '?keyring=0', '?keyring=x']) {
      const bad = await envelopeRoute.POST!({
        request: send('POST', path, { body: envelope, search }),
        params: nodeParams,
      })
      expect(await snapshot(bad)).toMatchObject({ body: invalid, status: 400 })
    }
    expect(callsNamed('relayEnvelope')).toHaveLength(1)
  })

  test('answers 202 when the envelope is queued, 409 when it is not queued or the machine is offline', async () => {
    envelopeReply = () => ({ expiresAt: '2031-01-02T00:00:00.000Z', kind: 'queued' })
    const queued = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(queued)).toMatchObject({
      body: { code: 'RELAY_DEVICE_OFFLINE', expiresAt: '2031-01-02T00:00:00.000Z', queued: true },
      status: 202,
    })
    envelopeReply = () => ({ code: 'PI_NOT_QUEUED', kind: 'not_queued' })
    const refused = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(refused)).toMatchObject({
      body: { code: 'RELAY_DEVICE_OFFLINE', queued: false, reason: 'PI_NOT_QUEUED' },
      status: 409,
    })
    envelopeReply = () => ({ kind: 'offline' })
    const offline = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(offline)).toMatchObject({
      body: { code: 'RELAY_DEVICE_OFFLINE', queued: false },
      status: 409,
    })
  })

  test('answers 502 when the machine sent no answer, and rethrows any other relay failure', async () => {
    envelopeReply = () => {
      throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
    }
    const lost = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(lost)).toMatchObject({
      body: { code: 'RELAY_UNAVAILABLE' },
      status: 502,
    })
    envelopeReply = () => {
      throw new Error('relay exploded')
    }
    await expect(
      envelopeRoute.POST!({ request: send('POST', path, { body: envelope }), params: nodeParams })
    ).rejects.toThrow('relay exploded')
  })

  test('answers 400 for an unreadable, foreign or unpaired envelope, 404 for an unknown node', async () => {
    const empty = await envelopeRoute.POST!({
      request: send('POST', path, { body: '' }),
      params: nodeParams,
    })
    expect(await snapshot(empty)).toMatchObject({ body: invalid, status: 400 })
    const foreign = await envelopeRoute.POST!({
      request: send('POST', path, { body: { ...envelope, workspaceId: 'other' } }),
      params: nodeParams,
    })
    expect(await snapshot(foreign)).toMatchObject({ body: invalid, status: 400 })
    failures.set('nodeMissing', true)
    const missing = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
    failures.clear()
    failures.set('nodeRevoked', true)
    const revoked = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(revoked)).toMatchObject({ body: invalid, status: 400 })
    expect(names()).not.toContain('relayEnvelope')
  })

  test('answers 404 before the principal when either id is malformed, and 404 when runtime.invoke is denied', async () => {
    const malformed = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: { runtimeNodeId: 'nope', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(malformed)).toMatchObject({ body: unavailable, status: 404 })
    expect(names()).not.toContain('resolveWorkspacePrincipal')
    failures.set('authorize', true)
    const denied = await envelopeRoute.POST!({
      request: send('POST', path, { body: envelope }),
      params: nodeParams,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('relay boundary', () => {
  test('every relay route answers 403 from the desktop origin guard before resolving the principal', async () => {
    const guarded = { desktop: true, origin: 'https://evil.test' }
    const responses = [
      await presenceRoute.GET!({ request: send('GET', relayPath, guarded), params }),
      await keyringRoute.PUT!({
        request: send('PUT', relayPath, { ...guarded, body: {} }),
        params,
      }),
      await leadStepRoute.POST!({
        request: send('POST', relayPath, { ...guarded, body: {} }),
        params: { intentId: INTENT_ID, step: 'status', workspaceId: WORKSPACE_ID },
      }),
    ]
    expect(responses.map((response) => response.status)).toEqual([403, 403, 403])
    expect(names()).not.toContain('resolveWorkspacePrincipal')
  })
})
