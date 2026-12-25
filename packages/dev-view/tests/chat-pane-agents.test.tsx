// Dec 11 feedback: "I had ChatUI set in my settings and it looks like only the first terminal pane
// was being set. I created another Pi session in a different split pane and it defaulted to the
// agent TUI." An agent started in another pane of the session runs as a run of its own, bound to
// that pane's terminal; the pane shows Chat UI over that agent alone, and the session's own chat
// leaves it out, so two agents' conversations never mix.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { AgentPaneSurface } = await import('../src/layout/agent-pane-surface')
const { agentTerminalMarks, paneAgentSurface, paneAgentTerminal } =
  await import('../src/layout/pane-agents')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { registerTuiBridge } = await import('../src/terminal/tui-bridge')
const { resetTuiTurns } = await import('../src/chat/tui-conversation')
const { sessionEndedRun, sessionRunEnded, sessionRunEvents, sessionTerminalRun } =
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

const event = (
  seq: number,
  run: string | undefined,
  kind: string,
  payload: Record<string, unknown> = {},
  source = 'host'
): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 2,
    seq: String(seq),
    occurredAt: '2026-12-11T00:00:00Z',
    receivedAt: '2026-12-11T00:00:00Z',
    source,
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    ...(run ? { harnessRunId: run } : {}),
    payload: { ...(run ? { harnessRunId: run } : {}), ...payload },
  }) as unknown as RuntimeEvent

const launch = (seq: number, run: string, terminalId: string, alongside = false) => [
  event(seq, run, 'run.created', {
    installationId: 'pi-install',
    terminalId,
    terminalGeneration: 1,
    ...(alongside ? { alongside: true } : {}),
  }),
  event(seq + 1, run, 'run.starting', { transport: 'pty_process', terminalId }),
  event(seq + 2, run, 'terminal.transcript_reference', { terminalId, format: 'pi-jsonl' }),
]
const reply = (seq: number, run: string, asked: string, answer: string) => [
  event(seq, run, 'turn.user_input', { text: asked, transport: 'native_log' }, 'native'),
  event(
    seq + 1,
    run,
    'turn.assistant_message',
    { messageId: `msg-${seq}`, text: answer, supersedes: 'deltas' },
    'native'
  ),
  event(seq + 2, run, 'turn.result', { messageId: `msg-${seq}`, summary: 'end_turn' }, 'native'),
]

// The session's own Pi in terminal-a, then a second Pi started alongside it in terminal-b.
const events: RuntimeEvent[] = [
  ...launch(1, 'run-a', 'terminal-a'),
  event(4, 'run-a', 'session.starting'),
  ...reply(5, 'run-a', 'first pane question', 'First pane answer.'),
  ...launch(8, 'run-b', 'terminal-b', true),
  ...reply(11, 'run-b', 'second pane question', 'Second pane answer.'),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }

test("the session's own chat follows its own run; a pane's chat follows the run bound to its terminal", () => {
  expect(sessionTerminalRun(events, identity)).toMatchObject({
    harnessRunId: 'run-a',
    terminalId: 'terminal-a',
    transcript: 'pi-jsonl',
  })
  expect(sessionTerminalRun(events, { ...identity, terminalId: 'terminal-b' })).toMatchObject({
    harnessRunId: 'run-b',
    terminalId: 'terminal-b',
  })
  expect(sessionTerminalRun(events, { ...identity, terminalId: 'terminal-x' })).toBeUndefined()
})

test('each chat draws only its own run, with the session facts', () => {
  const own = sessionRunEvents(events, identity)
  expect(own.some((entry) => entry.harnessRunId === 'run-b')).toBe(false)
  expect(own.filter((entry) => entry.harnessRunId === 'run-a')).toHaveLength(7)
  const pane = sessionRunEvents(events, { ...identity, terminalId: 'terminal-b' })
  expect(pane.every((entry) => entry.harnessRunId === 'run-b')).toBe(true)
  expect(pane).toHaveLength(6)
  const sessionFact = event(20, undefined, 'session.title_changed', { title: 'x' })
  expect(
    sessionRunEvents([...events, sessionFact], { ...identity, terminalId: 'terminal-b' })
  ).toContain(sessionFact)
  // A session with one agent keeps its window as it is.
  const single = events.slice(0, 7)
  expect(sessionRunEvents(single, identity)).toBe(single)
})

test("one pane's agent ending ends only that pane's chat", () => {
  const ended = [...events, event(20, 'run-b', 'run.disconnected', { detail: 'terminal exit 1' })]
  expect(sessionRunEnded(ended, identity)).toBe(false)
  expect(sessionTerminalRun(ended, identity)?.harnessRunId).toBe('run-a')
  expect(sessionRunEnded(ended, { ...identity, terminalId: 'terminal-b' })).toBe(true)
  expect(sessionEndedRun(ended, { ...identity, terminalId: 'terminal-b' })).toMatchObject({
    harnessRunId: 'run-b',
    terminal: true,
  })
  expect(sessionEndedRun(ended, identity)).toBeUndefined()
})

