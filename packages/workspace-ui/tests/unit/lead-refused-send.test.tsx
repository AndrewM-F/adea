// Row 10 of the 2026-11-27 Mac cert, re-run on main 1f2256cc9: with this computer's agent host not
// responding, a second send was refused at once (prepare failed in 2 ms), but the message still
// read as sent in the transcript. A message whose lead turn was refused before anything ran reads
// "Not sent", the way a failed send does, with Retry; a retry the host answers clears it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { publishMachineSelection } = await import('../../src/machine-selection')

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
  workspaceId: 'w-refused',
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
  workspaceId: 'w-refused',
} as unknown as ChannelSummary

const message = (id: string, sequence: number, bodyText: string): MessageSummary => ({
  id,
  workspaceId: 'w-refused',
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

/** A lead turn admitted for a message and not prepared yet: nothing has run. */
const blocked = (messageId: string) => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: `intent-${messageId}`,
  messageId,
  state: 'blocked',
  availability: 'available',
})

function workspace() {
  const messages: MessageSummary[] = [message('m-first', 1, 'First send')]
  let latest = blocked('m-first')
  const prepares: string[] = []
  let hostAnswers = false
  const client = {
    listMessages: async () => ({ messages: [...messages] }),
    createMessage: async (_workspaceId: string, _channelId: string, body: { bodyText: string }) => {
      const created = message(`m-${messages.length + 1}`, messages.length + 1, body.bodyText)
      messages.push(created)
      latest = blocked(created.id)
      return { message: created, leadTurn: { intentId: latest.intentId, messageId: created.id } }
    },
    getChannelLeadTurn: async () => ({ leadTurn: latest }),
    getLeadTurnStatus: async () => ({ leadTurn: latest }),
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => {
      prepares.push(intentId)
      // The shell rechecked the host after it did not answer: the next prepare is refused at once.
      if (!hostAnswers) throw new Error('RELAY_UNAVAILABLE')
      latest = { ...latest, state: 'prepared' }
      return { leadTurn: latest }
    },
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: () => undefined,
  }
  return {
    client,
    prepares,
    answer: () => {
      hostAnswers = true
    },
  }
}

const row = (id: string) => document.querySelector(`[data-message-id="${id}"]`)
const status = (id: string) => row(id)?.closest('[data-slot="message"]')?.textContent ?? ''
const retryButton = (id: string) =>
  [...(row(id)?.querySelectorAll('button') ?? [])].find(
    (button) => button.textContent?.trim() === 'Retry'
  )

test("a send whose turn this computer's host refused before it ran reads Not sent, with Retry", async () => {
  const local = {
    runtimeNodeId: 'local',
    deviceId: 'local',
    name: 'This computer',
    primary: true,
    state: 'offline',
    lastSeenAt: null,
  } as const
  publishMachineSelection('w-refused', {
    machines: [local],
    choice: { machine: local, reason: 'primary' },
  })
  const host = workspace()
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
          onMarkUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId="w-refused"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  expect(row('m-first')).not.toBeNull()
  expect(status('m-first')).not.toContain('Not sent')

  // The second send: the message is posted, and its turn's prepare is refused at once.
  setDraft('Second send')
  await settle()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  await wait(50)
  await settle()
  expect(host.prepares).toEqual(['intent-m-2'])
  expect(row('m-2')).not.toBeNull()
  expect(status('m-2')).toContain('Not sent')
  expect(retryButton('m-2')).toBeDefined()
  // Only a turn refused in this view reads Not sent; the earlier message is left as it was.
  expect(status('m-first')).not.toContain('Not sent')

  // Still not answering: Retry is refused again and the message stays Not sent.
  retryButton('m-2')!.click()
  await settle()
  expect(host.prepares).toEqual(['intent-m-2', 'intent-m-2'])
  expect(status('m-2')).toContain('Not sent')

  // The host answers: the turn prepares and the message reads as sent.
  host.answer()
  retryButton('m-2')!.click()
  await settle()
  expect(host.prepares).toHaveLength(3)
  expect(status('m-2')).not.toContain('Not sent')
  expect(retryButton('m-2')).toBeUndefined()
})
