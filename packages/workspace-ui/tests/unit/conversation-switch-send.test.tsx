// Sending and then opening another conversation before the send settles. One composer serves every
// conversation of the Agent view, so each step must stay with the conversation it began in.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ArtifactSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { useWorkspaceState, workspaceStore } = await import('@adea-ai/state')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { setOctyDefaultPayer } = await import('../../src/octy-payer')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
/** Turns of the event loop until `ready`, for the surface's lazily loaded parts. */
const until = async (ready: () => boolean) => {
  for (let index = 0; index < 400 && !ready(); index += 1) await wait()
  if (!ready()) throw new Error('The expected state was not reached')
}
const settle = async () => {
  for (let index = 0; index < 12; index += 1) await wait()
}
const noop = () => undefined
const settled = async () => undefined

const WORKSPACE = 'w-switch'
const lead = {
  id: 'agent-lead',
  workspaceId: WORKSPACE,
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channelOf = (id: string, agentId?: string) =>
  ({
    createdAt: '2026-11-27T21:00:00.000Z',
    id,
    kind: agentId ? 'direct_agent' : 'direct',
    agentId,
    lifecycleState: 'active',
    participants: [],
    title: id,
    updatedAt: '2026-11-27T21:00:00.000Z',
    version: 1,
    visibility: 'private',
    workspaceId: WORKSPACE,
  }) as unknown as ChannelSummary
const brief = {
  id: 'artifact-brief',
  filename: 'launch-brief.md',
  availability: 'available',
  deletionState: 'active',
  mediaType: 'text/markdown',
  sizeBytes: 512,
} as unknown as ArtifactSummary

const message = (channelId: string, id: string, bodyText: string): MessageSummary => ({
  id,
  workspaceId: WORKSPACE,
  channelId,
  bodyText,
  artifactIds: [],
  mentions: [],
  deleted: false,
  sender: { kind: 'user', userId: 'current-user' },
  sequence: 1,
  version: 1,
  createdAt: '2026-11-27T21:52:00.000Z',
  updatedAt: '2026-11-27T21:52:00.000Z',
})

type Post = Readonly<{
  channelId: string
  body: { bodyText: string; artifactIds: readonly string[]; idempotencyKey: string }
}>

function mount(
  channels: readonly ChannelSummary[],
  overrides: Record<string, unknown> = {},
  opening?: string,
  options: Readonly<{ fromKeyboard?: boolean }> = {}
) {
  const openings: string[] = []
  const [initial, setInitial] = createSignal(
    opening
      ? {
          channelId: channels[0]!.id,
          submission: {
            artifactIds: [],
            bodyText: opening,
            idempotencyKey: 'opening',
            mentions: [],
          },
          fromKeyboard: options.fromKeyboard,
        }
      : undefined
  )
  const [thread, setThread] = createSignal<string | null>(null)
  const posts: Post[] = []
  const answers: { ack: () => void; lose: () => void; conflict: () => void }[] = []
  const client = {
    listMessages: async (_workspaceId: string, channelId: string) => ({
      messages: [message(channelId, `m-${channelId}`, 'Earlier')],
    }),
    createMessage: (_workspaceId: string, channelId: string, body: Post['body']) => {
      posts.push({ channelId, body })
      const id = `sent-${posts.length}`
      return new Promise((resolve, reject) => {
        answers.push({
          ack: () =>
            resolve({ message: { ...message(channelId, id, body.bodyText), sequence: 2 } }),
          lose: () => reject(new Error('The connection closed')),
          conflict: () =>
            reject(Object.assign(new Error('Message idempotency conflict'), { status: 409 })),
        })
      })
    },
    getChannelLeadTurn: async () => ({ leadTurn: null }),
    localAgentPort: noop,
    hasLocalAgent: () => false,
    ...overrides,
  }
  const [shown, setShown] = createSignal(channels[0]!)
  const { changeDraftAttachments, setDraft } = workspaceStore.getState()
  for (const { id } of channels) {
    setDraft(id, '')
    changeDraftAttachments(id, () => [])
  }
  const draftOf = (channelId: string) => workspaceStore.getState().drafts[channelId] ?? ''
  const Surface = () => {
    const drafts = useWorkspaceState((state) => state.drafts)
    return (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[lead]}
          artifacts={[brief]}
          channel={shown()}
          client={client as never}
          draft={drafts()[shown().id] ?? ''}
          onDraftChange={(value) => setDraft(shown().id, value)}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          initialSubmission={initial()}
          onInitialSubmissionTaken={() => setInitial(undefined)}
          onInitialSubmissionFailed={(channelId) => openings.push(`failed ${channelId}`)}
          onSubmissionSettled={(channelId) => openings.push(`settled ${channelId}`)}
          onThreadDraftChange={(value) => setDraft(`thread:${thread()}`, value)}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft={drafts()[`thread:${thread()}`] ?? ''}
          threadRootMessageId={thread()}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    )
  }
  dispose = render(() => <Surface />, document.body)
  return {
    answers,
    draftOf,
    open: async (index: number) => {
      setShown(channels[index]!)
      await settle()
    },
    openings,
    openThread: async (rootId: string | null) => {
      setThread(rootId)
      await settle()
    },
    posts,
    type: async (channelId: string, value: string) => {
      setDraft(channelId, value)
      await settle()
    },
  }
}

