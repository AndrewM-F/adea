// #386: a follow-up typed while the chat's lead turn runs joins that run, as in Pi, instead of
// waiting behind it as a second turn. The message is still posted to the transcript; only the turn
// is skipped. A run that does not take it (it just ended, or an older machine) gets a turn.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async () => {
  for (let index = 0; index < 20; index += 1) await wait()
}
const noop = () => undefined
const settled = async () => undefined

const lead = {
  id: 'agent-lead',
  workspaceId: 'w-steer',
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channel = {
  createdAt: '2026-11-27T21:00:00.000Z',
  id: 'c-lead',
  kind: 'direct_agent',
  agentId: lead.id,
  lifecycleState: 'active',
  participants: [],
  title: 'Octy',
  updatedAt: '2026-11-27T21:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId: 'w-steer',
} as unknown as ChannelSummary

const message = (id: string, sequence: number, bodyText: string): MessageSummary => ({
  id,
  workspaceId: 'w-steer',
  channelId: channel.id,
  bodyText,
  artifactIds: [],
  mentions: [],
  deleted: false,
  sender: { kind: 'user', userId: 'current-user' },
  sequence,
  version: 1,
  createdAt: '2026-11-27T21:52:00.000Z',
  updatedAt: '2026-11-27T21:52:00.000Z',
})

const running = (messageId: string) => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: `intent-${messageId}`,
  messageId,
  state: 'running',
  availability: 'available',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
})

function workspace(steer: 'delivered' | 'refused') {
  const messages: MessageSummary[] = [message('m-first', 1, 'Plan the launch')]
  const latest = running('m-first')
  const posted: { bodyText: string; leadTurn: boolean }[] = []
  const steered: Record<string, unknown>[] = []
  const client = {
    listMessages: async () => ({ messages: [...messages] }),
    createMessage: async (
      _workspaceId: string,
      _channelId: string,
      body: { bodyText: string; leadTurn?: boolean }
    ) => {
      const created = message(`m-${messages.length + 1}`, messages.length + 1, body.bodyText)
      messages.push(created)
      posted.push({ bodyText: body.bodyText, leadTurn: body.leadTurn === true })
      return {
        message: created,
        ...(body.leadTurn
          ? { leadTurn: { intentId: `intent-${created.id}`, messageId: created.id } }
          : {}),
      }
    },
    messageLeadTurn: async (_workspaceId: string, request: Record<string, unknown>) => {
      steered.push(request)
      if (steer === 'refused')
        throw Object.assign(new Error('not running'), { code: 'PI_SESSION_NOT_RUNNING' })
      return { outcome: 'delivered', requestId: request.requestId }
    },
    getChannelLeadTurn: async () => ({ leadTurn: latest }),
    getLeadTurnStatus: async () => ({ leadTurn: latest }),
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: () => undefined,
  }
  return { client, posted, steered }
}

async function sendWhileRunning(steer: 'delivered' | 'refused') {
  const host = workspace(steer)
  const [draft, setDraft] = createSignal('')
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[lead]}
          artifacts={[]}
          channel={channel}
          client={host.client as never}
          draft={draft()}
          onDraftChange={setDraft}
          onOpenDetails={noop}
          onOpenSearch={noop}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId="w-steer"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  await wait(50)
  await settle()
  setDraft('Use the blue palette')
  await settle()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  await wait(50)
  await settle()
  return host
}

test('a follow-up sent while the lead works joins its run and starts no turn of its own', async () => {
  const host = await sendWhileRunning('delivered')
  expect(host.steered).toHaveLength(1)
  expect(host.steered[0]).toMatchObject({
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    messageId: 'm-first',
    text: 'Use the blue palette',
  })
  expect(String(host.steered[0]!.requestId)).toMatch(/^pi-lead-message:[0-9a-f]{32}$/)
  // The message stays in the transcript, the one authority, without a second turn.
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

test('a follow-up the run does not take goes as its own turn', async () => {
  const host = await sendWhileRunning('refused')
  expect(host.steered).toHaveLength(1)
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: true }])
})
