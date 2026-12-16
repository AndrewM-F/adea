// A session's agent moves between its CLI and chat without losing the conversation: a live terminal
// run offers Continue in chat (the model stops it and reopens its conversation here), and Start
// again on an ended run reopens that run's conversation through the model's `relaunch`.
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

afterAll(() => GlobalRegistrator.unregister())

const event = (seq: number, kind: string, payload: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 2,
    seq: String(seq),
    occurredAt: '2026-12-01T00:00:00Z',
    receivedAt: '2026-12-01T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: 'run-a',
    payload: { harnessRunId: 'run-a', ...payload },
  }) as unknown as RuntimeEvent

const created = event(1, 'run.created', {
  installationId: 'claude-1',
  agentProfileId: 'profile-1',
  agentProfileVersion: 1,
  terminalId: 'terminal-a',
  terminalGeneration: 1,
})
/** A Claude Code CLI launched into a terminal (`attachTerminal`), still running. */
const terminalLaunch = [
  created,
  event(2, 'run.starting', {
    executableLabel: 'claude',
    transport: 'pty_process',
    terminalId: 'terminal-a',
    terminalGeneration: 1,
  }),
  event(3, 'session.starting'),
]
/** A structured run whose harness ended. */
const endedStructured = [
  event(1, 'run.created', {
    installationId: 'claude-1',
    agentProfileId: 'profile-1',
    agentProfileVersion: 1,
  }),
  event(2, 'run.starting', { executableLabel: 'claude' }),
  event(3, 'run.disconnected', { detail: 'the harness process ended' }),
  event(4, 'session.disconnected'),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }

const conversation = (events: readonly RuntimeEvent[], generation = 2) => ({
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'preparing',
  archived: false,
  projection: 'structured',
  generation,
  version: generation,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function mount(
  events: readonly RuntimeEvent[],
  model: Record<string, unknown>,
  onRestarted?: (conversation: unknown) => void
) {
  const host = document.createElement('div')
  document.body.append(host)
  const full = {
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
    ...model,
  }
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation(events) as never}
        model={full as never}
        onJumpToTerminal={() => {}}
        {...(onRestarted ? { onRestarted } : {})}
      />
    ),
    host
  )
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === label
    ) as HTMLButtonElement | undefined
  return {
    host,
    button,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('a live terminal run offers Continue in chat, which hands the run to the model', async () => {
  const handoffs: Array<[string, string | undefined]> = []
  let finish: (() => void) | undefined
  const moved = conversation([], 3)
  const restarted: unknown[] = []
  const view = mount(
    terminalLaunch,
    {
      runState: async () => 'working' as const,
      handoffToChat: (runtimeSessionId: string, harnessRunId?: string) => {
        handoffs.push([runtimeSessionId, harnessRunId])
        return new Promise((resolve) => {
          finish = () => resolve(moved)
        })
      },
    },
    (next) => restarted.push(next)
  )
  try {
    await flush()
    await flush()
    expect(view.host.textContent).toContain('This session runs in the terminal.')
    expect(view.button('Show Agent TUI')).toBeDefined()
    const continueButton = view.button('Continue in chat')
    expect(continueButton).toBeDefined()
    continueButton!.click()
    await flush()
    expect(handoffs).toEqual([['session-a', 'run-a']])
    // One handoff at a time.
    expect(view.button('Continue in chat')?.disabled).toBe(true)
    view.button('Continue in chat')?.click()
    expect(handoffs).toHaveLength(1)
    finish?.()
    await flush()
    await flush()
    expect(restarted).toEqual([moved])
    expect(view.button('Continue in chat')?.disabled).toBe(false)
  } finally {
    view.dispose()
  }
})

test('a handoff that fails says why in a toast', async () => {
  const view = mount(terminalLaunch, {
    runState: async () => 'working' as const,
    handoffToChat: async () => {
      throw new Error(
        'The terminal is still running, so the conversation stayed there. Close it and try again.'
      )
    },
  })
  try {
    await flush()
    await flush()
    view.button('Continue in chat')!.click()
    await flush()
    await flush()
    expect(toastText()).toContain('This session runs in the terminal.')
    expect(toastText()).toContain(
      'The terminal is still running, so the conversation stayed there.'
    )
  } finally {
    view.dispose()
  }
})

test('without a model that hands off, the notice offers only Show terminal', async () => {
  const view = mount(terminalLaunch, { runState: async () => 'working' as const })
  try {
    await flush()
    await flush()
    expect(view.button('Show Agent TUI')).toBeDefined()
    expect(view.button('Continue in chat')).toBeUndefined()
  } finally {
    view.dispose()
  }
})

test('Start again reopens the ended run’s conversation through relaunch', async () => {
  const relaunches: Array<[string, Record<string, unknown>, string]> = []
  const launches: unknown[] = []
  const view = mount(endedStructured, {
    runState: async () => 'disconnected' as const,
    launch: async (...args: unknown[]) => {
      launches.push(args)
      return conversation([], 3)
    },
    relaunch: async (runtimeSessionId: string, input: Record<string, unknown>, from: string) => {
      relaunches.push([runtimeSessionId, input, from])
      return conversation([], 3)
    },
  })
  try {
    await flush()
    await flush()
    view.button('Start again')!.click()
    await flush()
    await flush()
    expect(relaunches).toEqual([
      [
        'session-a',
        {
          harnessInstallationId: 'claude-1',
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
          harnessDefaultModel: true,
        },
        'run-a',
      ],
    ])
    expect(launches).toEqual([])
  } finally {
    view.dispose()
  }
})
