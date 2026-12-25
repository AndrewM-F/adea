// A send can outlive the composer it began in: the person opens another session while it is on its
// way, or the message itself starts an ended harness again, which gives the session a new
// generation and a new composer. The message and its files stay with the session they were written
// for, and the sent text does not come back to be sent a second time.
// The DOM is registered before the components load.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

const settle = async () => {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
  }
}

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
const FILE_ID = '00000000-0000-4000-8000-0000000000aa'

const event = (
  id: string,
  seq: number,
  kind: string,
  payload: Record<string, unknown> = {}
): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: id,
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-12-04T00:00:00Z',
    receivedAt: '2026-12-04T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: `run-${id}`,
    payload: { harnessRunId: `run-${id}`, ...payload },
  }) as unknown as RuntimeEvent

const eventsOf = (id: string, ended: boolean) =>
  ended
    ? [
        event(id, 1, 'run.created', {
          installationId: 'claude-1',
          agentProfileId: 'profile-1',
          agentProfileVersion: 2,
          modelId: 'model-a',
        }),
        event(id, 2, 'session.starting'),
        event(id, 3, 'run.completed', { exitCode: 0 }),
        event(id, 4, 'session.completed'),
      ]
    : []

type Session = { id: string; generation: number; ended: boolean }

/** ChatView over a host that keeps each session's draft, its revision and its generation. */
function mount(first: Session, other?: Session, uploadAnswer?: Promise<void>) {
  const sessions = new Map([first, ...(other ? [other] : [])].map((entry) => [entry.id, entry]))
  const drafts = new Map<string, string>()
  const revisions = new Map<string, number>()
  const sends: Array<{ id: string; text: string; files: readonly string[] }> = []
  let answerSend = Promise.withResolvers<void>()
  const launched = Promise.withResolvers<void>()
  const conversationOf = (id: string) => {
    const session = sessions.get(id)!
    return {
      runtimeSessionId: id,
      scope,
      projectId: 'project-a',
      repoId: 'repo-a',
      worktreeId: 'worktree-a',
      title: id,
      status: session.ended ? 'completed' : 'active',
      archived: false,
      projection: 'structured',
      generation: session.generation,
      version: 1,
      activeHarnessRunId: `run-${id}`,
      draft: drafts.get(id) ?? '',
      draftBlocks: [],
      events: eventsOf(id, session.ended),
      retention: { maxEvents: 1_000, complete: true },
    }
  }
  const [shown, setShown] = createSignal(conversationOf(first.id))
  const model = {
    openTranscript: async (id: string) => ({
      state: () =>
        transcriptWindow(eventsOf(id, sessions.get(id)!.ended), {
          runtimeSessionId: id,
          generation: sessions.get(id)!.generation,
          fromSequence: '1',
          limit: 1_000,
        }),
      subscribe: () => () => {},
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => false,
      close: () => {},
    }),
    send: (id: string, text: string, options?: { attachmentIds?: readonly string[] }) => {
      sends.push({ id, text, files: options?.attachmentIds ?? [] })
      return answerSend.promise
    },
    cancel: async () => {},
    runState: async () => undefined,
    launch: async (id: string) => {
      await launched.promise
      sessions.set(id, { id, generation: sessions.get(id)!.generation + 1, ended: false })
      return conversationOf(id)
    },
    attachments: {
      upload: async (
        identity: { runtimeSessionId: string; generation: number },
        input: { upload: { name: string; mediaType: string } }
      ) => {
        await uploadAnswer
        return {
          ...identity,
          attachmentId: FILE_ID,
          name: input.upload.name,
          mediaType: input.upload.mediaType,
          byteLength: 5,
          state: 'available',
          digestSha256: 'a'.repeat(64),
          createdAt: '2026-12-04T00:00:00.000Z',
        }
      },
      remove: async () => {},
    },
    draftRevision: (id: string) => revisions.get(id) ?? 0,
    setDraftIfCurrent: (
      id: string,
      generation: number,
      draft: { text: string },
      expected?: number
    ) => {
      if (sessions.get(id)?.generation !== generation) return undefined
      if (expected !== undefined && expected !== (revisions.get(id) ?? 0)) return undefined
      drafts.set(id, draft.text)
      revisions.set(id, (revisions.get(id) ?? 0) + 1)
      if (shown().runtimeSessionId === id) setShown(conversationOf(id))
      return conversationOf(id)
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ChatView
          conversation={shown() as never}
          model={model as never}
          onRestarted={(next) => {
            if (shown().runtimeSessionId === next.runtimeSessionId) setShown(next as never)
          }}
        />
      ),
      host
    )
  )
  const field = () => host.querySelector('textarea')!
  return {
    host,
    sends,
    field,
    draft: (id: string) => drafts.get(id) ?? '',
    show: (id: string) => setShown(conversationOf(id)),
    launch: () => launched.resolve(),
    answer: () => {
      answerSend.resolve()
      answerSend = Promise.withResolvers<void>()
    },
    refuse: () => {
      answerSend.reject(new Error('The connection dropped.'))
      answerSend = Promise.withResolvers<void>()
    },
    type: (text: string) => {
      field().value = text
      field().dispatchEvent(new InputEvent('input', { bubbles: true }))
      flush()
    },
    enter: () => {
      field().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    },
  }
}

