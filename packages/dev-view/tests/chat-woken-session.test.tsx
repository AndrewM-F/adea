// Device run 2026-12-18 (adea#394): waking a slept agent session left its chat on the old session
// generation. The host ended the chat's stream as stale; chat showed "This transcript belongs to
// an older runtime generation." and "Transcript needs a fresh runtime event window." as toasts that
// stayed, the thread stayed empty and a message sent there never reached the woken agent. Chat
// now reads the session again, follows its new generation and raises neither toast. Its toasts
// also go with it when another session is shown.
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const shownToasts = new Map<number, string>()
const everShown: string[] = []
let toastId = 0
const shown = (title: string) => {
  shownToasts.set(++toastId, title)
  everShown.push(title)
  return toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: (id: number) => void shownToasts.delete(id),
  },
}))
afterAll(() => {
  void mock.module(TOAST_MODULE, () => realToastModule)
})

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { createTranscriptAccumulator, acceptRuntimeStreamFrame } =
  await import('../src/chat/model/transcript')
const { pause, until } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
  everShown.length = 0
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(() => GlobalRegistrator.unregister())

const STALE = 'This transcript belongs to an older runtime generation.'
const WINDOW = 'Transcript needs a fresh runtime event window.'

const conversationOf = (generation: number) => ({
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'active',
  archived: false,
  projection: 'chat',
  generation,
  version: generation,
  activeHarnessRunId: `run-${generation}`,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
})

type Accumulator = ReturnType<typeof createTranscriptAccumulator>

/** A model whose streams the test ends, and whose session the host now holds at `hostGeneration`. */
function modelAt(hostGeneration: () => number) {
  const opened: number[] = []
  const publishers: Array<(next: Accumulator) => void> = []
  const states: Accumulator[] = []
  let generationAsked = 1
  return {
    opened,
    /** The host ends the newest stream: the session moved to another generation. */
    endStale: () => {
      const index = states.length - 1
      states[index] = acceptRuntimeStreamFrame(
        states[index]!,
        { type: 'close', code: 'stale_generation', reason: 'session generation changed' } as never,
        'host'
      )
      publishers[index]!(states[index]!)
    },
    setGeneration: (generation: number) => {
      generationAsked = generation
    },
    model: {
      openTranscript: async () => {
        opened.push(generationAsked)
        const index = states.length
        states.push(
          createTranscriptAccumulator({
            runtimeSessionId: 'session-a',
            generation: generationAsked,
            fromSequence: '0',
          })
        )
        return {
          state: () => states[index]!,
          subscribe: (listener: (next: Accumulator) => void) => {
            publishers[index] = listener
            return () => {}
          },
          close: () => {},
        }
      },
      attach: async () => conversationOf(hostGeneration()),
      send: async () => {},
      cancel: async () => {},
    },
  }
}

test('a woken session’s chat follows its new generation and raises no stale toast', async () => {
  let hostGeneration = 1
  const rig = modelAt(() => hostGeneration)
  const [conversation, setConversation] = createSignal(conversationOf(1))
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation() as never}
        model={rig.model as never}
        onRestarted={(next) => {
          rig.setGeneration(next.generation)
          setConversation(next as never)
        }}
      />
    ),
    host
  )
  await until(() => rig.opened.length === 1, 'the first stream')
  // Wake: the host starts generation 2 and ends the old stream as stale.
  hostGeneration = 2
  rig.endStale()
  await until(() => rig.opened.length === 2, 'the stream reopened on the woken generation')
  expect(rig.opened).toEqual([1, 2])
  expect(conversation().generation).toBe(2)
  await pause(20)
  expect(everShown).not.toContain(STALE)
  expect(everShown).not.toContain(WINDOW)
  dispose()
  host.remove()
})

test('a stream that is truly stale keeps its toast, which goes when the chat does', async () => {
  // The host still holds the same generation: there is nothing newer to follow.
  const rig = modelAt(() => 1)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversationOf(1) as never}
        model={rig.model as never}
        onRestarted={() => {}}
      />
    ),
    host
  )
  await until(() => rig.opened.length === 1, 'the stream')
  rig.endStale()
  await until(() => [...shownToasts.values()].includes(STALE), 'the stale toast')
  // Another session is shown in its place: this chat's toasts leave with it.
  dispose()
  host.remove()
  expect([...shownToasts.values()]).not.toContain(STALE)
  expect([...shownToasts.values()]).not.toContain(WINDOW)
})
