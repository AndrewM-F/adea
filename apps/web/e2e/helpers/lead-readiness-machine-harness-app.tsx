import { Toaster } from '@adea-ai/ui/components/ui/toast'
import './harness.css'
import { AgentHqApiClient } from '@adea-ai/api-client'
import type { RelayDeviceAnswer } from '@adea-ai/api-client/relay-device-fetch'
import { createRelayModelConnections } from '@adea-ai/api-client/relay-model-connections'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import {
  FirstRunOnboarding,
  type FirstRunConversation,
  type FirstRunFacts,
} from '@adea-ai/dev-view/chat'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { render } from '@solidjs/web'

import LeadModelPane from '../../../../packages/workspace-ui/src/lead-model-pane'
import ProvidersPane from '../../../../packages/workspace-ui/src/providers-pane'

/** A harness install that is already done, for a host whose harness is ready. */
const readyHarness = (harnessId: string) =>
  ({ harnessId, state: 'ready', observedAt: new Date().toISOString() }) as never

/**
 * Before-key readiness and key-revoke no-fallback (#1214, #1211) on the machine-relay path.
 *
 * The real Providers and Agent models sections (with the real lead status inside) run over the
 * real API client. Model connections reach the workspace's machine only through
 * `createRelayModelConnections`, the production relay client, so every model read and change is a
 * Control Plane envelope the machine answers. The machine here is a fake: it holds provider keys in
 * its vault, asks a fake provider whether each key's account is good, and answers the envelopes
 * with the same shapes the device pi-host answers. Nothing leaves the page.
 */

const ADEA_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000bb'
const CP_WORKSPACE_ID = `wsp_${'0'.repeat(26)}`

/** The fake provider catalog: each provider's account serves exactly these models. */
const PROVIDER_MODELS: Record<string, readonly string[]> = {
  openai: ['gpt-fixture'],
  anthropic: ['claude-fixture'],
}

type VaultKey = {
  credentialId: string
  provider: string
  connectorRef: string
  secret: string
  status: 'active' | 'revoked'
  revision: number
  createdAt: string
  revokedAt?: string
}

type MachineConnection = {
  connectionRef: string
  credentialRef: string
  provider: string
  revision: number
  status: 'active' | 'revoked'
}

type Choice = { connectionRef: string; providerModel: string }

type Envelope = {
  operation: string
  path: string
  requestId?: string
  parameters?: unknown
  payload?: unknown
}

type MachineState = {
  approved: boolean
  keys: VaultKey[]
  connections: MachineConnection[]
  defaults: { revision: number; lead?: Choice; child?: Choice; direct?: Choice }
  /** Every Control Plane envelope the machine answered, in order. */
  envelopes: Envelope[]
  /** Every body this page sent to Adea's own routes. */
  adeaBodies: string[]
  /** Every body this page received from Adea's routes and from the machine. */
  answers: string[]
  /** Account checks against the fake provider. The fake provider has no inference path. */
  providerAccountChecks: number
  conversations: number
}

const state: MachineState = {
  approved: true,
  keys: [],
  connections: [],
  defaults: { revision: 0 },
  envelopes: [],
  adeaBodies: [],
  answers: [],
  providerAccountChecks: 0,
  conversations: 0,
}

const lead = {
  createdAt: '2026-10-31T00:00:00.000Z',
  id: 'agent-lead-machine',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  name: 'Workspace lead',
  presentationMetadata: {},
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    state: 'available',
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  },
  projectId: null,
  revision: 0,
  roleSummary: 'Coordinates work in this workspace',
  updatedAt: '2026-10-31T00:00:00.000Z',
  workspaceId: ADEA_WORKSPACE_ID,
}

let sequence = 0
function credentialId(): string {
  sequence += 1
  return `crd_${String(sequence).padStart(26, '0')}`
}
function connectionRef(): string {
  sequence += 1
  return `mconn_${sequence.toString(16).padStart(32, '0')}`
}

