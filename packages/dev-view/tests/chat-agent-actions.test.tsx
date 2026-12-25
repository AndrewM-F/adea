// Chat offers Switch agent, Compare and Fork from here (adea#399, adea#402) only when the host
// supplies this machine's agents and a runtime; the switch dialog previews the exact handoff before
// anything runs; and a conversation a handoff made says where it came from.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { until } = await import('./until')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { sessionLineageStore } = await import('../src/chat/model/session-lineage')
const { registerTuiBridge } = await import('../src/terminal/tui-bridge')

afterAll(() => GlobalRegistrator.unregister())

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
let seq = 0
const event = (kind: string, payload: Record<string, unknown>, id: string): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: id,
    runtimeSessionId: 'session-a',
    harnessRunId: 'run-a',
    generation: 2,
    seq: String(++seq),
    occurredAt: '2026-12-15T10:00:00Z',
    receivedAt: '2026-12-15T10:00:00Z',
    source: 'native',
    sourceEventId: `s${seq}`,
    confidence: 'authoritative',
    classification: 'restricted_local',
    kind,
    payload,
  }) as unknown as RuntimeEvent

const events = [
  event('turn.user_input', { text: 'Keep the API frozen (ZEBRA-42).' }, 'prompt-1'),
  event('turn.assistant_message', { text: 'Understood.' }, 'answer-1'),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }

const conversation = (id = 'session-a') => ({
  runtimeSessionId: id,
  scope,
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'Cache work',
  status: 'ready',
  archived: false,
  projection: 'structured',
  generation: 2,
  version: 2,
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = async (times = 4) => {
  for (let index = 0; index < times; index += 1)
    await new Promise((resolve) => setTimeout(resolve, 0))
}

const choices = async () => ({
  agentProfile: { id: 'profile-1', version: 1 },
  harnesses: [
    { installationId: 'claude-1', family: 'claude', name: 'Claude Code', acp: false, models: [] },
    { installationId: 'codex-1', family: 'codex', name: 'Codex', acp: true, models: [] },
  ],
})

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === label
  ) as HTMLButtonElement | undefined

function mount(options: {
  withAgents: boolean
  id?: string
  /** The session's run is working; stopping it moves the session to generation 3. */
  working?: boolean
  /** The session's run finished its turn and waits at its prompt. */
  idle?: boolean
  onRestarted?: (conversation: { runtimeSessionId: string; generation: number }) => void
  onOpenConversation?: (conversation: { runtimeSessionId: string }) => void
  /** The agent runs in this terminal, and chat drives it by its screen (no turns logged yet). */
  terminalId?: string
}) {
  const host = document.createElement('div')
  document.body.append(host)
  let runState = options.working ? 'working' : options.idle ? 'awaiting_input' : 'completed'
  // A session whose agent runs in a terminal and has logged no turn yet: only its run's start.
  const shown = options.terminalId
    ? [
        event(
          'run.created',
          { harnessRunId: 'run-a', terminalId: options.terminalId, transport: 'pty_process' },
          'created-1'
        ),
      ]
    : events
  const model = {
    openTranscript: async () => ({
      state: () => transcriptWindow(shown, { ...identity, fromSequence: '1', limit: 1_000 }),
      subscribe: () => () => {},
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => false,
      close: () => {},
    }),
    send: async () => {},
    cancel: async () => {
      runState = 'cancelled'
      return conversation()
    },
    runState: async () => runState as never,
    runs: async () => [
      {
        id: 'run-a',
        scope,
        runtimeSessionId: 'session-a',
        installationId: 'claude-1',
        agentProfile: { id: 'profile-1', version: 1 },
        state: runState,
        startedAt: '2026-12-15T10:00:00Z',
        generation: 2,
        version: 1,
        ...(options.terminalId ? { terminalId: options.terminalId, terminalGeneration: 1 } : {}),
      },
    ],
    create: async () => conversation('session-new'),
    relaunch: async () => conversation(),
    attach: async (id: string) =>
      id === 'session-a' && runState === 'cancelled'
        ? { ...conversation(id), generation: 3 }
        : conversation(id),
    archive: async () => conversation(),
  }
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation(options.id) as never}
        model={model as never}
        {...(options.withAgents
          ? {
              agentChoices: choices as never,
              runtime: { execute: async () => ({ ok: false }) } as never,
            }
          : {})}
        {...(options.onRestarted ? { onRestarted: options.onRestarted as never } : {})}
        {...(options.onOpenConversation
          ? { onOpenConversation: options.onOpenConversation as never }
          : {})}
      />
    ),
    host
  )
  return {
    host,
    button,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('without the host’s agents, chat offers no switch, compare or fork', async () => {
  const view = mount({ withAgents: false })
  try {
    await flush()
    expect(view.host.querySelector('[data-chat-switch-agent]')).toBeNull()
    expect(view.host.querySelector('[data-chat-compare]')).toBeNull()
    expect(view.host.querySelector('[data-chat-fork-turn]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test('with them, a finished turn offers Fork from here and the switch dialog previews the handoff', async () => {
  const view = mount({ withAgents: true })
  try {
    await flush()
    expect(view.host.querySelector('[data-chat-compare]')).not.toBeNull()
    expect(view.host.querySelector('[data-chat-fork-turn="prompt-1"]')).not.toBeNull()
    view.button('Switch agent')!.click()
    // The dialog's code loads on demand.
    await until(
      () => document.querySelector('[data-agent-switch-dialog="switch"]') !== null,
      'the switch dialog'
    )
    await flush(12)
    expect(
      document.querySelector('[data-agent-switch-continuity="portable_handoff"]')?.textContent
    ).toContain('Context handoff')
    expect(document.body.textContent).toContain('1 of 1 turns')
  } finally {
    view.dispose()
  }
})

test('a conversation a handoff made says where it came from', async () => {
  sessionLineageStore().putTransition({
    key: 'k-marker',
    scope,
    mode: 'fork',
    continuity: 'portable_handoff',
    state: 'completed',
    sourceSessionId: 'session-a',
    sourceGeneration: 2,
    sourceTitle: 'Cache work',
    sourceAgent: {
      installationId: 'claude-1',
      harness: 'Claude Code',
      modelId: 'claude-opus-5-5',
    },
    targetAgent: { installationId: 'codex-1', harness: 'Codex' },
    forkTurnNumber: 1,
    targetSessionId: 'session-forked',
    includedTurns: 1,
    consideredTurns: 1,
    omitted: [{ kind: 'reasoning', count: 1, label: '1 reasoning summary (never handed off)' }],
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:00Z',
  })
  const view = mount({ withAgents: true, id: 'session-forked' })
  try {
    await flush()
    const marker = view.host.querySelector('[data-chat-continuity="portable_handoff"]')
    expect(marker?.textContent).toContain('Forked from “Cache work” at turn 1')
    expect(marker?.textContent).toContain(
      'Context handoff from Claude Code · Claude Opus 5.5 to Codex'
    )
    expect(marker?.textContent).toContain('1 reasoning summary (never handed off)')
  } finally {
    view.dispose()
  }
})

test('a switch that stops the working agent hands the chat its new generation and opens the new session', async () => {
  // adea#399 device run: the source chat stayed on screen, "Disconnected", under a persistent
  // "This transcript belongs to an older runtime generation." toast, and the new session never
  // opened.
  const restarted: Array<{ runtimeSessionId: string; generation: number }> = []
  const opened: string[] = []
  const view = mount({
    withAgents: true,
    working: true,
    onRestarted: (next) => restarted.push(next),
    onOpenConversation: (next) => opened.push(next.runtimeSessionId),
  })
  try {
    await flush()
    view.button('Switch agent')!.click()
    await flush(12)
    const stop = document.querySelector('[data-agent-switch-stop]')
    expect(stop).not.toBeNull()
    ;(stop!.querySelector('input[type=checkbox]') as HTMLInputElement).click()
    await flush()
    document.querySelector<HTMLButtonElement>('[data-agent-switch-confirm]')!.click()
    await flush(20)
    expect(restarted.map((next) => [next.runtimeSessionId, next.generation])).toEqual([
      ['session-a', 3],
    ])
    expect(opened).toEqual(['session-new'])
  } finally {
    view.dispose()
  }
})

test('switching from an idle agent asks for no stop confirmation and still stops it', async () => {
  // adea#399 device run: the dialog required "Stop the agent that is working in this session
  // first" for a Pi waiting at its prompt.
  const opened: string[] = []
  const view = mount({
    withAgents: true,
    idle: true,
    onOpenConversation: (next) => opened.push(next.runtimeSessionId),
  })
  try {
    await flush()
    view.button('Switch agent')!.click()
    await flush(12)
    expect(document.querySelector('[data-agent-switch-stop]')).toBeNull()
    expect(document.querySelector('[data-agent-switch-idle-stop]')).not.toBeNull()
    const confirm = document.querySelector<HTMLButtonElement>('[data-agent-switch-confirm]')!
    expect(confirm.disabled).toBe(false)
    confirm.click()
    await flush(20)
    expect(opened).toEqual(['session-new'])
  } finally {
    view.dispose()
  }
})

// Omarchy device re-run (Dec 18): Compare did nothing in a session with no turns yet. Its chat read
// the agent's terminal screen (no agent log to follow yet), and the dialogs were mounted only beside
// the structured transcript, so the click opened nothing. The brief is typed in the dialog, so a
// comparison needs no turn of the session's own.
test('Compare opens in a chat that drives its agent in a terminal with no turns yet', async () => {
  const unregister = registerTuiBridge('term-1', {
    write: () => true,
    bracketedPaste: () => false,
    screen: () => ({ lines: [], cursor: { row: 0, col: 0 } }) as never,
    onChange: () => () => {},
  })
  const view = mount({ withAgents: true, idle: true, terminalId: 'term-1' })
  try {
    for (let tick = 0; tick < 40 && !view.host.querySelector('[data-chat-compare]'); tick += 1)
      await flush()
    const compare = view.host.querySelector<HTMLButtonElement>('[data-chat-compare]')
    expect(compare).not.toBeNull()
    compare!.click()
    for (let tick = 0; tick < 40 && !document.querySelector('[data-comparison-dialog]'); tick += 1)
      await flush()
    expect(document.querySelector('[data-comparison-dialog]')).not.toBeNull()
  } finally {
    unregister()
    view.dispose()
  }
})