const enter = () =>
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.getAttribute('aria-label') === label
  )
const again = () =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Send again' && !candidate.disabled
  )
const chips = () =>
  document.querySelectorAll('[aria-label="Selected attachments"] [data-slot="attachment"]')
const attachBrief = async () => {
  button('Attach an Artifact')!.click()
  await settle()
  ;[...document.querySelectorAll('[aria-label="Attach Artifact"] button')]
    .find((candidate) => candidate.textContent?.includes('launch-brief.md'))!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle()
}

test('a file attached in one conversation never goes with a message in another', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'See the brief')
  await attachBrief()
  expect(chips()).toHaveLength(1)

  await host.open(1)
  expect(chips()).toHaveLength(0)
  await host.type('c-two', 'Hello')
  enter()
  await until(() => host.posts.length === 1)
  expect(host.posts[0]).toMatchObject({ channelId: 'c-two', body: { artifactIds: [] } })
  host.answers[0]!.ack()
  await settle()

  // The first conversation still holds its draft and its file.
  await host.open(0)
  expect(host.draftOf('c-one')).toBe('See the brief')
  expect(chips()).toHaveLength(1)
})

test('a message acknowledged after opening another conversation leaves no draft to send again', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'Ship it')
  enter()
  await until(() => host.posts.length === 1)
  await host.open(1)
  await host.type('c-two', 'Something else')
  host.answers[0]!.ack()
  await settle()
  expect(host.draftOf('c-one')).toBe('')
  expect(host.draftOf('c-two')).toBe('Something else')
})

test('a send that fails after opening another conversation keeps its draft and its key', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'Ship it')
  enter()
  await until(() => host.posts.length === 1)
  await host.open(1)
  host.answers[0]!.lose()
  await settle()
  expect(host.draftOf('c-one')).toBe('Ship it')

  // Another message goes out in between; the lost one is still the same message when retried.
  await host.type('c-two', 'Hello')
  enter()
  await until(() => host.posts.length === 2)
  host.answers[1]!.ack()
  await settle()
  await host.open(0)
  enter()
  await until(() => host.posts.length === 3)
  expect(host.posts[2]!.channelId).toBe('c-one')
  expect(host.posts[2]!.body.idempotencyKey).toBe(host.posts[0]!.body.idempotencyKey)
})

test('a follow-up the running turn took is posted to its own conversation after a switch', async () => {
  const running = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-first',
    messageId: 'm-c-lead',
    state: 'running',
    availability: 'available',
    dispatchId: `dispatch_${'a'.repeat(32)}`,
  }
  let take!: () => void
  let asked = false
  let followed = false
  const host = mount([channelOf('c-lead', lead.id), channelOf('c-two')], {
    getChannelLeadTurn: async () => ({ leadTurn: running }),
    getLeadTurnStatus: async () => ({ leadTurn: running }),
    getLeadTurnProgress: async () => {
      followed = true
      return { events: [], nextSequence: 0, leadTurn: running }
    },
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    messageLeadTurn: () => {
      asked = true
      return new Promise((resolve) => {
        take = () => resolve({ outcome: 'delivered' })
      })
    },
  })
  await until(() => followed)
  await settle()
  await host.type('c-lead', 'Use the blue palette')
  enter()
  await until(() => asked)
  await host.open(1)
  take()
  await until(() => host.posts.length === 1)
  expect(host.posts[0]).toMatchObject({
    channelId: 'c-lead',
    body: { bodyText: 'Use the blue palette' },
  })
  // Answered, so the same words in a later test are a new message and not this one sent again.
  host.answers[0]!.ack()
  await settle()
})

