// Chat UI over a live harness session shows the session's model and reasoning level in its
// composer, as a new session's composer does, and changes them with the harness's own command typed
// into the same TUI: no restart, no second process, the same conversation (Andrew, Dec 11).
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { registerTuiBridge } = await import('../src/terminal/tui-bridge')
const { resetTuiTurns } = await import('../src/chat/tui-conversation')
const { sessionTerminalRun } = await import('../src/chat/model/terminal-run')
const { liveModelLabel } = await import('../src/chat/live-session-controls')
const { liveEffortCommand, liveModelCommand, liveModelSideEffect, liveSessionTakesChanges } =
  await import('../src/chat/model/live-session-commands')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
  runId = `run-${crypto.randomUUID()}`
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(() => GlobalRegistrator.unregister())

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({
  id,
  label: id === 'xhigh' ? 'Extra high' : id[0]!.toUpperCase() + id.slice(1),
}))
const offers = new Map([
  [
    'install-claude',
    {
      family: 'claude-code',
      name: 'Claude Code',
      models: [
        { id: 'sonnet', label: 'Sonnet', provider: 'Claude Code', efforts },
        { id: 'opus', label: 'Opus', provider: 'Claude Code', efforts },
      ],
    },
  ],
])

// A person's pick is remembered by run id for as long as the page lives, so each test has its own run.
let runId = 'run-a'

const event = (seq: number, kind: string, payload: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 2,
    seq: String(seq),
    occurredAt: '2026-12-04T00:00:00Z',
    receivedAt: '2026-12-04T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: runId,
    payload: { harnessRunId: runId, ...payload },
  }) as unknown as RuntimeEvent

const native = (seq: number, kind: string, payload: Record<string, unknown> = {}) =>
  ({ ...event(seq, kind, payload), source: 'native' }) as unknown as RuntimeEvent

const launchEvents = (): RuntimeEvent[] => [
  event(1, 'run.created', {
    terminalId: 'terminal-a',
    terminalGeneration: 1,
    installationId: 'install-claude',
    modelId: 'sonnet',
    effort: 'high',
  }),
  event(2, 'run.starting', {
    executableLabel: 'aider',
    transport: 'pty_process',
    terminalId: 'terminal-a',
    terminalGeneration: 1,
  }),
  event(3, 'session.starting'),
  event(4, 'terminal.transcript_reference', {
    terminalId: 'terminal-a',
    format: 'claude-code-jsonl',
  }),
  native(5, 'turn.user_input', { text: 'run echo hi', transport: 'native_log' }),
  native(6, 'turn.assistant_delta', { messageId: 'msg_2', deltaIndex: 0, text: 'It printed hi.' }),
  native(7, 'turn.assistant_message', {
    messageId: 'msg_2',
    text: 'It printed hi.',
    supersedes: 'deltas',
  }),
  native(8, 'turn.result', { messageId: 'msg_2', summary: 'end_turn' }),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }
/** Facts the host recorded after the launch (the model and level the harness's log reports). */
let later: RuntimeEvent[] = []
const windowEvents = () => [...launchEvents(), ...later]

const conversation = {
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'preparing',
  archived: false,
  projection: 'structured',
  generation: 2,
  version: 2,
  get activeHarnessRunId() {
    return runId
  },
  draft: '',
  draftBlocks: [],
  get events() {
    return windowEvents()
  },
  retention: { maxEvents: 1_000, complete: true },
}

const model = {
  openTranscript: async () => ({
    state: () => transcriptWindow(windowEvents(), { ...identity, fromSequence: '1', limit: 1_000 }),
    subscribe: () => () => {},
    deliveredThrough: () => undefined,
    loadOlder: async () => {},
    hasOlder: () => false,
    close: () => {},
  }),
  send: async () => {
    throw new Error('chat must type into the CLI, not send through the runtime')
  },
  cancel: async () => {},
  runState: async () => 'starting' as const,
}

/**
 * A CLI in a terminal: it echoes what is typed and answers on Enter, like a line-mode REPL. With
 * `dropFirst`, it loses the first thing typed, as a CLI that is still starting does. With `menu`,
 * it first asks its own question, which takes keys only and drops typed text until Enter answers.
 */
function fakeCli(
  answer: (line: string) => string,
  options: { dropFirst?: boolean; menu?: boolean } = {}
) {
  const lines = options.menu
    ? ['Trust this folder?', '> 1. Trust and continue', '  2. Back']
    : ['aider v1', '> ']
  let asking = options.menu ?? false
  const listeners = new Set<() => void>()
  const written: string[] = []
  let typed = ''
  let drop = options.dropFirst ?? false
  const draw = () => {
    for (const listener of listeners) listener()
  }
  const bridge = {
    write: (text: string) => {
      written.push(text)
      if (asking) {
        if (text === '\r') {
          asking = false
          lines.splice(0, lines.length, 'aider v1', '> ')
        }
      } else if (text === '\r') {
        lines.push(answer(typed), '> ')
        typed = ''
      } else if (drop) drop = false
      else if (!text.startsWith('\x1b')) {
        typed += text
        lines[lines.length - 1] = `> ${typed}`
      }
      draw()
      return true
    },
    bracketedPaste: () => false,
    screen: () => ({ lines: [...lines], top: 0, alternate: false }),
    onChange: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { bridge, written, draw }
}

const wait = (ms: number) => pause(ms)

async function until(check: () => boolean, ms = 5_000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out')
    await wait(20)
    flush()
  }
}

let cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
  resetTuiTurns()
  later = []
})

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation as never}
        model={model as never}
        onJumpToTerminal={() => {}}
        harnessOffer={(installationId) => offers.get(installationId)}
      />
    ),
    host
  )
  cleanup.push(() => {
    dispose()
    host.remove()
  })
  return host
}

test('a live terminal run names the installation, model and level it was launched with', () => {
  expect(sessionTerminalRun(launchEvents(), identity)).toEqual({
    harnessRunId: runId,
    terminalId: 'terminal-a',
    transcript: 'claude-code-jsonl',
    installationId: 'install-claude',
    modelId: 'sonnet',
    effort: 'high',
  })
})

test("a running harness's model and level change with its own command, typed as one line", () => {
  expect(liveModelCommand('claude-code', 'opus')).toBe('/model opus')
  expect(liveEffortCommand('claude-code', 'max')).toBe('/effort max')
  expect(liveModelCommand('pi', 'anthropic/claude-sonnet')).toBe('/model anthropic/claude-sonnet')
  expect(liveEffortCommand('pi', 'xhigh')).toBe('/thinking xhigh')
  // Claude Code's command also saves the model as the default for new sessions; Pi's does not.
  expect(liveModelSideEffect('claude-code', 'Haiku')).toBe(
    'Claude Code also starts new sessions on Haiku now'
  )
  expect(liveModelSideEffect('pi', 'Haiku')).toBeUndefined()
  // A level the harness does not take, or a model that is not one argument, types nothing.
  expect(liveEffortCommand('pi', 'max')).toBeUndefined()
  expect(liveModelCommand('claude-code', 'opus\r/exit')).toBeUndefined()
  expect(liveModelCommand('claude-code', '--dangerously')).toBeUndefined()
  // Codex's /model opens its own picker and takes no argument: shown, not changed from chat.
  expect(liveSessionTakesChanges('codex')).toBe(false)
  expect(liveModelCommand('codex', 'gpt-5')).toBeUndefined()
})

test('the composer shows the live session model and level, and a pick types it into the TUI', async () => {
  const cli = fakeCli(() => 'ok')
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-live-model]') !== null)
  const group = host.querySelector('[data-chat-live-model]')!
  const buttons = [...group.querySelectorAll('button')]
  const modelPill = buttons.find((button) =>
    (button.getAttribute('aria-label') ?? '').startsWith('Model: ')
  )
  const effort = buttons.find((button) =>
    (button.getAttribute('aria-label') ?? '').startsWith('Reasoning: ')
  )
  expect(modelPill?.getAttribute('aria-label')).toBe('Model: Sonnet')
  expect(effort?.getAttribute('aria-label')).toBe('Reasoning: High')
  // No launch pins: the session runs, so nothing here starts another harness.
  expect(host.querySelector('[aria-label="Launch pins"]')).toBeNull()

  effort!.focus()
  effort!.click()
  flush()
  await until(() => document.querySelector('[role="menuitemradio"]') !== null)
  const max = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) =>
    item.textContent?.includes('Max')
  )
  max!.click()
  await until(() => cli.written.includes('\r'))
  expect(cli.written).toEqual(['/effort max', '\r'])
  // The pill follows the change in place, so the focus its menu gives back stays on it.
  await until(() => group.querySelector('[aria-label="Reasoning: Max"]') !== null)
  await until(() => document.querySelector('[role="menu"]') === null)
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Reasoning: Max')
})

test("the pills show what the harness's own log says it runs on, over the launch facts", async () => {
  later = [event(9, 'run.settings_observed', { modelId: 'claude-opus-5-5', effort: 'xhigh' })]
  expect(sessionTerminalRun(windowEvents(), identity)).toMatchObject({
    modelId: 'sonnet',
    effort: 'high',
    observedModelId: 'claude-opus-5-5',
    observedEffort: 'xhigh',
  })
  expect(liveModelLabel('claude-opus-5-5')).toBe('Claude Opus 5.5')
  expect(liveModelLabel('anthropic/claude-sonnet-4-5-20250929')).toBe('Claude Sonnet 4.5')
  const cli = fakeCli(() => 'ok')
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-live-model]') !== null)
  const group = host.querySelector('[data-chat-live-model]')!
  await until(() => group.querySelector('[aria-label="Model: Claude Opus 5.5"]') !== null)
  expect(group.querySelector('[aria-label="Reasoning: Extra high"]')).not.toBeNull()
  // A live session's composer never offers to launch another one.
  expect(host.querySelector('[aria-label="Resolve & launch"]')).toBeNull()
  // The host's note that it follows the log is not a line in the conversation.
  expect(host.textContent).not.toContain('transcript reference')
})
