import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { TaskSuggestions } = await import('../../src/task-suggestions')
const { pendingSuggestions } = await import('../../src/task-suggestions-model')
const { encodeOctySuggestion } = await import('@adea-ai/types')
type OpenedMessage = import('@adea-ai/types').OpenedMessage

// Suggested tasks (adea#446): Octy's proposals wait atop the Tasks list. Nothing runs before
// Accept; Accept makes one queued Task for Octy; Dismiss only takes the suggestion down, and its
// source item is never suggested again.

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const octy = { id: 'agent-octy', name: 'Octy' }

const suggestion = (id: string, title: string, extra: Partial<OpenedMessage> = {}) =>
  ({
    id,
    channelId: 'lead-channel',
    sequence: 1,
    sender: { kind: 'system', systemId: 'octy.suggestion' },
    bodyText: encodeOctySuggestion({
      title,
      why: 'From CI · failed twice this week',
      firstStep: 'Read the last run log.',
    }),
    createdAt: `2026-12-19T1${id.length % 10}:00:00.000Z`,
    updatedAt: '2026-12-19T10:00:00.000Z',
    deleted: false,
    version: 1,
    artifactIds: [],
    mentions: [],
    ...extra,
  }) as unknown as OpenedMessage

function fakeClient(messages: OpenedMessage[]) {
  const calls: string[] = []
  const client = {
    listMessages: async () => ({ messages }),
    createTask: async (_workspace: string, input: { title: string; objective: string }) => {
      calls.push(`create:${input.title}`)
      return {
        task: { id: 'task-1', version: 1, lifecycleState: 'created', title: input.title },
      }
    },
    queueTask: async (_workspace: string, taskId: string) => {
      calls.push(`queue:${taskId}`)
      return { task: { id: taskId, version: 2, lifecycleState: 'queued' } }
    },
    deleteMessage: async (_workspace: string, messageId: string) => {
      calls.push(`delete:${messageId}`)
      return { message: {} }
    },
  }
  return { client, calls }
}

const buttonIn = (row: Element, text: string) =>
  [...row.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)!

function mount(client: ReturnType<typeof fakeClient>['client']) {
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <TaskSuggestions
        client={client as never}
        workspaceId={WORKSPACE}
        agent={octy}
        channelId="lead-channel"
      />
    ),
    container
  )
  return { container, button: buttonIn }
}

test('pending suggestions: live octy.suggestion messages only, newest first', () => {
  const messages = [
    suggestion('a', 'Renew the certificate'),
    suggestion('bb', 'Reply to Dana'),
    suggestion('ccc', 'Dismissed one', { deleted: true }),
    {
      ...suggestion('dddd', 'Not a suggestion'),
      sender: { kind: 'system', systemId: 'octy.brief' },
    } as OpenedMessage,
  ]
  expect(pendingSuggestions(messages).map((item) => item.suggestion.title)).toEqual([
    'Reply to Dana',
    'Renew the certificate',
  ])
})

test('a suggestion never runs without Accept', async () => {
  const { client, calls } = fakeClient([suggestion('a', 'Renew the certificate')])
  const { container } = mount(client)
  await settle()
  const section = container.querySelector('section[aria-label="Suggested"]')!
  expect(section.textContent).toContain('Suggested · 1')
  expect(section.textContent).toContain('Renew the certificate')
  // Shown, read again, and left alone: no Task is made, queued or started.
  await settle()
  expect(calls).toEqual([])
})

test('Accept makes one queued Task for the agent, then takes the suggestion down', async () => {
  const { client, calls } = fakeClient([suggestion('a', 'Renew the certificate')])
  const { container, button } = mount(client)
  await settle()
  const row = container.querySelector('section[aria-label="Suggested"] li')!
  button(row, 'Accept').click()
  await settle()
  expect(calls).toEqual(['create:Renew the certificate', 'queue:task-1', 'delete:a'])
  expect(container.querySelector('section[aria-label="Suggested"]')).toBeNull()
  expect(recordedTitles()).toContain('Task added')
})

