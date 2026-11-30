// The host hands the surface a new conversation object for the same session on
// every draft keystroke (and on title and lifecycle refreshes). Only a change of
// session, generation, model or attach policy may restart the transcript stream,
// and only a turn-moving event, a status or a generation may re-ask the run state.
// The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { createTranscriptAccumulator } = await import('../src/chat/model/transcript')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))

const conversationOf = (over: Record<string, unknown> = {}) => ({
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'active',
  archived: false,
  projection: 'chat',
  generation: 1,
  version: 1,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
  ...over,
})

test('a new conversation object for the same session keeps the stream and the run state', async () => {
  let opens = 0
  let closes = 0
  let runStateReads = 0
  const model = {
    openTranscript: async () => {
      opens += 1
      const state = createTranscriptAccumulator({
        runtimeSessionId: 'session-a',
        generation: 1,
        fromSequence: '1',
      })
      return {
        state: () => state,
        subscribe: () => () => {},
        close: () => {
          closes += 1
        },
      }
    },
    send: async () => {},
    cancel: async () => {},
    runState: async () => {
      runStateReads += 1
      return 'running' as const
    },
  }
  const [conversation, setConversation] = createSignal(conversationOf())
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <ChatView conversation={conversation() as never} model={model as never} />,
    host
  )
  await until(() => opens === 1 && runStateReads > 0, 'the transcript and the run state')
  await promisesSettled()
  const reads = runStateReads
  // Three keystrokes: each one is a new object with the same identity.
  for (const draft of ['h', 'he', 'hey']) {
    setConversation(conversationOf({ draft }))
    // A restarted stream or a re-asked run state would start from this update's promise work.
    await promisesSettled()
  }
  expect(opens).toBe(1)
  expect(closes).toBe(0)
  expect(runStateReads).toBe(reads)
  // A status change is a reason to ask again; a new generation reattaches.
  setConversation(conversationOf({ status: 'ready' }))
  await until(() => runStateReads === reads + 1, 'the run state re-asked for the new status')
  setConversation(conversationOf({ generation: 2 }))
  await until(() => opens === 2 && closes === 1, 'the stream reattached for generation 2')
  dispose()
  host.remove()
})

test('a streamed frame keeps the command chips and the context figures when they read the same', async () => {
  const { acceptRuntimeEvent } = await import('../src/chat/model/transcript')
  type Accumulator = ReturnType<typeof createTranscriptAccumulator>
  let seq = 0
  const base = (kind: string, payload: unknown, over: Record<string, unknown> = {}) => {
    seq += 1
    return {
      schemaVersion: 1,
      eventId: `event-${seq}`,
      runtimeSessionId: 'session-a',
      harnessRunId: 'run-a',
      generation: 1,
      seq: String(seq),
      occurredAt: '2026-11-10T05:00:00.000Z',
      receivedAt: '2026-11-10T05:00:01.000Z',
      source: 'acp',
      sourceEventId: `source:${seq}`,
      confidence: 'authoritative',
      classification: 'workspace_metadata',
      kind,
      payload,
      ...over,
    } as never
  }
  let state: Accumulator = createTranscriptAccumulator({
    runtimeSessionId: 'session-a',
    generation: 1,
    fromSequence: '0',
  })
  let publish!: (next: Accumulator) => void
  const model = {
    openTranscript: async () => ({
      state: () => state,
      subscribe: (listener: (next: Accumulator) => void) => {
        publish = listener
        return () => {}
      },
      close: () => {},
    }),
    send: async () => {},
    cancel: async () => {},
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <ChatView conversation={conversationOf() as never} model={model as never} />,
    host
  )
  await until(() => publish !== undefined, 'the transcript subscription')
  state = acceptRuntimeEvent(
    state,
    base('commands.available', { schemaVersion: 1, commands: [{ name: 'review' }] })
  )
  publish(state)
  await nextFrame()
  const chip = host.querySelector('[data-chat-command-suggestions] button')
  expect(chip?.textContent).toContain('/review')
  for (let index = 0; index < 3; index += 1) {
    state = acceptRuntimeEvent(
      state,
      base('turn.assistant_delta', { text: `token ${index}` }, { source: 'native' })
    )
    publish(state)
    await nextFrame()
  }
  expect(host.querySelector('[data-chat-command-suggestions] button')).toBe(chip)
  dispose()
  host.remove()
})

test('the handoff section keeps its child rows across streamed frames', async () => {
  const { acceptRuntimeEvent } = await import('../src/chat/model/transcript')
  type Accumulator = ReturnType<typeof createTranscriptAccumulator>
  let state: Accumulator = createTranscriptAccumulator({
    runtimeSessionId: 'session-a',
    generation: 1,
    fromSequence: '0',
  })
  let publish!: (next: Accumulator) => void
  const model = {
    openTranscript: async () => ({
      state: () => state,
      subscribe: (listener: (next: Accumulator) => void) => {
        publish = listener
        return () => {}
      },
      close: () => {},
    }),
    send: async () => {},
    cancel: async () => {},
  }
  const childObservations = {
    availability: 'available' as const,
    complete: true,
    totalChildren: 1,
    children: [
      {
        delegationId: 'delegation-1',
        role: 'reviewer',
        state: 'running' as const,
        awaitingInput: false,
        stopRequested: false,
        updatedAt: '2026-11-10T05:00:00.000Z',
      },
    ],
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversationOf() as never}
        model={model as never}
        handoff={{ childObservations }}
      />
    ),
    host
  )
  await until(
    () => publish !== undefined && host.querySelector('.dev-handoff__child') !== null,
    'the transcript subscription and the child row'
  )
  const row = host.querySelector('.dev-handoff__child')
  for (let seq = 1; seq <= 3; seq += 1) {
    state = acceptRuntimeEvent(state, {
      schemaVersion: 1,
      eventId: `event-${seq}`,
      runtimeSessionId: 'session-a',
      harnessRunId: 'run-a',
      generation: 1,
      seq: String(seq),
      occurredAt: '2026-11-10T05:00:00.000Z',
      receivedAt: '2026-11-10T05:00:00.000Z',
      source: 'native',
      sourceEventId: `source-${seq}`,
      confidence: 'authoritative',
      classification: 'workspace_private',
      kind: 'turn.assistant_delta',
      payload: { text: `token ${seq}` },
    } as never)
    publish(state)
    await nextFrame()
  }
  expect(host.querySelector('.dev-handoff__child')).toBe(row)
  dispose()
  host.remove()
})

test('the surface reads the conversation prop only where it is owned', async () => {
  // A host's conditional expression reaches the surface as a getter that builds a memo on each
  // read. Read in an effect callback, that memo has no owner, which Solid 2 refuses: the
  // agent view's error boundary then replaced the whole page.
  const { getOwner } = await import('solid-js')
  let opens = 0
  const model = {
    openTranscript: async () => {
      opens += 1
      const state = createTranscriptAccumulator({
        runtimeSessionId: 'session-a',
        generation: 1,
        fromSequence: '1',
      })
      return { state: () => state, subscribe: () => () => {}, close: () => {} }
    },
    send: async () => {},
    cancel: async () => {},
  }
  const unowned: number[] = []
  let reads = 0
  const conversation = conversationOf()
  const props = {
    get conversation() {
      reads += 1
      if (getOwner() === null) unowned.push(reads)
      return conversation as never
    },
    model: model as never,
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ChatView {...props} />, host)
  await until(() => opens === 1, 'the transcript')
  await promisesSettled()
  expect(reads).toBeGreaterThan(0)
  expect(unowned).toEqual([])
  dispose()
  host.remove()
})