/** The fake provider: an account check passes for an active key on a known provider. */
function providerAccountReady(key: VaultKey | undefined): boolean {
  state.providerAccountChecks += 1
  return Boolean(key && key.status === 'active' && PROVIDER_MODELS[key.provider])
}

function keyView(key: VaultKey) {
  const { secret: _secret, ...view } = key
  return view
}

function connectionView(connection: MachineConnection) {
  return {
    connectionRef: connection.connectionRef,
    revision: connection.revision,
    provider: connection.provider,
    accountRef: `${connection.provider}-account`,
    authKind: 'api_key',
    fundingSource: 'byo_api',
    status: connection.status,
    workspaceId: CP_WORKSPACE_ID,
  }
}

/** Readiness is the machine's own check of the key behind the connection, per model. */
function connectionModels(connection: MachineConnection) {
  const key = state.keys.find((item) => item.credentialId === connection.credentialRef)
  const ready = providerAccountReady(key)
  return (PROVIDER_MODELS[connection.provider] ?? []).map((providerModel) => ({
    providerModel,
    readiness: ready
      ? { ready: true, reasonCode: 'READY' }
      : { ready: false, reasonCode: 'CREDENTIAL_REVOKED' },
  }))
}

function machineData(envelope: Envelope): Record<string, unknown> | { refuse: string } {
  const payload = (envelope.payload ?? {}) as Record<string, unknown>
  switch (envelope.operation) {
    case 'model-connections.list':
      return {
        connections: state.connections.map((connection) => ({
          connection: connectionView(connection),
          models: connectionModels(connection),
        })),
      }
    case 'model-connections.create': {
      const key = state.keys.find((item) => item.credentialId === payload.credentialRef)
      if (!key || key.revision !== payload.credentialRevision || !providerAccountReady(key))
        return { refuse: 'CREDENTIAL_UNAVAILABLE' }
      const connection: MachineConnection = {
        connectionRef: connectionRef(),
        credentialRef: key.credentialId,
        provider: key.provider,
        revision: 1,
        status: 'active',
      }
      state.connections.push(connection)
      return { connection: connectionView(connection) }
    }
    case 'model-connections.revoke': {
      const connection = state.connections.find(
        (item) => item.connectionRef === payload.connectionRef
      )
      if (!connection) return { refuse: 'CONNECTION_UNKNOWN' }
      connection.status = 'revoked'
      connection.revision += 1
      return { connection: connectionView(connection) }
    }
    case 'model-defaults.get':
      // A machine with no saved defaults answers null, as the device pi-host does.
      return {
        defaults:
          state.defaults.revision === 0
            ? null
            : { workspaceId: CP_WORKSPACE_ID, ...state.defaults },
      }
    case 'model-defaults.set': {
      if (payload.expectedRevision !== state.defaults.revision)
        return { refuse: 'DEFAULTS_REVISION_CONFLICT' }
      const next = { ...state.defaults, revision: state.defaults.revision + 1 }
      for (const role of ['lead', 'child', 'direct'] as const)
        if (payload[role]) next[role] = payload[role] as Choice
      state.defaults = next
      return { defaults: { workspaceId: CP_WORKSPACE_ID, ...state.defaults } }
    }
    default:
      return { refuse: 'OPERATION_NOT_SERVED' }
  }
}

/** The machine's end of the device relay: one Control Plane envelope in, one answer out. */
async function machineCall(request: { path: string; body?: unknown }): Promise<RelayDeviceAnswer> {
  const body = (request.body ?? {}) as Record<string, unknown>
  const envelope: Envelope = {
    operation: String(body.operation),
    path: request.path,
    requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
    parameters: body.parameters,
    payload: body.payload,
  }
  state.envelopes.push(JSON.parse(JSON.stringify(envelope)) as Envelope)
  const attestation = { result: { answered: state.envelopes.length }, plaintext: 'machine' }
  const data = machineData(envelope)
  const reply =
    'refuse' in data
      ? { status: 409, body: { code: data.refuse }, attestation }
      : {
          status: 200,
          body: { requestId: body.requestId, correlation: body.correlation, data },
          attestation,
        }
  state.answers.push(JSON.stringify(reply.body))
  return reply
}

