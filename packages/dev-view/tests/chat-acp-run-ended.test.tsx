// Live cert 2026-11-28 (main 90dbfd2f): a Dev session ran OpenCode over ACP and its process was
// killed mid-stream. The turn ended and the transcript stayed, but chat kept reading "Live" over
// "Session ready" and the sidebar kept "Needs you": nothing said the harness had gone, and nothing
// offered to start it again. The host now ends the run `disconnected` (run.disconnected and
// session.disconnected, as an observed PTY exit records); chat follows that end, says the harness
// ended, and offers to start it again, as an ended terminal offers a new one.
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
const { sessionEndedRun, sessionRunRelaunchInput } = await import('../src/chat/model/terminal-run')
const { leafActivity } = await import('../src/resources/leaf-activity')

afterAll(() => GlobalRegistrator.unregister())

const event = (seq: number, kind: string, payload: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 3,
    seq: String(seq),
    occurredAt: '2026-11-28T00:00:00Z',
    receivedAt: '2026-11-28T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: 'run-a',
    payload: { harnessRunId: 'run-a', ...payload },
  }) as unknown as RuntimeEvent

/** What the host records for an ACP run killed mid-stream, in order (from the real host). */
const streamed = [
  event(1, 'run.created', {
    installationId: 'opencode-1',
    agentProfileId: 'profile-1',
    agentProfileVersion: 1,
    accountConnection: 'device_default',
  }),
  event(2, 'run.starting', { executableLabel: 'opencode' }),
  event(3, 'session.starting'),
  event(4, 'turn.user_input', { text: 'Refactor the parser', transport: 'acp' }),
  event(5, 'turn.assistant_delta', { messageId: 'm1', deltaIndex: 0, text: 'Working on it' }),
  event(6, 'run.ready', { from: 'starting', to: 'working', source: 'acp' }),
  event(7, 'session.ready'),
  event(8, 'turn.assistant_message', { messageId: 'm1', text: 'Working on it' }),
  event(9, 'turn.result', { messageId: 'm1', summary: 'the harness process ended', isError: true }),
  event(10, 'run.ready', { from: 'working', to: 'awaiting_input', source: 'acp' }),
]
const ended = [
  ...streamed,
  event(11, 'run.disconnected', {
    transport: 'acp',
    acpConnectionId: 'connection-a',
    exitCode: null,
    detail: 'the harness process ended (signal SIGKILL)',
  }),
  event(12, 'session.disconnected'),
]
const identity = { runtimeSessionId: 'session-a', generation: 3 }

const session = {
  id: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 3,
  version: 3,
  activeHarnessRunId: 'run-a',
}