test('a message acknowledged after its view closed leaves no draft to send again', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'Ship it')
  enter()
  await until(() => host.posts.length === 1)
  dispose!()
  dispose = undefined
  host.answers[0]!.ack()
  await settle()
  expect(host.draftOf('c-one')).toBe('')
})

test('text written over a sent draft is kept when the send is acknowledged late', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'Ship it')
  enter()
  await until(() => host.posts.length === 1)
  await host.open(1)
  await host.type('c-one', 'Wait, not yet')
  host.answers[0]!.ack()
  await settle()
  expect(host.draftOf('c-one')).toBe('Wait, not yet')
})

test('a reply acknowledged after its thread closed leaves no draft to send again', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => document.querySelector('[data-message-id="m-c-one"]') !== null)
  await host.openThread('m-c-one')
  await host.type('thread:m-c-one', 'Agreed')
  document
    .querySelector('[data-conventional-thread] form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => host.posts.length === 1)
  await host.openThread(null)
  host.answers[0]!.ack()
  await settle()
  expect(host.draftOf('thread:m-c-one')).toBe('')
})

test('a reply the server already has clears its draft instead of saying it was not sent', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => document.querySelector('[data-message-id="m-c-one"]') !== null)
  await host.openThread('m-c-one')
  await host.type('thread:m-c-one', 'Agreed')
  document
    .querySelector('[data-conventional-thread] form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => host.posts.length === 1)
  // Sent again after a reload, it is sealed anew, which the server refuses under a key it has.
  host.answers[0]!.conflict()
  await settle()
  expect(host.draftOf('thread:m-c-one')).toBe('')
  expect(recordedToasts).toEqual([])
})

test('an opening message acknowledged after opening another conversation settles, never fails', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')], {}, 'Plan the launch')
  await until(() => host.posts.length === 1)
  await host.open(1)
  host.answers[0]!.ack()
  await settle()
  expect(host.openings).toEqual(['settled c-one'])
})

const refusedLead = () => {
  const refused = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-first',
    messageId: 'm-c-lead',
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'MODEL_NOT_READY',
    readinessReason: 'MODEL_UNAVAILABLE',
  }
  return mount([channelOf('c-lead', lead.id)], {
    getChannelLeadTurn: async () => ({ leadTurn: refused }),
    getLeadTurnStatus: async () => ({ leadTurn: refused }),
    listModelConnections: async () => ({ connections: [] }),
    getWorkspaceModelDefaults: async () => ({ availability: 'unavailable' }),
  })
}

test('a payer changed after a lost answer sends a new message, not the old one with other terms', async () => {
  const host = refusedLead()
  setOctyDefaultPayer(WORKSPACE, 'hq_managed')
  try {
    await until(() => Boolean(again()))
    again()!.click()
    await until(() => host.posts.length === 1)
    host.answers[0]!.lose()
    setOctyDefaultPayer(WORKSPACE, 'byo_api')
    await until(() => Boolean(again()))
    again()!.click()
    await until(() => host.posts.length === 2)
    const [first, second] = host.posts.map(({ body }) => body as Record<string, unknown>)
    expect(JSON.stringify(first)).toContain('hq_managed')
    expect(JSON.stringify(second)).toContain('byo_api')
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey)
  } finally {
    setOctyDefaultPayer(WORKSPACE, undefined)
  }
})