function json(body: unknown, status = 200): Response {
  const text = JSON.stringify(body)
  state.answers.push(text)
  return new Response(text, { status, headers: { 'content-type': 'application/json' } })
}

/**
 * Adea's own routes as this page sees them: the lead read, and the provider-key calls the desktop
 * forwards to its machine's vault. No hosted model-connections route exists.
 */
const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://fake.test')
  const method = (init?.method ?? 'GET').toUpperCase()
  if (init?.body) state.adeaBodies.push(String(init.body))
  if (url.pathname.endsWith('/agents/lead')) return json({ lead })
  const keys = /\/workspaces\/[^/]+\/provider-keys(?:\/([^/]+)\/(revoke))?$/.exec(url.pathname)
  if (keys && method === 'GET' && !keys[1])
    return json({ canManage: true, connections: state.keys.map(keyView) })
  if (keys && method === 'POST' && !keys[1]) {
    const draft = JSON.parse(String(init?.body)) as { provider: string; secret: string }
    if (!PROVIDER_MODELS[draft.provider])
      return json({ code: 'provider_unsupported', message: 'Provider not supported' }, 422)
    const key: VaultKey = {
      credentialId: credentialId(),
      provider: draft.provider,
      connectorRef: `connector:${draft.provider}`,
      secret: draft.secret,
      status: 'active',
      revision: 1,
      createdAt: '2026-10-31T00:00:00.000Z',
    }
    state.keys.push(key)
    return json({ connection: keyView(key) }, 201)
  }
  if (keys && method === 'POST' && keys[2] === 'revoke') {
    const key = state.keys.find((item) => item.credentialId === decodeURIComponent(keys[1]!))
    if (!key) return json({ code: 'not_found' }, 404)
    key.status = 'revoked'
    key.revision += 1
    key.revokedAt = '2026-10-31T00:01:00.000Z'
    return json({ connection: keyView(key) })
  }
  return json({ code: 'not_found', message: `no route ${method} ${url.pathname}` }, 404)
}

const client = new AgentHqApiClient({ baseUrl: '/api', fetchImpl: fakeFetch as typeof fetch })
const machineModels = createRelayModelConnections({
  call: machineCall as Parameters<typeof createRelayModelConnections>[0]['call'],
  workspaceId: CP_WORKSPACE_ID,
  adeaWorkspaceId: ADEA_WORKSPACE_ID,
  canManage: true,
})

const params = new URLSearchParams(window.location.search)
state.approved = params.get('machine') !== 'none'
// Without an approved relay the session has no machine models: reads refuse before any request.
client.useMachineModelConnections(ADEA_WORKSPACE_ID, state.approved ? machineModels : null)

const facts: FirstRunFacts = {
  harness: { state: 'ready' },
  projectReady: true,
}
const port = {
  installHarness: async (harnessId: string) => readyHarness(harnessId),
  harnessInstallStatus: async (harnessId: string) => readyHarness(harnessId),
  createConversation: async (): Promise<FirstRunConversation> => ({
    runtimeSessionId: `direct-${state.conversations + 1}`,
  }),
}

declare global {
  interface Window {
    leadReadinessMachine: { state: MachineState }
  }
}
window.leadReadinessMachine = { state }

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const root = document.getElementById('harness-root')
if (!root) throw new Error('harness root is missing')

render(
  () => (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <main class="grid gap-6 p-6">
          <ProvidersPane client={client} workspaceId={ADEA_WORKSPACE_ID} />
          <LeadModelPane client={client} workspaceId={ADEA_WORKSPACE_ID} />
          <FirstRunOnboarding
            facts={facts}
            port={port}
            onAction={() => undefined}
            onConversation={() => {
              state.conversations += 1
            }}
          />
        </main>
      </QueryClientProvider>
      <Toaster />
    </ThemeProvider>
  ),
  root
)