test('Dismiss only takes the suggestion down: no Task, nothing queued', async () => {
  const { client, calls } = fakeClient([suggestion('a', 'Renew the certificate')])
  const { container, button } = mount(client)
  await settle()
  const row = container.querySelector('section[aria-label="Suggested"] li')!
  button(row, 'Dismiss').click()
  await settle()
  expect(calls).toEqual(['delete:a'])
  expect(container.querySelector('section[aria-label="Suggested"]')).toBeNull()
  expect(recordedTitles()).toContain('Suggestion dismissed')
})

test('another workspace never shows, or accepts, the suggestions of the one just left', async () => {
  const [workspace, setWorkspace] = createSignal('left')
  let answerLate: (() => void) | undefined
  const { client } = fakeClient([])
  client.listMessages = (async (id: string) => {
    if (id === 'left') return { messages: [suggestion('a', 'Renew the certificate')] }
    await new Promise<void>((done) => (answerLate = done))
    return { messages: [suggestion('bb', 'Reply to Dana')] }
  }) as never
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <TaskSuggestions
        client={client as never}
        workspaceId={workspace()}
        agent={octy}
        channelId={`lead-${workspace()}`}
      />
    ),
    container
  )
  await settle()
  expect(container.textContent).toContain('Renew the certificate')
  setWorkspace('next')
  await settle()
  expect(container.textContent).toBe('')
  const late = answerLate!
  setWorkspace('left')
  await settle()
  late()
  await settle()
  expect(container.textContent).toContain('Renew the certificate')
  expect(container.textContent).not.toContain('Reply to Dana')
})

const both = () => [suggestion('a', 'Renew the certificate'), suggestion('bb', 'Reply to Dana')]

test('a read already on its way does not bring back a dismissed one, or rebuild the rest', async () => {
  const { client } = fakeClient([])
  const reads: ((page: { messages: OpenedMessage[] }) => void)[] = []
  client.listMessages = () => new Promise((done) => reads.push(done))
  const { container } = mount(client)
  await settle()
  reads[0]!({ messages: both() })
  await settle()
  const rowOf = (title: string) =>
    [...container.querySelectorAll('li')].find((entry) => entry.textContent?.includes(title))
  // The poll's next read is sent, then one is dismissed, then the read answers.
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  expect(reads).toHaveLength(2)
  const kept = buttonIn(rowOf('Renew the certificate')!, 'Accept')
  kept.focus()
  buttonIn(rowOf('Reply to Dana')!, 'Dismiss').click()
  await settle()
  reads[1]!({ messages: both() })
  await settle()
  expect(rowOf('Reply to Dana')).toBeUndefined()
  expect(buttonIn(rowOf('Renew the certificate')!, 'Accept')).toBe(kept)
  expect(document.activeElement).toBe(kept)
})

test('nothing to suggest shows nothing', async () => {
  const { client } = fakeClient([])
  const { container } = mount(client)
  await settle()
  expect(container.querySelector('section[aria-label="Suggested"]')).toBeNull()
})

test('a list nobody can see reads nothing, and reads at once when it is shown again', async () => {
  const { client } = fakeClient([])
  let reads = 0
  const listMessages = client.listMessages
  client.listMessages = async () => {
    reads += 1
    return listMessages()
  }
  // Runs the 30 s poll by hand.
  const realSetInterval = globalThis.setInterval
  let tick: (() => void) | undefined
  globalThis.setInterval = ((run: () => void, ms: number) => {
    if (ms === 30_000) tick = run
    return realSetInterval(() => undefined, 1_000_000)
  }) as typeof setInterval
  let visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  })
  try {
    mount(client)
    await settle()
    expect(reads).toBe(1)
    tick!()
    await settle()
    expect(reads).toBe(2)
    visibility = 'hidden'
    tick!()
    await settle()
    expect(reads).toBe(2)
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(reads).toBe(3)
  } finally {
    globalThis.setInterval = realSetInterval
    Reflect.deleteProperty(document, 'visibilityState')
  }
})

test('a double click on Accept starts one task, not the next that moves under it', async () => {
  const { client, calls } = fakeClient([
    suggestion('a', 'Renew the certificate'),
    suggestion('bb', 'Reply to Dana'),
  ])
  const { container, button } = mount(client)
  await settle()
  for (const detail of [1, 2]) {
    const row = container.querySelector('section[aria-label="Suggested"] li')!
    button(row, 'Accept').dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
    await settle()
  }
  expect(calls.filter((call) => call.startsWith('create:'))).toEqual(['create:Reply to Dana'])
})