test('Send again after a lost answer repeats the same message', async () => {
  const host = refusedLead()
  await until(() => Boolean(again()))
  again()!.click()
  await until(() => host.posts.length === 1)
  host.answers[0]!.lose()
  await until(() => Boolean(again()))
  again()!.click()
  await until(() => host.posts.length === 2)
  expect(host.posts[1]!.body).toMatchObject({ bodyText: 'Earlier' })
  expect(host.posts[1]!.body.idempotencyKey).toBe(host.posts[0]!.body.idempotencyKey)
})

test('a follow-up the run took is never also a turn of its own when only its post failed', async () => {
  const dispatchId = `dispatch_${'a'.repeat(32)}`
  let turn: Record<string, unknown> = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-first',
    messageId: 'm-c-lead',
    state: 'running',
    availability: 'available',
    dispatchId,
  }
  let reads = 0
  let steers = 0
  let endRead = false
  const host = mount([channelOf('c-lead', lead.id)], {
    getChannelLeadTurn: async () => ({ leadTurn: turn }),
    getLeadTurnStatus: async () => {
      if (turn.state === 'completed') endRead = true
      return { leadTurn: turn }
    },
    getLeadTurnProgress: async () => {
      reads += 1
      return { events: [], nextSequence: 0, leadTurn: turn }
    },
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    listModelConnections: async () => ({ connections: [] }),
    messageLeadTurn: async () => {
      steers += 1
      return { outcome: 'delivered' }
    },
  })
  await until(() => reads === 1)
  await settle()
  // Its own words: a message another test left unsent in this conversation keeps its key.
  await host.type('c-lead', 'Use the green palette')
  enter()
  await until(() => host.posts.length === 1)
  host.answers[0]!.lose()
  await settle()

  // The run ends, with the follow-up answered, before the person sends again.
  turn = { ...turn, state: 'completed' }
  button('Refresh status')!.click()
  await until(() => endRead)
  await settle()
  enter()
  await until(() => host.posts.length === 2)
  expect(steers).toBe(1)
  expect(host.posts[1]!.body.idempotencyKey).toBe(host.posts[0]!.body.idempotencyKey)
  expect(host.posts[1]!.body).not.toHaveProperty('leadTurn')
})

const reply = () =>
  document
    .querySelector('[data-conventional-thread] form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
const errors = () => recordedToasts.filter(({ tone }) => tone === 'error')

test('a send that fails after its conversation was left says so, and names it', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'For the first')
  enter()
  await until(() => host.posts.length === 1)
  await host.open(1)
  host.answers[0]!.lose()
  await settle()
  expect(errors()).toEqual([
    { tone: 'error', title: 'Not sent. Your draft is kept.', description: 'c-one' },
  ])
  expect(host.draftOf('c-one')).toBe('For the first')
})

test('a reply that fails after its thread closed says so, and names the conversation', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => document.querySelector('[data-message-id="m-c-one"]') !== null)
  await host.openThread('m-c-one')
  await host.type('thread:m-c-one', 'Agreed')
  reply()
  await until(() => host.posts.length === 1)
  await host.openThread(null)
  host.answers[0]!.lose()
  await settle()
  expect(errors()).toEqual([
    { tone: 'error', title: 'Not sent. Your draft is kept.', description: 'c-one' },
  ])
  expect(host.draftOf('thread:m-c-one')).toBe('Agreed')

  // In the thread still open, the composer says it, once.
  clearRecordedToasts()
  await host.openThread('m-c-one')
  reply()
  await until(() => host.posts.length === 2)
  host.answers[1]!.lose()
  await settle()
  expect(errors()).toEqual([{ tone: 'error', title: 'Not sent. Your draft is kept.' }])
})

test('a send that fails after the view closed says so', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'For the first')
  enter()
  await until(() => host.posts.length === 1)
  dispose!()
  dispose = undefined
  host.answers[0]!.lose()
  await settle()
  expect(errors().map(({ description }) => description)).toEqual(['c-one'])
})

