// Continue in CLI: a session whose agent runs in chat (a structured run, live or ended) moves back
// to the harness CLI in a terminal on the same conversation. Chat hands the run to the model's
// `handoffToTerminal`, then the host shows the new terminal in the agent's pane, flipped to CLI.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { PaneLeaf, RuntimeEvent } from '@adea-ai/types/dev-runtime'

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
const { createSignal } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { AgentPaneSurface } = await import('../src/layout/agent-pane-surface')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { agentTerminalPlacement } = await import('../src/terminal/terminal-close')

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

const structuredCreated = event(1, 'run.created', {
  installationId: 'claude-1',
  agentProfileId: 'profile-1',
  agentProfileVersion: 1,
})
/** A structured (chat) run, still going. */
const liveStructured = [structuredCreated, event(2, 'run.starting', { executableLabel: 'claude' })]
/** A structured run whose harness ended. */
const endedStructured = [
  ...liveStructured,
  event(3, 'run.disconnected', { detail: 'the harness process ended' }),
  event(4, 'session.disconnected'),
]
/** A CLI launched into a terminal: already the CLI, so nothing to continue there. */
const terminalLaunch = [
  event(1, 'run.created', {
    installationId: 'claude-1',
    agentProfileId: 'profile-1',
    agentProfileVersion: 1,
    terminalId: 'terminal-a',
    terminalGeneration: 1,
  }),
  event(2, 'run.starting', { transport: 'pty_process', terminalId: 'terminal-a' }),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }

const conversation = (generation = 2, activeHarnessRunId: string | undefined = 'run-a') => ({
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'active',
  archived: false,
  projection: 'structured',
  generation,
  version: generation,
  ...(activeHarnessRunId ? { activeHarnessRunId } : {}),
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
})

const flush = async () => {
  for (let index = 0; index < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const fullModel = (events: readonly RuntimeEvent[], model: Record<string, unknown>) => ({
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
})

function mount(
  events: readonly RuntimeEvent[],
  model: Record<string, unknown>,
  options: {
    onContinuedInTerminal?: (handoff: unknown) => void
    onRestarted?: (conversation: unknown) => void
    activeHarnessRunId?: string
  } = {}
) {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation(2, options.activeHarnessRunId ?? 'run-a') as never}
        model={fullModel(events, model) as never}
        {...(options.onContinuedInTerminal
          ? { onContinuedInTerminal: options.onContinuedInTerminal }
          : {})}
        {...(options.onRestarted ? { onRestarted: options.onRestarted } : {})}
      />
    ),
    host
  )
  return {
    host,
    button: (label: string) =>
      [...host.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim() === label
      ) as HTMLButtonElement | undefined,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const handoff = {
  conversation: conversation(3, 'run-cli'),
  harnessRunId: 'run-cli',
  terminalId: 'term-9',
}

test('a live chat run offers Continue in CLI, which hands the run to the model', async () => {
  const calls: Array<[string, string | undefined]> = []
  const continued: unknown[] = []
  const restarted: unknown[] = []
  let finish: (() => void) | undefined
  const view = mount(
    liveStructured,
    {
      runState: async () => 'working' as const,
      handoffToTerminal: (runtimeSessionId: string, harnessRunId?: string) => {
        calls.push([runtimeSessionId, harnessRunId])
        return new Promise((resolve) => {
          finish = () => resolve(handoff)
        })
      },
    },
    {
      onContinuedInTerminal: (next) => continued.push(next),
      onRestarted: (next) => restarted.push(next),
    }
  )
  try {
    await flush()
    const button = view.button('Continue in CLI')
    expect(button).toBeDefined()
    button!.click()
    await flush()
    expect(calls).toEqual([['session-a', 'run-a']])
    // One handoff at a time.
    expect(view.button('Continue in CLI')?.disabled).toBe(true)
    view.button('Continue in CLI')?.click()
    expect(calls).toHaveLength(1)
    finish?.()
    await flush()
    expect(restarted).toEqual([handoff.conversation])
    expect(continued).toEqual([handoff])
  } finally {
    view.dispose()
  }
})

test('an ended chat run continues in the CLI from that run', async () => {
  const calls: Array<[string, string | undefined]> = []
  const view = mount(
    endedStructured,
    {
      runState: async () => 'disconnected' as const,
      handoffToTerminal: async (runtimeSessionId: string, harnessRunId?: string) => {
        calls.push([runtimeSessionId, harnessRunId])
        return handoff
      },
    },
    { onContinuedInTerminal: () => {}, activeHarnessRunId: 'run-other' }
  )
  try {
    await flush()
    view.button('Continue in CLI')!.click()
    await flush()
    expect(calls).toEqual([['session-a', 'run-a']])
  } finally {
    view.dispose()
  }
})

test('a handoff that fails says why, and nothing moves', async () => {
  const continued: unknown[] = []
  const view = mount(
    liveStructured,
    {
      runState: async () => 'working' as const,
      handoffToTerminal: async () => {
        throw new Error(
          'The chat run is still going, so the conversation stayed here. Stop it and try again.'
        )
      },
    },
    { onContinuedInTerminal: (next) => continued.push(next) }
  )
  try {
    await flush()
    view.button('Continue in CLI')!.click()
    await flush()
    expect(toastText()).toContain('The conversation stayed in chat.')
    expect(toastText()).toContain('The chat run is still going')
    expect(continued).toEqual([])
  } finally {
    view.dispose()
  }
})

test('no Continue in CLI for a terminal run, or when the host cannot show the terminal', async () => {
  const model = { runState: async () => 'working' as const, handoffToTerminal: async () => handoff }
  const inTerminal = mount(terminalLaunch, model, { onContinuedInTerminal: () => {} })
  const noHost = mount(liveStructured, model)
  try {
    await flush()
    expect(inTerminal.button('Continue in CLI')).toBeUndefined()
    expect(noHost.button('Continue in CLI')).toBeUndefined()
  } finally {
    inTerminal.dispose()
    noHost.dispose()
  }
})

test('the agent pane flips from chat to the CLI once the handoff lands', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  // The host's side of the contract (`DevSessionChatTarget.showAgentTerminal`): bind the terminal
  // to the agent's pane and flip the pane to the CLI.
  const [surface, setSurface] = createSignal<'chat' | 'terminal'>('chat')
  const [bound, setBound] = createSignal<string | undefined>()
  const target = {
    runtimeSessionId: 'session-a',
    showAgentTerminal: (terminalId?: string) => {
      setBound(terminalId)
      setSurface('terminal')
    },
  }
  const model = fullModel(liveStructured, {
    runState: async () => 'working' as const,
    handoffToTerminal: async () => handoff,
  })
  const dispose = render(
    () => (
      <AgentPaneSurface
        chat={surface() === 'chat' ? target : undefined}
        renderChat={(current) => (
          <ChatView
            conversation={conversation() as never}
            model={model as never}
            onContinuedInTerminal={(next) => current.showAgentTerminal(next.terminalId)}
          />
        )}
      >
        <div data-terminal={bound() ?? ''}>terminal</div>
      </AgentPaneSurface>
    ),
    host
  )
  try {
    await flush()
    expect(host.querySelector('[data-agent-surface]')?.getAttribute('data-agent-surface')).toBe(
      'chat'
    )
    ;(
      [...host.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim() === 'Continue in CLI'
      ) as HTMLButtonElement
    ).click()
    await flush()
    expect(host.querySelector('[data-agent-surface]')?.getAttribute('data-agent-surface')).toBe(
      'terminal'
    )
    expect(host.querySelector('[data-dev-center-chat]')).toBeNull()
    expect(host.querySelector('[data-terminal]')?.getAttribute('data-terminal')).toBe('term-9')
  } finally {
    dispose()
    host.remove()
  }
})