const conversation = (events: readonly RuntimeEvent[]) => ({
  runtimeSessionId: 'session-a',
  scope: session.scope,
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'Refactor the parser',
  status: deriveConversationStatus(session as never, events),
  archived: false,
  projection: 'structured',
  generation: 3,
  version: 3,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function modelFor(events: readonly RuntimeEvent[], runState: string) {
  const launches: Array<{ runtimeSessionId: string; input: Record<string, unknown> }> = []
  return {
    launches,
    openTranscript: async () => ({
      state: () => transcriptWindow(events, { ...identity, fromSequence: '1', limit: 1_000 }),
      subscribe: () => () => {},
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => false,
      close: () => {},
    }),
    send: async () => {},
    cancel: async () => {
      throw new Error('not used')
    },
    runState: async () => runState,
    launch: async (runtimeSessionId: string, input: Record<string, unknown>) => {
      launches.push({ runtimeSessionId, input })
      return { ...conversation(streamed.slice(0, 3)), generation: 4 }
    },
  }
}

function mount(events: readonly RuntimeEvent[], runState: string, onRestarted?: () => void) {
  const model = modelFor(events, runState)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation(events) as never}
        model={model as never}
        {...(onRestarted ? { onRestarted } : {})}
      />
    ),
    host
  )
  return {
    host,
    model,
    status: () => host.querySelector('[data-chat-status]')?.textContent ?? '',
    restartButton: () =>
      [...host.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim() === 'Start again'
      ),
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('an ended ACP run is read from its end facts, with how to start its harness again', () => {
  expect(sessionEndedRun(streamed, identity)).toBeUndefined()
  expect(sessionEndedRun(ended, identity)).toEqual({
    harnessRunId: 'run-a',
    detail: 'the harness process ended (signal SIGKILL)',
    relaunch: {
      harnessInstallationId: 'opencode-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
    },
  })
  expect(sessionRunRelaunchInput(sessionEndedRun(ended, identity)!)).toEqual({
    harnessInstallationId: 'opencode-1',
    agentProfileId: 'profile-1',
    agentProfileVersion: 1,
    harnessDefaultModel: true,
  })
  // Another generation and a newer live run are not this.
  expect(sessionEndedRun(ended, { ...identity, generation: 2 })).toBeUndefined()
  expect(
    sessionEndedRun([...ended, event(13, 'run.created', { harnessRunId: 'run-b' })], identity)
  ).toBeUndefined()
  // A run that ran in a terminal and ended is one too: chat offers to start the harness again
  // instead of locking on the ended lifecycle.
  expect(
    sessionEndedRun(
      [
        event(1, 'run.created', { terminalId: 'terminal-a', terminalGeneration: 1 }),
        event(2, 'run.starting', { transport: 'pty_process', terminalId: 'terminal-a' }),
        event(3, 'run.disconnected', { terminalId: 'terminal-a', exitCode: null }),
      ],
      identity
    )
  ).toEqual({ harnessRunId: 'run-a', terminal: true })
})

test('chat for an ACP session whose harness ended reads Ended, not Live, and offers to start it again', async () => {
  let restarted = 0
  const view = mount(ended, 'disconnected', () => {
    restarted += 1
  })
  try {
    await flush()
    await flush()
    const text = view.host.textContent ?? ''
    expect(view.status()).toBe('Ended')
    expect(toastText()).toContain("This session's harness has ended.")
    expect(toastText()).toContain('the harness process ended (signal SIGKILL)')
    // The transcript keeps the turn and says the session ended after it was ready.
    expect(text).toContain('Working on it')
    expect(text.lastIndexOf('Session disconnected')).toBeGreaterThan(
      text.lastIndexOf('Session ready')
    )
    expect(view.host.querySelector('button[aria-label="Stop"]')).toBeNull()
    // The composer stays open: a message starts the harness again (see chat-ended-session-restart).
    expect(text).not.toContain('Chat is unavailable while the runtime is disconnected.')

    view.restartButton()!.click()
    await flush()
    await flush()
    expect(view.model.launches).toEqual([
      {
        runtimeSessionId: 'session-a',
        input: {
          harnessInstallationId: 'opencode-1',
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
          harnessDefaultModel: true,
        },
      },
    ])
    expect(restarted).toBe(1)
  } finally {
    view.dispose()
  }
})

test('chat for a live ACP session still reads Live and offers no restart', async () => {
  shownToasts.clear()
  const view = mount(streamed, 'awaiting_input')
  try {
    await flush()
    await flush()
    expect(view.status()).toBe('Live')
    expect(toastText()).not.toContain("This session's harness has ended.")
    expect(view.restartButton()).toBeUndefined()
  } finally {
    view.dispose()
  }
})

test('the sidebar stops showing Needs you once the ACP run is disconnected', () => {
  const sessions = [{ id: 'session-a', state: 'active' }]
  expect(leafActivity([{ runtimeSessionId: 'session-a', state: 'awaiting_input' }], sessions)).toBe(
    'needs_you'
  )
  expect(leafActivity([{ runtimeSessionId: 'session-a', state: 'disconnected' }], sessions)).toBe(
    'idle'
  )
})