test('a send or reply that fails after its workspace was left does not claim a kept draft', async () => {
  workspaceStore.getState().switchWorkspace(WORKSPACE)
  await settle()
  const cleared = {
    tone: 'error',
    title: 'Not sent because you switched workspaces. Your draft is kept there.',
    description: 'c-one',
  }
  const leave = async () => {
    workspaceStore.getState().switchWorkspace('w-other')
    dispose!()
    dispose = undefined
    await settle()
  }
  const host = mount([channelOf('c-one')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'For the first')
  enter()
  await until(() => host.posts.length === 1)
  await leave()
  host.answers[0]!.lose()
  await settle()
  expect(errors()).toEqual([cleared])

  clearRecordedToasts()
  workspaceStore.getState().switchWorkspace(WORKSPACE)
  await settle()
  const second = mount([channelOf('c-one')])
  await until(() => document.querySelector('[data-message-id="m-c-one"]') !== null)
  await second.openThread('m-c-one')
  await second.type('thread:m-c-one', 'Agreed')
  reply()
  await until(() => second.posts.length === 1)
  await leave()
  second.answers[0]!.lose()
  await settle()
  expect(errors()).toEqual([cleared])
})

test('a send that fails in the conversation still shown says so once', async () => {
  const host = mount([channelOf('c-one'), channelOf('c-two')])
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-one', 'For the first')
  enter()
  await until(() => host.posts.length === 1)
  host.answers[0]!.lose()
  await settle()
  expect(errors()).toEqual([{ tone: 'error', title: 'Not sent. Your draft is kept.' }])
})

test('a send left before its model was settled still goes, to its own conversation', async () => {
  const defaults = Promise.withResolvers<unknown>()
  const host = mount([channelOf('c-lead', lead.id), channelOf('c-two')], {
    listModelConnections: async () => ({ connections: [] }),
    getWorkspaceModelDefaults: () => defaults.promise,
  })
  await until(() => Boolean(button('Attach an Artifact')))
  await host.type('c-lead', 'Plan the launch')
  enter()
  await settle()
  await host.open(1)
  expect(host.posts).toEqual([])
  defaults.resolve({ availability: 'unavailable' })
  await until(() => host.posts.length === 1)
  expect(host.posts[0]).toMatchObject({ channelId: 'c-lead', body: { leadTurn: true } })
  host.answers[0]!.ack()
  await settle()
  expect(errors()).toEqual([])
  expect(host.draftOf('c-lead')).toBe('')
})

for (const fromKeyboard of [true, false])
  test(`a first message sent ${fromKeyboard ? 'from' : 'without'} the keyboard ${fromKeyboard ? 'moves' : 'does not move'} focus to its conversation`, async () => {
    const host = mount([channelOf('c-one')], {}, 'Ship it', { fromKeyboard })
    await until(() => host.posts.length === 1)
    await wait(40)
    expect(document.activeElement?.id === 'composer-c-one').toBe(fromKeyboard)
  })

const opener = () =>
  document.querySelector<HTMLElement>('[data-message-id="m-c-one"] button[aria-label="Thread"]')

test('closing a thread gives the keyboard back to the message it was opened from', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => opener() !== null)
  await host.openThread('m-c-one')
  await until(() => Boolean(button('Close thread')))
  button('Close thread')!.focus()
  await host.openThread(null)
  expect(document.activeElement === opener()).toBe(true)

  // Focus the person moved elsewhere is left alone.
  await host.openThread('m-c-one')
  await until(() => Boolean(button('Close thread')))
  button('Attach an Artifact')!.focus()
  await host.openThread(null)
  expect(document.activeElement === button('Attach an Artifact')).toBe(true)
})

test('a thread opened from the keyboard puts the keyboard in its reply box', async () => {
  const host = mount([channelOf('c-one')])
  await until(() => opener() !== null)
  opener()!.focus()
  await host.openThread('m-c-one')
  await until(() => document.activeElement?.id === 'composer-thread-m-c-one')
})

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
test('a thread closed with the focus inside gives it back to the button that opens it', async () => {
  const alpha = channelOf('c-thread')
  const view = mount([alpha])
  await until(() => button('Thread') !== undefined, 'the message')
  await view.openThread(`m-${alpha.id}`)
  button('Close thread')!.focus()
  await view.openThread(null)
  await frame()
  expect(document.activeElement).toBe(button('Thread')!)

  // Closed from elsewhere, it moves nothing.
  await view.openThread(`m-${alpha.id}`)
  document.querySelector('textarea')!.focus()
  await view.openThread(null)
  await frame()
  expect(document.activeElement).toBe(document.querySelector('textarea'))
})
