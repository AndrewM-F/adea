import './lead-model-picker-fit-harness.css'
import { AgentHqApiClient } from '@adea-ai/api-client'
import { AgentHqQueryProvider } from '@adea-ai/data'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import { createSignal, For } from 'solid-js'
import { render } from '@solidjs/web'
import { LeadTurnModelChoices } from '../../../../packages/workspace-ui/src/lead-turn-model-choices'
import type { LeadRequestedChoices } from '../../../../packages/workspace-ui/src/lead-model-request'
import { MessageComposer } from '../../../../packages/workspace-ui/src/message-composer'

/**
 * The lead conversation's composer (MessageComposer with the lead model, reasoning and payer
 * pills) at each width `?widths=` names (wide, 720px; narrow, 400px), bottom-aligned as the Agent
 * view draws it. The machine is scripted with four providers of eight ready models each, so the
 * model list is long enough to scroll. `?pick` starts on a chosen model instead of the workspace default. Nothing here is a
 * real endpoint or credential; every request stays in the page.
 */

async function unscripted(): Promise<never> {
  throw new Error('Not scripted')
}

const providers = ['anthropic', 'openai', 'google', 'mistral']
const client = new AgentHqApiClient({ baseUrl: '/api', fetchImpl: async () => Response.json({}) })
client.useMachineModelConnections('fixture', {
  listModelConnections: async () => ({
    availability: 'available',
    target: {
      location: 'local_device',
      harness: 'pi_durable',
      harnessVersion: '1.1.0',
      providerBinding: 'pi_durable_models',
    },
    canManage: true,
    connections: providers.map((provider, index) => ({
      connectionRef: `mconn_${String(index).repeat(32)}`,
      revision: 1,
      provider,
      accountRef: `account-${provider}`,
      authKind: 'api_key',
      fundingSource: 'byo_api',
      status: 'active',
      models: Array.from({ length: 8 }, (_, model) => ({
        providerModel: `${provider}-model-${model + 1}`,
        readiness: { ready: true, reasonCode: 'READY', remedy: null },
        ...(model === 0 ? { thinkingLevels: ['low', 'medium', 'high'] } : {}),
      })),
    })),
  }),
  resolveWorkspaceModelSelection: unscripted,
  createModelConnection: unscripted,
  revokeModelConnection: unscripted,
  // The workspace default is the first model, which has reasoning levels: Reasoning shows a level.
  getWorkspaceModelDefaults: async () => ({
    availability: 'available',
    defaults: {
      revision: 1,
      lead: { connectionRef: `mconn_${'0'.repeat(32)}`, providerModel: 'anthropic-model-1' },
    },
    canManage: true,
  }),
  setWorkspaceModelDefaults: unscripted,
  getModelSelectionFunding: unscripted,
} as unknown as AgentHqModelConnectionsClient)

const params = new URLSearchParams(location.search)
/** Each width the composer is drawn at: wide shows the pills' values, narrow folds them. */
const WIDTHS = { wide: 'w-180', narrow: 'w-100' } as const
type Width = keyof typeof WIDTHS
const widths = (params.get('widths') ?? 'wide')
  .split(',')
  .filter((width): width is Width => width in WIDTHS)
const picked = params.has('pick')

function Composer(props: { width: Width }) {
  const [choices, setChoices] = createSignal<LeadRequestedChoices>(
    picked
      ? ({
          lead: { connectionRef: `mconn_${'0'.repeat(32)}`, providerModel: 'anthropic-model-1' },
        } as LeadRequestedChoices)
      : {}
  )
  const [draft, setDraft] = createSignal('')
  return (
    <div data-composer-width={props.width} class={WIDTHS[props.width]}>
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId={`lead-${props.width}`}
        draft={draft()}
        onDraftChange={setDraft}
        controls={
          <LeadTurnModelChoices
            client={client}
            workspaceId="fixture"
            choices={choices()}
            onChange={setChoices}
          />
        }
        onSubmit={async () => ({ clearDraft: false })}
      />
    </div>
  )
}

render(
  () => (
    <AgentHqQueryProvider>
      <div class="flex min-h-screen flex-col justify-end gap-4 bg-background p-4 text-foreground">
        <For each={widths}>{(width) => <Composer width={width} />}</For>
      </div>
    </AgentHqQueryProvider>
  ),
  document.getElementById('harness-root')!
)
