// adea#454, the Dec 19 Mac run on main d8b8e0a8: in the signed-in Home a sent Octy turn settled as
// "Setup blocked" with nothing on the machine. The window prepares a just-sent turn once, after its
// first status read; when that read failed, the prepare was skipped for good and the turn sat
// unprepared. It is now tried on the next read that settles, and still only once.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'
import { until } from './until'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
// A copy that hears this file's window go away: in one run of all files, the one the surface uses
// hears an earlier file's window. Both keep what they know in this window's storage.
const page = 'sent-prepare'
await import(`../../src/composer-submission-identity?${page}`)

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
  workspaceId: 'w-sent',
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
  workspaceId: 'w-sent',
} as unknown as ChannelSummary

const message = (id: string, sequence: number, bodyText: string): MessageSummary => ({
  id,
  workspaceId: 'w-sent',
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
  let failReads = 0
  const client = {
    listMessages: async () => ({ messages: [...messages] }),
    createMessage: async (_workspaceId: string, _channelId: string, body: { bodyText: string }) => {
      const created = message(`m-${messages.length + 1}`, messages.length + 1, body.bodyText)
      messages.push(created)
      latest = blocked(created.id)
      // The read right after the send fails once, as a dropped request would.
      failReads = 1
      return { message: created, leadTurn: { intentId: latest.intentId, messageId: created.id } }
    },
    getChannelLeadTurn: async () => ({ leadTurn: latest }),
    getLeadTurnStatus: async () => {
      if (failReads > 0) {
        failReads -= 1
        throw Object.assign(new Error('read failed'), { status: 503 })
      }
      return { leadTurn: latest }
    },
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => {
      prepares.push(intentId)
      latest = { ...latest, state: 'prepared' }
      return { leadTurn: latest }
    },
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: () => undefined,
  }
  return { client, prepares, set: (turn: typeof latest) => (latest = turn) }
}

const refreshButton = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Refresh status"]')

function mount(host: ReturnType<typeof workspace>) {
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
          workspaceId="w-sent"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  return setDraft
}
const allSettled = async () => {
  await settle()
  await wait(50)
  await settle()
}
/** The page goes away; what this window kept stays for the next load. */
const reload = () => window.dispatchEvent(new Event('pagehide'))
const tryAgain = () =>
  [...document.querySelectorAll('button')].find(({ textContent }) => textContent === 'Try again')

test('a sent turn whose first read failed is still prepared, once (adea#454)', async () => {
  const host = workspace()
  const setDraft = mount(host)
  await settle()
  setDraft('Reply with exactly: ok 454')
  await settle()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  await wait(50)
  await settle()
  // The read after the send failed once: a blip, not a reason to leave the turn unprepared
  // (Dec 21 walk: one failed read flashed "Status unavailable" and held the turn back). The turn
  // is handed to the machine now.
  expect(host.prepares).toEqual(['intent-m-2'])
  expect(refreshButton()).not.toBeNull()

  refreshButton()!.click()
  await settle()
  await wait(20)
  await settle()
  expect(host.prepares).toEqual(['intent-m-2'])

  // Later reads never prepare it again.
  refreshButton()!.click()
  await settle()
  expect(host.prepares).toEqual(['intent-m-2'])
})

test('a message the window closed on before its turn was prepared is prepared when reopened, once', async () => {
  const host = workspace()
  const { prepareLeadTurn } = host.client
  // The window closes while the machine is asked.
  let asked = 0
  host.client.prepareLeadTurn = () => {
    asked += 1
    return new Promise<never>(noop)
  }
  const setDraft = mount(host)
  await settle()
  setDraft('Plan the launch')
  await settle()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await allSettled()
  // Leaving the chat and coming back asks nothing twice: this window still waits for the answer.
  dispose!()
  mount(host)
  await allSettled()
  expect(asked).toBe(1)
  dispose!()
  reload()
  // The machine leaves it unprepared: it is asked once, however often the chat is opened.
  host.client.prepareLeadTurn = async (workspaceId, intentId) => {
    const { leadTurn } = await prepareLeadTurn(workspaceId, intentId)
    host.set({ ...leadTurn, state: 'blocked' })
    return { leadTurn: { ...leadTurn, state: 'blocked' } }
  }
  for (let opened = 0; opened < 3; opened += 1) {
    mount(host)
    await until(() => host.prepares.length > 0, 'the turn to be prepared')
    await allSettled()
    expect(host.prepares).toEqual(['intent-m-2'])
    dispose!()
  }
})

test('a turn this window did not send is left to the person, who has a button for it', async () => {
  const host = workspace()
  mount(host)
  await allSettled()
  expect(host.prepares).toEqual([])
  expect(document.body.textContent).toContain('Octy hasn’t prepared this turn yet.')
  tryAgain()!.click()
  await allSettled()
  expect(host.prepares).toEqual(['intent-m-first'])
  expect(tryAgain()).toBeUndefined()
})

test('a duplicate of the window that waits for its turn does not ask for it as well', async () => {
  const host = workspace()
  let asked = 0
  host.client.prepareLeadTurn = () => {
    asked += 1
    return new Promise<never>(noop)
  }
  const setDraft = mount(host)
  await settle()
  setDraft('Plan the launch')
  await settle()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await allSettled()
  expect(asked).toBe(1)
  // The duplicate is another load of the page, with a copy of this window's storage.
  const load = 'duplicate'
  const { unpreparedTurns }: typeof import('../../src/composer-submission-identity') = await import(
    `../../src/composer-submission-identity?${load}`
  )
  expect(unpreparedTurns.leftBehind('intent-m-2')).toBe(false)
  // The window reloads, and asks again: a duplicate made while it waits leaves that to it too.
  dispose!()
  reload()
  expect(unpreparedTurns.leftBehind('intent-m-2')).toBe(true)
  mount(host)
  await allSettled()
  expect(asked).toBe(2)
  expect(unpreparedTurns.leftBehind('intent-m-2')).toBe(false)
})
