// Chat UI wraps the live harness session (Andrew, Dec 10): "This is meant as a visual abstraction
// or wrapper around the agent TUIs ... the inputs and outputs of the session would go to our Chat
// UI and our custom visual components instead of the default TUI." Where the host follows the
// harness's own session log (Claude Code, Pi), the run's events are the session's transcript: chat
// draws them with its own components and only types the person's messages into the TUI.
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
const { nativeCallOpen, nativeTurnOpen, sessionTerminalRun } =
  await import('../src/chat/model/terminal-run')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(() => GlobalRegistrator.unregister())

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
    harnessRunId: 'run-a',
    payload: { harnessRunId: 'run-a', ...payload },
  }) as unknown as RuntimeEvent

const native = (seq: number, kind: string, payload: Record<string, unknown> = {}) =>
  ({ ...event(seq, kind, payload), source: 'native' }) as unknown as RuntimeEvent

let terminalLaunch: RuntimeEvent[] = [
  event(1, 'run.created', { terminalId: 'terminal-a', terminalGeneration: 1 }),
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
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  get events() {
    return terminalLaunch
  },
  retention: { maxEvents: 1_000, complete: true },
}

const model = {
  openTranscript: async () => ({
    state: () => transcriptWindow(terminalLaunch, { ...identity, fromSequence: '1', limit: 1_000 }),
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

test('a terminal run whose log the host follows names its log format', () => {
  expect(sessionTerminalRun(terminalLaunch, identity)).toEqual({
    harnessRunId: 'run-a',
    terminalId: 'terminal-a',
    transcript: 'claude-code-jsonl',
  })
  expect(nativeTurnOpen(terminalLaunch, 'run-a')).toBe(false)
  expect(nativeTurnOpen(terminalLaunch.slice(0, 6), 'run-a')).toBe(true)
  const call = native(9, 'tool.started', { callId: 'toolu_1' })
  expect(nativeCallOpen([...terminalLaunch, call], 'run-a')).toBe(true)
  expect(
    nativeCallOpen(
      [...terminalLaunch, call, native(10, 'tool.completed', { callId: 'toolu_1' })],
      'run-a'
    )
  ).toBe(false)
})

test("chat draws the harness's own transcript and types the person's message into its TUI", async () => {
  const cli = fakeCli(() => 'ok')
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => (host.textContent ?? '').includes('It printed hi.'))
  // Adea's transcript, not the screen read of a CLI with no log.
  expect(host.querySelector('[data-chat-tui]')).toBeNull()
  expect(host.textContent).toContain('run echo hi')
  // One session: nothing offers to move it to a structured run.
  expect(host.querySelector('[data-chat-continue-in-chat]')).toBeNull()
  const textarea = host.querySelector('textarea')!
  expect(textarea.disabled).toBe(false)
  textarea.value = 'and again'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  await until(() => cli.written.includes('\r'))
  expect(cli.written).toEqual(['and again', '\r'])
})

const announced = (host: HTMLElement) => host.querySelector('p.sr-only[role="status"]')?.textContent

test('a CLI holding a tool call with a still screen shows its question and takes keys', async () => {
  const before = terminalLaunch
  terminalLaunch = [...before.slice(0, 5), native(6, 'tool.started', { callId: 'toolu_1' })]
  cleanup.push(() => {
    terminalLaunch = before
  })
  const cli = fakeCli(() => 'ok', { menu: true })
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui-prompt]') !== null, 4_000)
  expect(host.querySelector('[data-chat-tui-prompt]')!.textContent).toContain('Trust and continue')
  // Said as what it is, not as a finished response, and a long screen scrolls from the keyboard.
  await until(() => announced(host) === 'Waiting for your answer')
  expect(host.querySelector<HTMLElement>('[data-chat-tui-screen]')!.tabIndex).toBe(0)
  host
    .querySelector<HTMLButtonElement>('[data-chat-tui-prompt] button[aria-label="Enter"]')!
    .click()
  expect(cli.written.at(-1)).toBe('\r')
})

// After an app restart the stream replays only the session's newest events: in a long conversation
// the run's `run.created`, `run.starting` and transcript reference are gone from the window. The
// host's own run records name the run and its terminal again (Andrew, Dec 12: "I restarted Adea
// and the chat view broke ... when I sent a message nothing was sent in the Chat UI").
const restartedRecords = [
  {
    id: 'run-a',
    runtimeSessionId: 'session-a',
    state: 'awaiting_input' as const,
    installationId: 'install-pi',
    terminalId: 'terminal-a',
    startedAt: '2026-12-04T00:00:00Z',
  },
]

test('a window that lost the run facts finds the terminal run in the host records', () => {
  const window = terminalLaunch.slice(4)
  expect(sessionTerminalRun(window, identity)).toBeUndefined()
  expect(sessionTerminalRun(window, identity, restartedRecords)).toEqual({
    harnessRunId: 'run-a',
    terminalId: 'terminal-a',
    transcript: 'native',
    installationId: 'install-pi',
  })
  // A run the window says ended, or one the host holds as over, names none.
  expect(
    sessionTerminalRun([...window, event(9, 'run.disconnected')], identity, restartedRecords)
  ).toBeUndefined()
  expect(
    sessionTerminalRun(window, identity, [{ ...restartedRecords[0]!, state: 'completed' }])
  ).toBeUndefined()
  // A run started beside the session's own belongs to its pane's chat, not the session's.
  expect(
    sessionTerminalRun(window, identity, [{ ...restartedRecords[0]!, alongside: true }])
  ).toBeUndefined()
  expect(
    sessionTerminalRun(window, { ...identity, terminalId: 'terminal-a' }, [
      { ...restartedRecords[0]!, alongside: true },
    ])?.harnessRunId
  ).toBe('run-a')
})

test('after a restart chat still follows the log and types into the TUI', async () => {
  const before = terminalLaunch
  terminalLaunch = before.slice(4)
  const originalOpen = model.openTranscript
  // The host's replay starts past the run's facts: the window is not the whole conversation.
  model.openTranscript = async () => ({
    ...(await originalOpen()),
    state: () => transcriptWindow(terminalLaunch, { ...identity, fromSequence: '1', limit: 1_000 }),
  })
  const runs = (model as { runs?: unknown }).runs
  Object.assign(model, { runs: async () => restartedRecords })
  cleanup.push(() => {
    terminalLaunch = before
    model.openTranscript = originalOpen
    Object.assign(model, { runs })
  })
  const cli = fakeCli(() => 'ok')
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => (host.textContent ?? '').includes('It printed hi.'))
  expect(host.querySelector('[data-chat-tui]')).toBeNull()
  const textarea = host.querySelector('textarea')!
  await until(() => !textarea.disabled)
  textarea.value = 'still here'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  // Typed into the TUI, not sent through the runtime (the model's send throws).
  await until(() => cli.written.includes('\r'))
  expect(cli.written).toEqual(['still here', '\r'])
})
