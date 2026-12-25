// Dec 4 2026: a Dev session started in a terminal (New session runs the CLI as the program of a
// PTY) whose CLI exited cleanly left the session `completed`, and its chat read only "Chat is
// unavailable while the runtime is completed." with nothing to do. A terminal run's end was the
// terminal's to show, so chat offered no Start again either. Chat is a view of the session, not of
// one run: it now says the harness ended, offers Start again and Show terminal, and keeps the
// composer open; a message starts the same harness again in the session with that message.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// The chat's standing conditions are toasts; record the ones on screen instead of mounting a
// toaster. Bun's module mocks last for the whole process, so the mock keeps every real export and
// the real module goes back once this file is done. The exports are copied before the mock goes
// in, because mocking patches the live module namespace in place.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const shownToasts = new Map<number, string>()
let toastId = 0
const shown = (title: string, options?: { description?: string }) => {
  shownToasts.set(++toastId, [title, options?.description].filter(Boolean).join(' '))
  return toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string; description?: string }) => shown(options.title, options),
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
/** The words of the toasts on screen now. */
const toastText = () => [...shownToasts.values()].join('\n')

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { deriveConversationStatus } = await import('../src/chat/model')
const { chatComposerDisabledReason } = await import('../src/chat/composer-availability')

afterAll(() => GlobalRegistrator.unregister())

const identity = { runtimeSessionId: 'session-a', generation: 1 }
const event = (seq: number, kind: string, payload: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-12-04T00:00:00Z',
    receivedAt: '2026-12-04T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: 'run-a',
    payload: { harnessRunId: 'run-a', ...payload },
  }) as unknown as RuntimeEvent

/** What the host records for a terminal-launched CLI that exited with status 0. */
const completed = [
  event(1, 'run.created', {
    installationId: 'claude-1',
    agentProfileId: 'profile-1',
    agentProfileVersion: 2,
    modelId: 'model-a',
    terminalId: 'terminal-a',
    terminalGeneration: 1,
  }),
  event(2, 'run.starting', { transport: 'pty_process', terminalId: 'terminal-a' }),
  event(3, 'session.starting'),
  event(4, 'run.completed', { terminalId: 'terminal-a', exitCode: 0, detail: 'terminal exit 0' }),
  event(5, 'session.completed'),
]

const session = {
  id: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  lifecycle: 'completed',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 4,
  activeHarnessRunId: 'run-a',
}

const conversation = (events: readonly RuntimeEvent[]) => ({
  runtimeSessionId: 'session-a',
  scope: session.scope,
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'Fix the parser',
  status: deriveConversationStatus(session as never, events),
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 4,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function mount(events: readonly RuntimeEvent[]) {
  const launches: Array<{ runtimeSessionId: string; input: Record<string, unknown> }> = []
  const sends: string[] = []
  let jumped = 0
  const model = {
    openTranscript: async () => ({
      state: () => transcriptWindow(events, { ...identity, fromSequence: '1', limit: 1_000 }),
      subscribe: () => () => {},
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => false,
      close: () => {},
    }),
    send: async (_id: string, text: string) => {
      sends.push(text)
    },
    cancel: async () => {},
    runState: async () => 'completed',
    launch: async (runtimeSessionId: string, input: Record<string, unknown>) => {
      launches.push({ runtimeSessionId, input })
      return conversation(events)
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation(events) as never}
        model={model as never}
        onJumpToTerminal={() => {
          jumped += 1
        }}
      />
    ),
    host
  )
  return {
    host,
    launches,
    sends,
    jumped: () => jumped,
    button: (label: string) =>
      [...host.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim() === label
      ),
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('the composer is not locked by an ended lifecycle when sending starts the harness again', () => {
  const base = {
    conversation: { archived: false, status: 'completed' } as never,
    authority: 'chat' as const,
    connected: true,
    awaitingApproval: false,
  }
  expect(chatComposerDisabledReason(base)).toBe(
    'Chat is unavailable while the runtime is completed.'
  )
  expect(chatComposerDisabledReason({ ...base, restartsOnSend: true })).toBeUndefined()
  expect(
    chatComposerDisabledReason({
      ...base,
      conversation: { archived: true, status: 'completed' } as never,
      restartsOnSend: true,
    })
  ).toBe('This conversation is archived.')
})

test('chat for a terminal session whose CLI exited offers Start again and keeps the composer open', async () => {
  const view = mount(completed)
  try {
    await flush()
    await flush()
    const text = view.host.textContent ?? ''
    expect(toastText()).toContain("This session's harness has ended.")
    expect(text).not.toContain('Chat is unavailable while the runtime is completed.')
    expect(view.host.querySelector('textarea')?.disabled).toBe(false)

    view.button('Show Agent TUI')!.click()
    expect(view.jumped()).toBe(1)

    view.button('Start again')!.focus()
    view.button('Start again')!.click()
    await Promise.resolve()
    // A disabled button would drop the focus it holds while the harness starts.
    expect(view.button('Start again')?.disabled).not.toBe(true)
    await flush()
    await flush()
    expect(document.activeElement).not.toBe(document.body)
    // Chat starts the harness as a structured run in the same session, with the same profile.
    expect(view.launches).toEqual([
      {
        runtimeSessionId: 'session-a',
        input: {
          harnessInstallationId: 'claude-1',
          agentProfileId: 'profile-1',
          agentProfileVersion: 2,
          modelId: 'model-a',
        },
      },
    ])
  } finally {
    view.dispose()
  }
})

test('a message sent after the harness ended starts it again with that message', async () => {
  const view = mount(completed)
  try {
    await flush()
    await flush()
    const textarea = view.host.querySelector('textarea')!
    textarea.value = 'keep going'
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    await flush()
    await flush()
    expect(view.launches).toEqual([
      {
        runtimeSessionId: 'session-a',
        input: {
          harnessInstallationId: 'claude-1',
          agentProfileId: 'profile-1',
          agentProfileVersion: 2,
          modelId: 'model-a',
          initialPrompt: 'keep going',
        },
      },
    ])
    expect(view.sends).toEqual([])
  } finally {
    view.dispose()
  }
})
