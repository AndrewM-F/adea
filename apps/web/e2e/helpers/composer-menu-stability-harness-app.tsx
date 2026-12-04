import './composer-menu-stability-harness.css'
import { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import { AgentHqQueryProvider } from '@adea-ai/data'
import { modelConnectionsQueryKeys } from '@adea-ai/data/model-connections'
import {
  focusPaneOnHover,
  rememberPaneFocus,
} from '@adea-ai/ui/components/layout/split-layout/pane-focus'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { useQueryClient } from '@tanstack/solid-query'
import { createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import type { LeadRequestedChoices } from '../../../../packages/workspace-ui/src/lead-model-request'
import { LeadTurnModelChoices } from '../../../../packages/workspace-ui/src/lead-turn-model-choices'
import { WorkspaceMachinePicker } from '../../../../packages/workspace-ui/src/machine-picker'
import { publishMachineSelection } from '../../../../packages/workspace-ui/src/machine-selection'
import { MessageComposer } from '../../../../packages/workspace-ui/src/message-composer'

/**
 * The Agent view's lead composer (machine, model, reasoning and payer pills) as the app keeps it
 * live: `window.composerLive` re-reads the machine's models the way a machine coming back online
 * or a workspace reconnect does (the read takes `?delay=` ms, 400 by default), republishes the
 * machines with a new last-seen time as the 30-second presence read does, and types into the
 * draft. A pane beside it takes focus on hover, as Dev view's panes do. Nothing here is a real
 * endpoint or credential; every request stays in the page.
 */

const WORKSPACE = 'fixture'
const params = new URLSearchParams(location.search)
const delay = Number(params.get('delay') ?? 400)

let reads = 0
const wait = () => new Promise((done) => setTimeout(done, delay))
async function unscripted(): Promise<never> {
  throw new Error('Not scripted')
}

const client = new AgentHqApiClient({ baseUrl: '/api', fetchImpl: async () => Response.json({}) })
client.useMachineModelConnections(WORKSPACE, {
  listModelConnections: async () => {
    if (reads++ > 0) await wait()
    return {
      availability: 'available',
      target: {
        location: 'local_device',
        harness: 'pi_durable',
        harnessVersion: '1.1.0',
        providerBinding: 'pi_durable_models',
      },
      canManage: true,
      connections: ['anthropic', 'openai'].map((provider, index) => ({
        connectionRef: `mconn_${String(index).repeat(32)}`,
        revision: 1,
        provider,
        accountRef: `account-${provider}`,
        authKind: 'api_key',
        fundingSource: index === 0 ? 'byo_api' : 'external_subscription',
        status: 'active',
        models: Array.from({ length: 3 }, (_, model) => ({
          providerModel: `${provider}-model-${model + 1}`,
          readiness: { ready: true, reasonCode: 'READY', remedy: null },
          thinkingLevels: ['low', 'medium', 'high'],
        })),
      })),
    }
  },
  resolveWorkspaceModelSelection: unscripted,
  createModelConnection: unscripted,
  revokeModelConnection: unscripted,
  getWorkspaceModelDefaults: async () => {
    if (reads > 1) await wait()
    return {
      availability: 'available',
      defaults: {
        revision: 1,
        lead: { connectionRef: `mconn_${'0'.repeat(32)}`, providerModel: 'anthropic-model-1' },
      },
      canManage: true,
    }
  },
  setWorkspaceModelDefaults: unscripted,
  getModelSelectionFunding: unscripted,
} as unknown as AgentHqModelConnectionsClient)

let seen = 0
const machines = (): RelayMachine[] =>
  ['Desk', 'Laptop'].map(
    (name, index) =>
      ({
        runtimeNodeId: `node-${index}`,
        deviceId: `device-${index}`,
        name,
        manager: 'relay',
        state: 'online',
        lastSeenAt: new Date(Date.UTC(2026, 11, 4, 12, 0, seen)).toISOString(),
      }) as unknown as RelayMachine
  )
const publish = () => {
  const list = machines()
  publishMachineSelection(WORKSPACE, {
    machines: list,
    choice: { reason: 'chosen', machine: list[0]! } as never,
  })
}
publish()

declare global {
  interface Window {
    composerLive: {
      /** Reads the machine's models again, as a reconnect or a machine coming back does. */
      refetchModels(): Promise<void>
      /** The presence read: the same machines, seen a second later. */
      presence(): void
      /** How many model reads ran. */
      reads(): number
    }
  }
}

function Harness() {
  const queryClient = useQueryClient()
  const [choices, setChoices] = createSignal<LeadRequestedChoices>({})
  const [draft, setDraft] = createSignal('')
  window.composerLive = {
    refetchModels: () =>
      queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all(WORKSPACE) }),
    presence: () => {
      seen += 1
      publish()
    },
    reads: () => reads,
  }
  return (
    <div class="flex min-h-screen gap-4 bg-background p-4 text-foreground">
      <div class="flex w-180 flex-col justify-end">
        <MessageComposer
          agents={[]}
          artifacts={[]}
          channelId="lead"
          draft={draft()}
          onDraftChange={setDraft}
          controls={
            <>
              <WorkspaceMachinePicker workspaceId={WORKSPACE} />
              <LeadTurnModelChoices
                client={client}
                workspaceId={WORKSPACE}
                choices={choices()}
                onChange={setChoices}
              />
            </>
          }
          onSubmit={async () => ({ clearDraft: false })}
        />
      </div>
      <section
        aria-label="Terminal pane"
        data-pane-id="terminal"
        tabindex="-1"
        class="flex flex-1 flex-col border border-border"
        onFocusIn={(event) => rememberPaneFocus(event.currentTarget, event.target)}
        onPointerMove={(event) => focusPaneOnHover(event, event.currentTarget, { mode: 'hover' })}
      >
        <Textarea aria-label="Terminal input" data-pane-focus-target="" class="flex-1" />
      </section>
    </div>
  )
}

render(
  () => (
    <AgentHqQueryProvider>
      <Harness />
    </AgentHqQueryProvider>
  ),
  document.getElementById('harness-root')!
)
