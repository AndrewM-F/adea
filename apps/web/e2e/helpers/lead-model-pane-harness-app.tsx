import './harness.css'
import type { AgentHqApiClient, ApiProviderKey } from '@adea-ai/api-client'
import type {
  ApiModelConnectionsResponse,
  ApiModelDefaultsResponse,
  ApiModelDefaultsSetInput,
} from '@adea-ai/api-client/model-connections'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { createSignal, For } from 'solid-js'
import { render } from '@solidjs/web'

import LeadModelPane from '../../../../packages/workspace-ui/src/lead-model-pane'

/**
 * Mounts the real Agent models section (LeadModelPane) over an in-page fake of its model and lead
 * routes. The scenario comes from `window.adeaLeadModelPaneScenario`, set before this module
 * loads. Nothing here is a real endpoint or credential; every request stays in the page.
 */

type Scenario = {
  client: boolean
  holdReads: boolean
  inventory: ApiModelConnectionsResponse
  defaults: ApiModelDefaultsResponse
  lead: unknown
  /** Provider keys saved on the machine, as the Providers pane lists them. */
  providerKeys?: ApiProviderKey[]
}

type Call = { op: string; input: unknown }

type PaneState = {
  inventory: ApiModelConnectionsResponse
  defaults: ApiModelDefaultsResponse
  lead: unknown
  providerKeys: ApiProviderKey[]
  calls: Call[]
  failNext: string[]
  listFailing: boolean
  holdReads: boolean
  heldReads: Array<() => void>
}

export type LeadModelPaneHarness = {
  state: PaneState
  releaseReads: () => void
  failNext: (op: string) => void
  setListFailing: (failing: boolean) => void
  setClient: (enabled: boolean) => void
}

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'

const fallbackScenario: Scenario = {
  client: true,
  holdReads: false,
  inventory: { availability: 'available', canManage: true, target: null, connections: [] },
  defaults: { availability: 'available', canManage: true, defaults: { revision: 0 } },
  lead: null,
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function createState(scenario: Scenario): PaneState {
  return {
    inventory: clone(scenario.inventory),
    defaults: clone(scenario.defaults),
    lead: clone(scenario.lead),
    providerKeys: clone(scenario.providerKeys ?? []),
    calls: [],
    failNext: [],
    listFailing: false,
    holdReads: scenario.holdReads,
    heldReads: [],
  }
}

function createFakeClient(state: PaneState): AgentHqApiClient {
  const record = (op: string, input: unknown) => {
    state.calls.push({ op, input: clone(input) })
  }
  const refuseIfArmed = (op: string) => {
    const index = state.failNext.indexOf(op)
    if (index === -1) return
    state.failNext.splice(index, 1)
    throw new Error(`${op} refused by the fixture`)
  }
  const readGate = async () => {
    if (!state.holdReads) return
    await new Promise<void>((resolve) => {
      state.heldReads.push(resolve)
    })
  }
  const api = {
    // This fixture is a browser with fake model replies, not a locally serving agent.
    localAgentPort: (() => undefined) satisfies AgentHqApiClient['localAgentPort'],
    async listModelConnections(workspaceId: string) {
      record('listModelConnections', { workspaceId })
      await readGate()
      if (state.listFailing) throw new Error('model connections read refused by the fixture')
      return clone(state.inventory)
    },
    async getWorkspaceModelDefaults(workspaceId: string) {
      record('getWorkspaceModelDefaults', { workspaceId })
      await readGate()
      return clone(state.defaults)
    },
    async setWorkspaceModelDefaults(workspaceId: string, input: ApiModelDefaultsSetInput) {
      record('setWorkspaceModelDefaults', { workspaceId, input })
      refuseIfArmed('setWorkspaceModelDefaults')
      const current = state.defaults.defaults ?? { revision: 0 }
      if (input.expectedRevision !== current.revision) throw new Error('defaults revision moved')
      const next = { ...current, revision: current.revision + 1 }
      if (input.lead) next.lead = input.lead
      if (input.child) next.child = input.child
      if (input.direct) next.direct = input.direct
      state.defaults = { ...state.defaults, defaults: next }
      return clone(state.defaults)
    },
    async listProviderKeys(workspaceId: string) {
      record('listProviderKeys', { workspaceId })
      await readGate()
      return { canManage: true, connections: clone(state.providerKeys) }
    },
    async getWorkspaceLead(workspaceId: string) {
      record('getWorkspaceLead', { workspaceId })
      return { lead: clone(state.lead) }
    },
    async ensureWorkspaceLead(workspaceId: string) {
      record('ensureWorkspaceLead', { workspaceId })
      return { lead: clone(state.lead) }
    },
  }
  return api as unknown as AgentHqApiClient
}

const initial =
  (window as unknown as { adeaLeadModelPaneScenario?: Scenario }).adeaLeadModelPaneScenario ??
  fallbackScenario
const state = createState(initial)
const client = createFakeClient(state)
const [activeClient, setActiveClient] = createSignal<AgentHqApiClient | undefined>(
  initial.client ? client : undefined
)

;(window as unknown as { leadModelPaneHarness: LeadModelPaneHarness }).leadModelPaneHarness = {
  state,
  releaseReads: () => {
    state.holdReads = false
    for (const release of state.heldReads.splice(0)) release()
  },
  failNext: (op) => {
    state.failNext.push(op)
  },
  setListFailing: (failing) => {
    state.listFailing = failing
  },
  setClient: (enabled) => {
    setActiveClient(enabled ? client : undefined)
  },
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const root = document.getElementById('harness-root')
if (!root) throw new Error('harness root is missing')

render(
  () => (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        {/* Stands in for each key's Set up models in the Providers pane, which Review leads to. */}
        <For each={state.providerKeys}>
          {(key) => (
            <Button data-provider-setup={key.credentialId}>Set up {key.provider} models</Button>
          )}
        </For>
        <LeadModelPane client={activeClient()} workspaceId={WORKSPACE_ID} />
        <Toaster />
      </QueryClientProvider>
    </ThemeProvider>
  ),
  root
)