const live = (id: string): Session => ({ id, generation: 1, ended: false })
const ended = (id: string): Session => ({ id, generation: 1, ended: true })

test('a message that starts the harness again does not stay in the composer', async () => {
  const view = mount(ended('session-a'))
  await settle()
  view.type('keep going')
  view.enter()
  await settle()
  view.launch()
  await settle()
  expect(view.draft('session-a')).toBe('')
  expect(view.field().value).toBe('')
})

test('a message that arrives after its session was left is gone when the person comes back', async () => {
  const view = mount(live('session-a'), live('session-b'))
  await settle()
  view.type('run the tests')
  view.enter()
  await settle()
  view.show('session-b')
  await settle()
  view.type('for b')
  view.answer()
  await settle()
  expect(view.sends.map((send) => send.id)).toEqual(['session-a'])
  expect(view.field().value).toBe('for b')
  view.show('session-a')
  await settle()
  expect(view.field().value).toBe('')
})

test('a message that fails after its session was left is still there to send again', async () => {
  const view = mount(live('session-a'), live('session-b'))
  await settle()
  view.type('run the tests')
  view.enter()
  await settle()
  view.show('session-b')
  await settle()
  view.refuse()
  await settle()
  view.show('session-a')
  await settle()
  expect(view.field().value).toBe('run the tests')
})

test('text written over a sent message in another visit is kept', async () => {
  const view = mount(live('session-a'), live('session-b'))
  await settle()
  view.type('run the tests')
  view.enter()
  await settle()
  view.show('session-b')
  await settle()
  view.show('session-a')
  await settle()
  view.type('run the tests, then lint')
  view.answer()
  await settle()
  expect(view.field().value).toBe('run the tests, then lint')
})

const chooseFile = (host: HTMLElement) => {
  const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(picker, 'files', {
    configurable: true,
    value: [new File(['notes'], 'notes.txt', { type: 'text/plain' })],
  })
  picker.dispatchEvent(new Event('change', { bubbles: true }))
}

test('a message sent right after choosing its file waits for the file', async () => {
  const upload = Promise.withResolvers<void>()
  const view = mount(live('session-a'), live('session-b'), upload.promise)
  await settle()
  view.type('read this')
  // In the same moment, before the file was even read.
  chooseFile(view.host)
  view.enter()
  await settle()
  expect(view.sends).toEqual([])
  view.show('session-b')
  await settle()
  upload.resolve()
  await settle()
  expect(view.sends).toEqual([{ id: 'session-a', text: 'read this', files: [FILE_ID] }])
})

test('a message whose file could not be stored is not sent without it', async () => {
  const upload = Promise.withResolvers<void>()
  const view = mount(live('session-a'), undefined, upload.promise)
  await settle()
  chooseFile(view.host)
  await settle()
  view.type('read this')
  view.enter()
  await settle()
  upload.reject(new Error('The connection dropped.'))
  await settle()
  expect(view.sends).toEqual([])
  expect(view.field().value).toBe('read this')
  expect(view.field().readOnly).toBe(false)
})

test('a message with a file goes to the session it was written in, though its restart took a while', async () => {
  const view = mount(ended('session-a'), live('session-b'))
  await settle()
  chooseFile(view.host)
  await settle()
  view.type('read this')
  view.enter()
  await settle()
  view.show('session-b')
  await settle()
  view.launch()
  await settle()
  expect(view.sends).toEqual([{ id: 'session-a', text: 'read this', files: [FILE_ID] }])
})
