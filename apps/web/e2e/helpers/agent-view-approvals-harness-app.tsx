import './harness.css'
import { AgentHqApiClient, type ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { ApiModelFundingView } from '@adea-ai/api-client/model-connections'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { Toaster, toast } from '@adea-ai/ui/components/ui/toast'
import { render } from '@solidjs/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { createSignal } from 'solid-js'

import {
  ConversationSurface,
  LeadApprovalAuthorityProvider,
} from '../../../../packages/workspace-ui/src/conversation-surface'
import { OctyPayerSection } from '../../../../packages/workspace-ui/src/octy-settings'
import { TaskPayerDialog } from '../../../../packages/workspace-ui/src/task-payer-dialog'
import type { TaskPayerRequest } from '../../../../packages/workspace-ui/src/task-agent-runner'

// The Agent view conversation on scripted reads, sized by the page: `?approvals=N` waiting requests,
// `?prepared` a turn waiting for its payer, `?payer` the payer dialog, `?menu`
// only the Default payer setting, `?toast` the notice of a deleted conversation. No runtime or provider claim.
const query = new URLSearchParams(location.search)
const asked = Number(query.get('approvals') ?? 0)
const W = 'w-approvals'
const NOW = '2026-12-25T00:00:00.000Z'
const LONG_MODEL = 'openrouter/anthropic/claude-with-a-very-long-model-name-2026-12-25-preview'
const LONG_PAYER = 'The Extraordinarily Long Named Workspace Billing Account'
const LONG_PATH = `/Users/person/${'deeply-nested-folder/'.repeat(12)}release-notes.md`

const lead = {
  id: 'agent-lead',
  workspaceId: W,
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channel = {
  createdAt: NOW,
  id: 'c-lead',
  kind: 'direct_agent',
  agentId: lead.id,
  lifecycleState: 'active',
  participants: [],
  title: 'Octy',
  updatedAt: NOW,
  version: 1,
  visibility: 'private',
  workspaceId: W,
} as unknown as ChannelSummary

const messages = Array.from({ length: 12 }, (_, index) => ({
  id: `m-${index + 1}`,
  workspaceId: W,
  channelId: channel.id,
  sequence: index + 1,
  bodyText:
    index % 2 ? `Reply ${index}. The build is green on every platform.` : `Question ${index}`,
  sender: index % 2 ? { kind: 'agent', agentId: lead.id } : { kind: 'user', userId: 'u' },
  artifactIds: [],
  createdAt: NOW,
}))

const prepared = query.has('prepared')
const funding = {
  schemaVersion: 'model-funding-display/v1',
  workspaceId: W,
  executionId: `exe_${'0'.repeat(26)}`,
  attemptId: `att_${'0'.repeat(26)}`,
  selectionRef: `msel_${'a'.repeat(32)}`,
  selectionRevision: 1,
  state: 'ready',
  provider: 'openrouter',
  providerModel: LONG_MODEL,
  accountRef: 'provider-account:one',
  authKind: 'provider_subscription',
  fundingSource: 'byo_api',
  fundingOwner: {
    ownerRef: 'payer:one',
    kind: 'workspace_account',
    displayName: LONG_PAYER,
    revision: 1,
  },
  authorityRevision: 1,
  expiresAt: new Date(Date.now() + 40 * 60_000).toISOString(),
} as unknown as Extract<ApiModelFundingView, { state: 'ready' }>

const turn = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId: '259edabb-3c45-41df-a9a9-e9a14c1b9571',
  messageId: 'm-11',
  availability: 'available',
  executionId: funding.executionId,
  attemptId: funding.attemptId,
  selectionRef: funding.selectionRef,
  selectionRevision: 1,
  preparationRef: `prep_${'b'.repeat(32)}`,
  preparationExpiresAt: funding.expiresAt,
  ...(prepared
    ? { state: 'prepared' }
    : { state: 'awaiting_input', dispatchId: `dispatch_${'c'.repeat(32)}` }),
} as unknown as ApiLeadTurnStatus

const events = Array.from({ length: asked }, (_, index) => ({
  schemaVersion: 1,
  eventId: `event-${index}`,
  runtimeSessionId: 'session',
  generation: 1,
  occurredAt: NOW,
  receivedAt: NOW,
  source: 'native',
  sourceEventId: `approval:${index}:requested`,
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'approval.requested',
  seq: String(index + 1),
  payload: {
    schemaVersion: 1,
    requestId: `ap-${index + 1}`,
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    effectDigest: `sha256:${'a'.repeat(64)}`,
    prompt: `Request ${index + 1}: write ${LONG_PATH}`,
    standingRule: {
      tool: 'octy-machines',
      action: 'peer.terminal.write',
      scope: 'workspace',
      label: 'Type into a terminal on this machine',
      short: 'type into a terminal here',
    },
  },
}))

let refused = false
const client = new AgentHqApiClient({
  baseUrl: '/api',
  fetchImpl: async () => Response.json({}, { status: 404 }),
})
Object.assign(client, {
  listMessages: async () => ({ messages }),
  listWorkspaceMembers: async () => ({
    members: [{ userId: 'u-other', displayName: 'Ana Editor' }],
  }),
  getChannelLeadTurn: async () => ({ leadTurn: turn }),
  getLeadTurnStatus: async () => ({ leadTurn: turn }),
  getLeadTurnProgress: async () => ({
    leadTurn: turn,
    availability: 'available',
    events: [],
    nextSequence: 0,
  }),
  getLeadTurnChildren: async () => ({ children: [], nextCursor: null }),
  getModelSelectionFunding: async () => ({ funding }),
  listModelConnections: async () => ({
    availability: 'available',
    target: {
      location: 'local_device',
      harness: 'pi_durable',
      harnessVersion: '1.1.0',
      providerBinding: 'pi_durable_models',
    },
    canManage: true,
    connections: ['anthropic', 'openai', 'openrouter'].map((provider, index) => ({
      connectionRef: `mconn_${String(index).repeat(32)}`,
      revision: 1,
      provider,
      accountRef: `provider-account:${provider}-with-a-long-name`,
      authKind: 'api_key',
      fundingSource: 'byo_api',
      status: 'active',
      models: [
        {
          providerModel: LONG_MODEL,
          readiness: { ready: true, reasonCode: 'READY', remedy: null },
        },
      ],
    })),
  }),
  getWorkspaceModelDefaults: async () => ({ availability: 'unavailable' }),
  piHostSwitch: async () => ({ status: 'off', enabled: false }),
  answerLeadApproval: async (_workspaceId: string, answer: { approvalId: string }) => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    // `?refuse`: the machine is out of reach for the first decision.
    if (query.has('refuse') && !refused) {
      refused = true
      throw new Error('RELAY_DEVICE_OFFLINE')
    }
    events.push({
      ...events[0]!,
      eventId: `event-${events.length}`,
      sourceEventId: `${answer.approvalId}:resolved`,
      kind: 'approval.resolved',
      seq: String(events.length + 1),
      payload: { requestId: answer.approvalId } as never,
    })
  },
  leadTurnEvents: () => ({
    events: async (after: number) => ({
      events: events.slice(after),
      nextSeq: events.length,
      complete: false,
    }),
  }),
})

