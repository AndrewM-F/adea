// Live cert 2026-11-27 (dev session): Claude Code started by New session runs as a CLI in a
// terminal. Its chat sat on "Chat is unavailable while the runtime is preparing." for as long as it
// ran, Send disabled, because a CLI that reports no OSC 7501 state leaves the last lifecycle fact
// at `session.starting`. A terminal-launched session has no structured driver: chat says the
// session runs in the terminal and offers the way there.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { sessionTerminalRun } = await import('../src/chat/model/terminal-run')
const { chatComposerDisabledReason } = await import('../src/chat/composer-availability')

afterAll(() => GlobalRegistrator.unregister())

const event = (seq: number, kind: string, payload: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 2,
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

/** What `dev.session.launchHarness` with `attachTerminal` records, in order. */
const terminalLaunch = [
  event(1, 'run.created', { terminalId: 'terminal-a', terminalGeneration: 1 }),
  event(2, 'run.starting', {
    executableLabel: 'claude',
    transport: 'pty_process',
    terminalId: 'terminal-a',
    terminalGeneration: 1,
  }),
  event(3, 'session.starting'),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }

const conversation = (events: readonly RuntimeEvent[]) => ({
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  // The last lifecycle fact is `session.starting`.
  status: 'preparing',
  archived: false,
  projection: 'structured',
  generation: 2,
  version: 2,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('a run launched into a terminal is read from the session events until it ends', () => {
  expect(sessionTerminalRun(terminalLaunch, identity)).toEqual({
    harnessRunId: 'run-a',
    terminalId: 'terminal-a',
  })
  // Another generation, an ended run, and a structured run are not terminal sessions.
  expect(sessionTerminalRun(terminalLaunch, { ...identity, generation: 1 })).toBeUndefined()
  expect(
    sessionTerminalRun([...terminalLaunch, event(4, 'run.completed')], identity)
  ).toBeUndefined()
  expect(
    sessionTerminalRun(
      [event(1, 'run.created'), event(2, 'run.starting', { transport: 'acp' })],
      identity
    )
  ).toBeUndefined()
})

test('the composer says a terminal session runs in the terminal, not that it is preparing', () => {
  const reason = chatComposerDisabledReason({
    conversation: conversation(terminalLaunch) as never,
    authority: 'chat',
    connected: true,
    awaitingApproval: false,
    runsInTerminal: true,
  })
  expect(reason).toBe('This session runs in the terminal. Show it as a terminal to type to it.')
})

test('chat for a terminal-launched session points at the terminal instead of preparing forever', async () => {
  let shown = 0
  const model = {
    openTranscript: async () => ({
      state: () =>
        transcriptWindow(terminalLaunch, { ...identity, fromSequence: '1', limit: 1_000 }),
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
    runState: async () => 'starting' as const,
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation(terminalLaunch) as never}
        model={model as never}
        onJumpToTerminal={() => {
          shown += 1
        }}
      />
    ),
    host
  )
  await flush()
  await flush()
  const text = host.textContent ?? ''
  expect(text).toContain('This session runs in the terminal.')
  expect(text).not.toContain('Chat is unavailable while the runtime is preparing.')
  const button = [...host.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Show terminal'
  )
  expect(button).toBeDefined()
  button!.click()
  expect(shown).toBe(1)
  dispose()
  host.remove()
})
