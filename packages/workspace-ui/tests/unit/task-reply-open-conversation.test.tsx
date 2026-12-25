// Signed out no event stream says a message arrived, so a reply sent from the Tasks panel has to
// reach the conversation open beside it: its words, and the turn waiting to be started.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary, TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { LeadTurnControls } = await import('../../src/lead-turn-controls')
const { useAgentTasksSource } = await import('../../src/agent-tasks-source')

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
  workspaceId: 'w-task-reply',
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
  workspaceId: 'w-task-reply',
} as unknown as ChannelSummary

const message = (id: string, sequence: number, bodyText: string): MessageSummary => ({
  id,
  workspaceId: 'w-task-reply',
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

const turn = (messageId: string, state: string) => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: `intent-${messageId}`,
  messageId,
  state,
  availability: 'available',
})

function workspace() {
  const messages = [message('m-first', 1, 'Plan the launch')]
  const turns = [turn('m-first', 'completed')]
  let latestReads = 0
  const client = {
    listMessages: async () => ({ messages: [...messages] }),
    listTasks: async () => ({ tasks: [] }),
    listProjects: async () => ({ projects: [] }),
    createMessage: async (_workspaceId: string, _channelId: string, body: { bodyText: string }) => {
      const created = message('m-reply', 2, body.bodyText)
      messages.push(created)
      turns.push(turn(created.id, 'blocked'))
      return { message: created }
    },
    getChannelLeadTurn: async () => {
      latestReads += 1
      return { leadTurn: turns.at(-1) }
    },
    getLeadTurnStatus: async (_workspaceId: string, intentId: string) => ({
      leadTurn: turns.find((entry) => entry.intentId === intentId),
    }),
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: () => undefined,
  }
  return { client: client as never, turns, latestReads: () => latestReads }
}

test('a reply sent from Tasks shows in the open conversation, with its turn', async () => {
  const host = workspace()
  let reply: ((task: TaskSummary, text: string) => Promise<unknown>) | undefined
  const Panel = () => {
    reply = useAgentTasksSource(host.client, () => 'w-task-reply').reply
    return null
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <Panel />
        <ConversationSurface
          agents={[lead]}
          artifacts={[]}
          channel={channel}
          client={host.client}
          draft=""
          onDraftChange={noop}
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
          workspaceId="w-task-reply"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  await wait(50)
  await settle()
  expect(document.body.textContent).toContain('Completed')

  await reply!(
    { id: 't', conversation: { channelId: channel.id } } as unknown as TaskSummary,
    'Use the blue palette'
  )
  await settle()
  await wait(50)
  await settle()
  expect(document.body.textContent).toContain('Use the blue palette')
  expect(document.body.textContent).not.toContain('Completed')
})

test("a turn shown by its own receipt, as in a group, stays that agent's turn", async () => {
  const host = workspace()
  host.turns.push(turn('m-other', 'blocked'))
  const shown: (string | undefined)[] = []
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <LeadTurnControls
          client={host.client}
          workspaceId="w-task-reply"
          channelId={channel.id}
          audienceEpoch={0}
          receipt={host.turns[0] as never}
          onTimelineChange={noop}
          onTurnChange={(next) => shown.push(next?.intentId)}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  await wait(50)
  await settle()
  expect(host.latestReads()).toBe(0)
  expect(shown.at(-1)).toBe('intent-m-first')
})