const nothing = () => undefined
const settled = async () => undefined
const payer = {
  workspaceId: W,
  task: {
    title: `Prepare the quarterly report and ${'reconcile every account '.repeat(6)}`,
    objective: `${'Compare each account with its statement, line by line.\n'.repeat(20)}${LONG_PATH}`,
    creator: { kind: 'user', userId: 'u-other' },
  },
  funding,
} as unknown as TaskPayerRequest

function Harness() {
  const [request, setRequest] = createSignal(query.has('payer') ? payer : undefined)
  return (
    <QueryClientProvider client={new QueryClient()}>
      <LeadApprovalAuthorityProvider
        value={() => ({ canDecide: true, alwaysAllow: async () => undefined })}
      >
        <main class="h-dvh">
          <ConversationSurface
            agents={[lead]}
            artifacts={[]}
            channel={channel}
            client={client}
            draft=""
            onDraftChange={nothing}
            onOpenTask={nothing}
            onMarkRead={settled}
            onMarkThreadRead={settled}
            onMarkThreadUnread={settled}
            onThreadDraftChange={nothing}
            onThreadChange={nothing}
            searchTargetMessageId={null}
            tasks={[]}
            threadDraft=""
            threadRootMessageId={null}
            workspaceId={W}
          />
        </main>
      </LeadApprovalAuthorityProvider>
      <TaskPayerDialog
        client={client}
        currentUserId="u"
        request={request()}
        onAnswer={() => setRequest(undefined)}
      />
    </QueryClientProvider>
  )
}
function PayerSetting() {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <main class="p-4">
        <OctyPayerSection client={client} workspaceId={W} />
      </main>
    </QueryClientProvider>
  )
}
function DeletedToast() {
  toast.show({ title: `Octy · ${'Longname'.repeat(14)} deleted`, persistent: true })
  return <Toaster position="bottom-right" />
}
render(
  () =>
    query.has('menu') ? <PayerSetting /> : query.has('toast') ? <DeletedToast /> : <Harness />,
  document.querySelector('#harness-root')!
)