const leaf = (id: string, resourceId?: string): PaneLeaf => ({
  kind: 'leaf',
  id,
  pane: 'terminal',
  ...(resourceId ? { resourceId } : {}),
})

test('the new terminal fills the agent pane only when nothing runs there', () => {
  const base = {
    terminalId: 'term-9',
    primaryTerminalId: undefined,
    firstUnboundLeafId: undefined,
    ended: new Set<string>(),
  }
  // Already shown: that pane.
  expect(
    agentTerminalPlacement({
      ...base,
      leaves: [leaf('a'), leaf('b', 'term-9')],
      agentLeafId: 'a',
    })
  ).toEqual({ kind: 'shown', leafId: 'b' })
  // The placeholder, or an unbound pane with no primary terminal: replaced.
  expect(
    agentTerminalPlacement({
      ...base,
      leaves: [leaf('dev-placeholder-1')],
      agentLeafId: 'dev-placeholder-1',
    })
  ).toEqual({ kind: 'replace', leafId: 'dev-placeholder-1' })
  expect(
    agentTerminalPlacement({
      ...base,
      leaves: [leaf('a')],
      agentLeafId: 'a',
      firstUnboundLeafId: 'a',
    })
  ).toEqual({ kind: 'replace', leafId: 'a' })
  // An ended terminal: replaced.
  expect(
    agentTerminalPlacement({
      ...base,
      leaves: [leaf('a', 'term-1')],
      agentLeafId: 'a',
      ended: new Set(['term-1']),
    })
  ).toEqual({ kind: 'replace', leafId: 'a' })
  // A live terminal (the primary shell here): never replaced, the CLI opens beside it.
  expect(
    agentTerminalPlacement({
      ...base,
      leaves: [leaf('a')],
      agentLeafId: 'a',
      primaryTerminalId: 'term-shell',
      firstUnboundLeafId: 'a',
    })
  ).toEqual({ kind: 'split', besideLeafId: 'a' })
})
