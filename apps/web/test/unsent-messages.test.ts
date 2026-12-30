// The messages of one conversation that wait for the network (adea#432), as its page keeps, sends
// and gives them back.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { IDBFactory } from 'fake-indexeddb'

GlobalRegistrator.register({ url: 'http://localhost/agents/ws-1/ch-1' })
globalThis.indexedDB = new IDBFactory()
globalThis.fetch = mock(async () =>
  Response.json({ user: { id: 'person-a' }, session: { id: 's' } })
) as unknown as typeof fetch

const { createEffect, createRoot, createSignal, flush } = await import('solid-js')
const { ApiClientError } = await import('@adea-ai/api-client')
const { workspaceStore } = await import('@adea-ai/state')
const { publishMachineSelection } = await import('@adea-ai/workspace-ui/machine-selection')
const { useUnsentMessages } = await import('../src/components/remote/offline/unsent-messages')
const { offlineStore } = await import('../src/lib/offline/current')
const { reportOffline, reportOnline } = await import('../src/lib/offline/status')

const conversation = { workspaceId: 'ws-1', channelId: 'ch-1' }
const typed = (id: string, artifactIds: string[] = []) => ({
  submission: { artifactIds, bodyText: `Message ${id}`, idempotencyKey: id, mentions: [] },
})
const pages: (() => void)[] = []

/** One tab's page: `sends` is what its conversation was handed to send, in order. */
function tab() {
  const [ready, setReady] = createSignal(false)
  const [machineRead, setMachineRead] = createSignal(true)
  const handed: string[] = []
  const unsent = createRoot((dispose) => {
    pages.push(dispose)
    const messages = useUnsentMessages(conversation, ready, machineRead)
    createEffect(messages.submission, (next) => {
      if (next) handed.push(next.submission.idempotencyKey)
    })
    return messages
  })
  return {
    unsent,
    /** Every message its conversation was given to send. */
    handed,
    open: () => {
      setReady(true)
      flush()
    },
    /** The workspace connects, and knows its machine only with the server there. */
    connect: async (withServer: boolean) => {
      setReady(false)
      setMachineRead(withServer)
      flush()
      setReady(true)
      await settle()
    },
    sending: () => unsent.submission()?.submission.idempotencyKey,
    waiting: () => unsent.waiting().map(({ submission }) => submission.idempotencyKey),
  }
}

const kept = async () =>
  (await offlineStore().unsent()).map(({ submission }) => submission.idempotencyKey)
const draft = () => workspaceStore.getState().drafts['ch-1'] ?? ''

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 40))
  flush()
}

/** Waits for `done`, for as long as a busy machine needs to write the change down. */
async function until(done: () => boolean) {
  for (const end = Date.now() + 3000; !done() && Date.now() < end;) await settle()
}

/** Writes `ids` without a network in `page`, which is back online after. */
async function writeOffline(page: ReturnType<typeof tab>, ...messages: ReturnType<typeof typed>[]) {
  reportOffline()
  flush()
  for (const message of messages)
    expect(await page.unsent.keep(message, new TypeError('Failed to fetch'))).toBe(true)
  reportOnline()
  await settle()
}

beforeEach(async () => {
  await offlineStore().confirm('person-a')
})

afterEach(async () => {
  for (const dispose of pages.splice(0)) dispose()
  for (const id of await kept()) await offlineStore().dequeue(id)
  workspaceStore.getState().setDraft('ch-1', '')
  workspaceStore.getState().changeDraftAttachments('ch-1', () => [])
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a message taken back in one tab is not sent by another', async () => {
  const here = tab()
  await writeOffline(here, typed('a'), typed('b'))
  const there = tab()
  await until(() => there.waiting().length === 2)
  expect(there.waiting()).toEqual(['a', 'b'])
  here.unsent.backToDraft(here.unsent.waiting()[0]!)
  await settle()
  expect(await kept()).toEqual(['b'])
  there.open()
  await until(() => there.sending() === 'b')
  expect(there.sending()).toBe('b')
})

test('a message being sent cannot be taken back as well', async () => {
  const page = tab()
  await writeOffline(page, typed('a'), typed('b'))
  page.open()
  await until(() => page.sending() === 'a')
  expect(page.sending()).toBe('a')
  expect(page.waiting()).toEqual(['b'])
})

test('a message taken back just as the network returns is not sent as well', async () => {
  const page = tab()
  await writeOffline(page, typed('a'), typed('b'))
  const [message] = page.unsent.waiting()
  // The page connects, and Edit is pressed while it still looks at what is kept.
  const store = offlineStore()
  const { unsent } = store
  const looked = Promise.withResolvers<void>()
  store.unsent = async () => {
    const messages = await unsent()
    await looked.promise
    return messages
  }
  page.open()
  await settle()
  store.unsent = unsent
  page.unsent.backToDraft(message!)
  flush()
  page.unsent.backToDraft(message!)
  looked.resolve()
  await until(() => page.handed.length > 0)
  await settle()
  expect(page.handed).toEqual(['b'])
  page.unsent.settled()
  await settle()
  // Sent again unchanged without a network, it is one that waits like any other.
  await writeOffline(page, message!)
  await until(() => page.sending() === 'a')
  expect(page.sending()).toBe('a')
  expect(draft()).toBe('Message a')
})

test('a message given back keeps its attachments', async () => {
  const page = tab()
  await writeOffline(page, typed('a', ['artifact-1']))
  workspaceStore.getState().changeDraftAttachments('ch-1', () => ['artifact-2'])
  page.unsent.backToDraft(page.unsent.waiting()[0]!)
  await until(() => draft() !== '')
  expect(draft()).toBe('Message a')
  expect(workspaceStore.getState().draftAttachments['ch-1']).toEqual(['artifact-1', 'artifact-2'])
})

test('a message refused because the sign-in ended waits for the same person', async () => {
  const page = tab()
  await writeOffline(page, typed('a'))
  page.open()
  await until(() => page.sending() === 'a')
  expect(page.sending()).toBe('a')
  // What the client's transport does with a 401 before the send sees it.
  await offlineStore().lock()
  page.unsent.failed(new ApiClientError('Unauthorized', 401))
  await settle()
  await offlineStore().confirm('person-a')
  expect(await kept()).toEqual(['a'])
  expect(draft()).toBe('')
})

test('a page opened without a network waits for its machine before it judges a message', async () => {
  const machine = { deviceId: 'mac', runtimeNodeId: 'node', name: 'Mac', state: 'online' }
  const connectTo = (chosen: typeof machine | null) =>
    publishMachineSelection('ws-1', {
      machines: [],
      choice: { machine: chosen, reason: chosen ? 'chosen' : 'no_machine' } as never,
    })
  connectTo(machine)
  await settle()
  await writeOffline(tab(), typed('a'))
  // Opened again: what is kept here names no machine.
  connectTo(null)
  const page = tab()
  await page.connect(false)
  expect(page.waiting()).toEqual(['a'])
  expect(draft()).toBe('')
  connectTo(machine)
  await page.connect(true)
  expect(page.sending()).toBe('a')
  // One that has no machine any more is the person's to send again.
  page.unsent.settled()
  await settle()
  await writeOffline(page, typed('b'))
  expect(page.sending()).toBe('b')
  page.unsent.failed(new Error('No answer'))
  connectTo(null)
  const later = tab()
  await later.connect(true)
  expect(draft()).toBe('Message b')
})