test('a pane shows its own agent while Agent view, or its own move, says Chat UI', () => {
  const agents = new Map([['terminal-b', 'session-a']])
  const base = {
    leafId: 'pane-2',
    pane: 'terminal',
    terminalId: 'terminal-b',
    agentLeafId: 'pane-1',
    runtimeSessionId: 'session-a',
    agents,
    ended: new Set<string>(),
  }
  expect(paneAgentTerminal(base)).toBe('terminal-b')
  // The session's agent pane shows the session's own chat, never a pane chat.
  expect(paneAgentTerminal({ ...base, agentLeafId: 'pane-2' })).toBeUndefined()
  // A shell, another session's agent, or an agent that ended shows its terminal.
  expect(paneAgentTerminal({ ...base, terminalId: 'terminal-c' })).toBeUndefined()
  expect(paneAgentTerminal({ ...base, runtimeSessionId: 'session-b' })).toBeUndefined()
  expect(paneAgentTerminal({ ...base, ended: new Set(['terminal-b']) })).toBeUndefined()
  expect(paneAgentSurface(new Map(), 'terminal-b', 'chat')).toBe('chat')
  expect(paneAgentSurface(new Map([['terminal-b', 'terminal']]), 'terminal-b', 'chat')).toBe(
    'terminal'
  )
})

// ── Two agent panes, each drawing Chat UI over its own agent ──────────────────────────────────

const conversation = {
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'active',
  archived: false,
  projection: 'structured',
  generation: 2,
  version: 2,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
}

const model = {
  openTranscript: async () => ({
    state: () => transcriptWindow(events, { ...identity, fromSequence: '1', limit: 1_000 }),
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
  runState: async () => 'awaiting_input' as const,
}

/** A CLI in a terminal: it echoes what is typed at its prompt and takes a line on Enter. */
function fakeCli() {
  const written: string[] = []
  const lines = ['pi', '> ']
  const listeners = new Set<() => void>()
  let typed = ''
  const bridge = {
    write: (text: string) => {
      written.push(text)
      if (text === '\r') {
        lines.push('ok', '> ')
        typed = ''
      } else if (!text.startsWith('\x1b')) {
        typed += text
        lines[lines.length - 1] = `> ${typed}`
      }
      for (const listener of listeners) listener()
      return true
    },
    bracketedPaste: () => false,
    screen: () => ({ lines: [...lines], top: 0, alternate: false }),
    onChange: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { bridge, written }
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

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
  resetTuiTurns()
})

test('a second agent pane renders Chat UI over its own agent, beside the first', async () => {
  const first = fakeCli()
  const second = fakeCli()
  cleanup.push(registerTuiBridge('terminal-a', first.bridge))
  cleanup.push(registerTuiBridge('terminal-b', second.bridge))
  type Target = Readonly<{ terminalId?: string }>
  const host = document.createElement('div')
  document.body.append(host)
  const pane = (id: string, target: Target) => (
    <section data-pane-id={id}>
      <AgentPaneSurface<Target>
        chat={target}
        renderChat={(chat) => (
          <ChatView
            conversation={conversation as never}
            model={model as never}
            {...(chat.terminalId !== undefined ? { terminalId: chat.terminalId } : {})}
            onJumpToTerminal={() => {}}
          />
        )}
      >
        <div>terminal</div>
      </AgentPaneSurface>
    </section>
  )
  const dispose = render(
    () => (
      <>
        {pane('pane-1', {})}
        {pane('pane-2', { terminalId: 'terminal-b' })}
      </>
    ),
    host
  )
  cleanup.push(() => {
    dispose()
    host.remove()
  })
  const one = () => host.querySelector('[data-pane-id="pane-1"]')!
  const two = () => host.querySelector('[data-pane-id="pane-2"]')!
  await until(
    () =>
      (one().textContent ?? '').includes('First pane answer.') &&
      (two().textContent ?? '').includes('Second pane answer.')
  )
  expect(two().querySelector('[data-agent-surface="chat"]')).not.toBeNull()
  expect(one().textContent).not.toContain('Second pane answer.')
  expect(two().textContent).not.toContain('First pane answer.')
  // Each composer types into its own agent's TUI.
  const textarea = two().querySelector('textarea')!
  textarea.value = 'hello second'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  await until(() => second.written.includes('\r'))
  expect(second.written).toEqual(['hello second', '\r'])
  expect(first.written).toEqual([])
})

test('a menu launch marks its pane for chat only where Chat UI shows the agent (adea#450)', () => {
  const none = { agentPane: false, harnessSession: false, paneAgent: false }
  expect(agentTerminalMarks({ harness: undefined, own: false })).toEqual({
    ...none,
    harnessSession: true,
  })
  expect(agentTerminalMarks({ harness: 'claude-code', own: true })).toEqual({
    ...none,
    agentPane: true,
    harnessSession: true,
  })
  expect(agentTerminalMarks({ harness: 'claude-code', own: false })).toEqual({
    ...none,
    paneAgent: true,
  })
  // Antigravity runs as the pane's agent and keeps its TUI.
  expect(agentTerminalMarks({ harness: 'antigravity', own: true })).toEqual({
    ...none,
    agentPane: true,
  })
  expect(agentTerminalMarks({ harness: 'antigravity', own: false })).toEqual(none)
})
