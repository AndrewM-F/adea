// A streaming reply must not ask the host for its runs on every token: the
// run state is asked again only when an event that can end a turn lands. The
// DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { acceptRuntimeEvent, createTranscriptAccumulator, runStateCursor } =
  await import('../src/chat/model/transcript')
type Accumulator = ReturnType<typeof createTranscriptAccumulator>
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const event = (seq: number, kind: string): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-10-18T00:00:00Z',
    receivedAt: '2026-10-18T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    payload: { text: `text ${seq}` },
  }) as unknown as RuntimeEvent

/** The surface draws streamed states once per animation frame. */
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))

test('the cursor moves on turn-moving events only, also in a full window', () => {
  const deltas = Array.from({ length: 1_000 }, (_, index) =>
    event(index + 2, 'turn.assistant_delta')
  )
  expect(runStateCursor([event(1, 'turn.user_input'), ...deltas])).toBe('1:1')
  expect(runStateCursor([...deltas.slice(1), event(1_002, 'turn.result')])).toBe('1:1002')
  expect(runStateCursor(deltas)).toBeUndefined()
})

test('a streamed reply is drawn once per frame and asks for the run state once per turn-moving event', async () => {
  let runStateReads = 0
  let hasOlderReads = 0
  let publish!: (state: Accumulator) => void
  let state = createTranscriptAccumulator({
    runtimeSessionId: 'session-a',
    generation: 1,
    fromSequence: '1',
  })
  const model = {
    openTranscript: async () => ({
      state: () => state,
      subscribe: (listener: (next: Accumulator) => void) => {
        publish = listener
        return () => {}
      },
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => {
        hasOlderReads += 1
        return false
      },
      close: () => {},
    }),
    send: async () => {},
    cancel: async () => {
      throw new Error('not used')
    },
    runState: async () => {
      runStateReads += 1
      return 'running' as const
    },
  }
  const conversation = {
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
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <ChatView conversation={conversation as never} model={model as never} />,
    host
  )
  await until(() => publish !== undefined && runStateReads > 0, 'the transcript and run state')
  // Mounting asks for the run state through promises alone, so every such read has run by now.
  await promisesSettled()
  const settled = runStateReads
  // Sixty frames in one tick are drawn once, on the next animation frame.
  const drawsBefore = hasOlderReads
  state = acceptRuntimeEvent(state, event(1, 'turn.user_input'))
  publish(state)
  for (let seq = 2; seq <= 60; seq += 1) {
    state = acceptRuntimeEvent(state, event(seq, 'turn.assistant_delta'))
    publish(state)
  }
  await nextFrame()
  expect(hasOlderReads - drawsBefore).toBe(1)
  state = acceptRuntimeEvent(state, event(61, 'turn.result'))
  publish(state)
  await nextFrame()
  await until(() => runStateReads - settled >= 2, 'the run state re-asked for the result')
  await promisesSettled()
  expect(runStateReads - settled).toBe(2)
  dispose()
  host.remove()
})

test('a run held for an approval says so and keeps Stop; one waiting for a message has neither', async () => {
  const events = [event(1, 'turn.user_input')]
  const state = events.reduce(
    acceptRuntimeEvent,
    createTranscriptAccumulator({
      runtimeSessionId: 'session-a',
      generation: 1,
      fromSequence: '1',
    })
  )
  const show = async (runState: string) => {
    let asked = 0
    const model = {
      openTranscript: async () => ({
        state: () => state,
        subscribe: () => () => {},
        deliveredThrough: () => undefined,
        loadOlder: async () => {},
        hasOlder: () => false,
        close: () => {},
      }),
      send: async () => {},
      cancel: async () => {},
      runState: async () => {
        asked += 1
        return runState
      },
    }
    const conversation = {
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
      events,
      retention: { maxEvents: 1_000, complete: true },
    }
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ChatView conversation={conversation as never} model={model as never} />,
      host
    )
    await until(() => asked > 0, 'the run state')
    await promisesSettled()
    await nextFrame()
    const seen = {
      working: host.textContent?.includes('Working') === true,
      waiting: host.textContent?.includes('Waiting for a response from you') === true,
      stop: host.querySelector('button[aria-label="Stop"]') !== null,
    }
    dispose()
    host.remove()
    return seen
  }
  expect(await show('working')).toEqual({ working: true, waiting: false, stop: true })
  expect(await show('awaiting_approval')).toEqual({ working: false, waiting: true, stop: true })
  expect(await show('awaiting_input')).toEqual({ working: false, waiting: false, stop: false })
})
