// #388: somebody removed from a group while their own question is being prepared there. Their window
// drops the group, and the answer to the preparation, which lands after that, must not read a group
// addressing that is already gone.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const at = '2026-12-30T05:00:00.000Z'
const agent = (id: string, name: string, lead = false) =>
  ({ id, isWorkspaceLead: lead, lifecycleState: 'active', name, workspaceId: 'w' }) as AgentSummary
const channel = {
  createdAt: at,
  id: 'group-opening',
  kind: 'group',
  lifecycleState: 'active',
  participants: [
    { kind: 'user', userId: 'me' },
    { kind: 'agent', agentId: 'octy' },
    { kind: 'agent', agentId: 'rhea' },
  ],
  title: 'Which day?',
  updatedAt: at,
  version: 1,
  visibility: 'participants',
  workspaceId: 'w',
} as unknown as ChannelSummary

const noop = () => undefined
const settled = async () => undefined

const turn = {
  addressedLabel: 'w:octy',
  addresserUserId: 'me',
  agentId: 'octy',
  budget: { maxDepth: 2, maxTurns: 8 },
  causalId: 'turn:message-1',
  channelId: channel.id,
  createdAt: at,
  depth: 0,
  dispatchRevision: 1,
  dispatched: true,
  id: 'turn-1',
  leadTurnIntentId: 'intent-1',
  parentTurnId: null,
  responseMessageId: null,
  state: 'dispatching',
  triggerMessageId: 'message-1',
  updatedAt: at,
}
const leadTurn = {
  availability: 'available',
  intentId: 'intent-1',
  messageId: 'message-1',
  reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
  schemaVersion: 'adea-lead-turn/v1',
  state: 'blocked',
}
const run = () => document.querySelector('[data-group-lead-turn]')
const again = () =>
  [...(run()?.querySelectorAll('button') ?? [])].find((item) => item.textContent === 'Try again')

test('a group taken away while its reader’s own turn is prepared leaves no error behind', async () => {
  const errors: unknown[] = []
  const caught = (error: unknown) => void errors.push(error)
  process.on('unhandledRejection', caught)
  let answer: (() => void) | undefined
  const client = new Proxy(
    {
      getLeadTurnStatus: async () => ({ leadTurn }),
      prepareLeadTurn: async () => {
        await new Promise<void>((resolve) => (answer = resolve))
        return { leadTurn }
      },
      hasLocalAgent: () => false,
      listAddressedTurns: async () => ({ nextAfter: null, turns: [turn] }),
      listMessages: async () => ({
        messages: [
          {
            artifactIds: [],
            bodyText: 'Which day?',
            channelId: channel.id,
            createdAt: at,
            deleted: false,
            id: 'message-1',
            mentions: [],
            sender: { kind: 'user', userId: 'me' },
            sequence: 1,
            updatedAt: at,
            version: 1,
            workspaceId: 'w',
          },
        ],
      }),
      listWorkspaceMembers: async () => ({
        members: [{ displayName: 'Morgan', role: 'owner', userId: 'me' }],
      }),
      listWorkspaces: async () => [{ id: 'w', name: 'Acme' }],
    },
    {
      get: (target, key) =>
        Reflect.get(target, key) ??
        (typeof key === 'string' && key !== 'then'
          ? () => new Promise(() => undefined)
          : undefined),
    }
  ) as unknown as AgentHqApiClient
  const [shown, setShown] = createSignal<ChannelSummary | undefined>(channel)
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[agent('octy', 'Octy', true), agent('rhea', 'Rhea')]}
          artifacts={[]}
          channel={shown()}
          client={client}
          currentUserId="me"
          draft=""
          onDraftChange={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onOpenTask={noop}
          onThreadChange={noop}
          onThreadDraftChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId="w"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => again() !== undefined, 'the turn')
  again()!.click()
  await until(() => answer !== undefined, 'the preparation')
  setShown(undefined)
  await until(() => run() === null, 'the turn to leave the screen')
  answer!()
  await new Promise((resolve) => setTimeout(resolve, 50))
  process.off('unhandledRejection', caught)
  expect(errors).toEqual([])
})
