// #388: a group started from New conversation opens with its first message already on its way, before
// the group's addressing has loaded. The Agents it addresses are asked once that is ready, instead of
// staying "Pending admission" until somebody presses Retry.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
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

test('a new group’s opening message asks each of its Agents once', async () => {
  const asked: unknown[] = []
  const client = new Proxy(
    {
      addressTurn: async (_workspace: string, _channel: string, input: { agentId: string }) => {
        asked.push(input)
        const { agentId } = input
        return {
          turn: {
            ...input,
            addressedLabel: `w:${agentId}`,
            addresserUserId: 'me',
            causalId: `turn-${agentId}`,
            createdAt: at,
            id: `turn-${agentId}`,
            state: 'claimed',
          },
        }
      },
      createMessage: async (
        _workspace: string,
        channelId: string,
        body: { bodyText: string; groupAddressRequest: { agentIds: string[] } }
      ) => ({
        groupAddressRequest: {
          outcomes: body.groupAddressRequest.agentIds.map((agentId) => ({
            agentId,
            status: 'pending',
            turnId: `turn-${agentId}`,
          })),
          schemaVersion: 'group-address/v1',
        },
        message: {
          artifactIds: [],
          bodyText: body.bodyText,
          channelId,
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
      }),
      hasLocalAgent: () => false,
      listAddressedTurns: async () => ({ nextAfter: null, turns: [] }),
      listMessages: async () => ({ messages: [] }),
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
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[agent('octy', 'Octy', true), agent('rhea', 'Rhea')]}
          artifacts={[]}
          channel={channel}
          client={client}
          currentUserId="me"
          draft=""
          initialSubmission={{
            channelId: channel.id,
            submission: {
              artifactIds: [],
              bodyText: 'Which day?',
              idempotencyKey: 'opening-1',
              mentions: [
                { agentId: 'octy', kind: 'agent' },
                { agentId: 'rhea', kind: 'agent' },
              ],
            },
          }}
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
  await until(() => asked.length >= 2, 'both Agents asked')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(asked).toMatchObject([
    { agentId: 'octy', triggerMessageId: 'message-1' },
    { agentId: 'rhea', triggerMessageId: 'message-1' },
  ])
})
