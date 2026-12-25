// Voice mode reads the answer to what was just said, never the answer to an earlier message that
// was still being written when the person spoke.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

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
  workspaceId: 'w-voice',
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
  workspaceId: 'w-voice',
} as unknown as ChannelSummary

const message = (
  id: string,
  sequence: number,
  bodyText: string,
  sender: MessageSummary['sender'] = { kind: 'user', userId: 'current-user' },
  replyToMessageId?: string
): MessageSummary => ({
  id,
  workspaceId: 'w-voice',
  channelId: channel.id,
  bodyText,
  artifactIds: [],
  mentions: [],
  deleted: false,
  sender,
  sequence,
  version: 1,
  createdAt: '2026-11-27T21:52:00.000Z',
  updatedAt: '2026-11-27T21:52:00.000Z',
  ...(replyToMessageId ? { replyToMessageId } : {}),
})
const agentSender = { kind: 'agent', agentId: lead.id } as MessageSummary['sender']

const turn = (messageId: string, state: string, publishedMessageId?: string) => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: `intent-${messageId}`,
  messageId,
  state,
  availability: 'available',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
  ...(publishedMessageId ? { publishedMessageId } : {}),
})

let chats = 0
/** A conversation whose typed first message is still being answered when the person speaks. */
async function speakDuringAnswer(agent: AgentSummary, steer: 'delivered' | 'refused') {
  // A conversation of its own: the app keeps the last page of each one it showed.
  channel.id = `c-lead-${++chats}`
  const messages: MessageSummary[] = [message('m-typed', 1, 'Plan the launch')]
  let latest = turn('m-typed', 'running')
  const client = {
    listMessages: async () => ({ messages: [...messages] }),
    createMessage: async (
      _workspaceId: string,
      _channelId: string,
      body: { bodyText: string; leadTurn?: boolean }
    ) => {
      const created = message('m-spoken', messages.length + 1, body.bodyText)
      messages.push(created)
      if (!body.leadTurn) return { message: created }
      latest = turn(created.id, 'dispatch_pending')
      return {
        message: created,
        leadTurn: { intentId: latest.intentId, messageId: created.id },
      }
    },
    messageLeadTurn: async (_workspaceId: string, request: Record<string, unknown>) => {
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
  const read: string[] = []
  let onEvent!: (event: unknown) => void
  const available = { route: { provider: 'apple' }, availability: { status: 'available' } }
  const voice = {
    platform: 'desktop',
    capabilities: async () => ({
      platform: 'desktop',
      speechToText: available,
      textToSpeech: available,
    }),
    settings: {
      read: () => ({ settings: { dictation: { autoSend: false }, stt: {} } }),
      subscribe: () => () => {},
    },
    permission: async () => ({ state: 'granted' }),
    converse: async (options: { onEvent: typeof onEvent }) => {
      onEvent = options.onEvent
      return {
        respond: async (text: string) => void read.push(text),
        listen: async () => {},
        stopListening: async () => {},
        cancel: async () => {},
        done: new Promise(() => {}),
      }
    },
  } as unknown as VoiceClient
  const queries = new QueryClient()
  const [draft, setDraft] = createSignal('')
  dispose = render(
    () => (
      <QueryClientProvider client={queries}>
        <ConversationSurface
          agents={[agent]}
          artifacts={[]}
          channel={channel}
          client={client as never}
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
          voice={voice}
          desktopVoiceMode
          workspaceId="w-voice"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const refresh = async () => {
    void queries.invalidateQueries()
    await wait(50)
    await settle()
  }
  await refresh()
  document.querySelector<HTMLButtonElement>('[aria-label*="oice mode"]')!.click()
  await settle()
  onEvent({ type: 'listening' })
  onEvent({ type: 'transcript', text: 'Use the blue palette' })
  await wait(50)
  await settle()
  expect(messages.map(({ id }) => id)).toEqual(['m-typed', 'm-spoken'])
  return {
    read,
    answer: async (id: string, text: string, repliesTo?: string) => {
      messages.push(message(id, messages.length + 1, text, agentSender, repliesTo))
      await refresh()
    },
    publish: async (messageId: string, publishedMessageId: string) => {
      latest = turn(messageId, 'completed', publishedMessageId)
      // The controls read the turn again when the window is shown.
      document.dispatchEvent(new Event('visibilitychange'))
      await wait(50)
      await settle()
    },
  }
}

test('voice mode waits for the answer to what was said when the typed message is answered first', async () => {
  const chat = await speakDuringAnswer(lead, 'refused')
  await chat.answer('m-answer-1', 'The launch plan')
  expect(chat.read).toEqual([])
  await chat.answer('m-answer-2', 'Blue it is')
  await chat.publish('m-spoken', 'm-answer-2')
  expect(chat.read).toEqual(['Blue it is'])
})

test('voice mode passes over a reply that names another message', async () => {
  const external = { ...lead, isWorkspaceLead: false } as AgentSummary
  const chat = await speakDuringAnswer(external, 'refused')
  await chat.answer('m-answer-1', 'The launch plan', 'm-typed')
  expect(chat.read).toEqual([])
  await chat.answer('m-answer-2', 'Blue it is', 'm-spoken')
  expect(chat.read).toEqual(['Blue it is'])
})

test('what the running turn took is answered by that turn', async () => {
  const chat = await speakDuringAnswer(lead, 'delivered')
  await chat.answer('m-answer-1', 'The launch plan, in blue')
  expect(chat.read).toEqual(['The launch plan, in blue'])
})
