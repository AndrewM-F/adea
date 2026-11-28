// Live cert 2026-11-28 (main 640607673af9): after an OpenCode ACP harness was killed, Start again
// started a new `opencode acp`, but its run stayed "starting" and chat read "Live · Working ·
// Running · Assistant is responding" with no message sent. The host now leaves a promptless ACP
// launch `awaiting_input` once its handshake is done; chat reads a structured run that has had no
// message and no harness activity as waiting for the person, never as working.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { deriveConversationStatus } = await import('../src/chat/model')
const { sessionRunAwaitingFirstMessage } = await import('../src/chat/model/terminal-run')

afterAll(() => GlobalRegistrator.unregister())

const GENERATION = 4
const event = (
  seq: number,
  kind: string,
  payload: Record<string, unknown> = {},
  source = 'host'
): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: GENERATION,
    seq: String(seq),
    occurredAt: '2026-11-28T00:00:00Z',
    receivedAt: '2026-11-28T00:00:00Z',
    source,
    sourceEventId: `source-${seq}`,
    confidence: source === 'host' ? 'authoritative' : 'reported',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: 'run-b',
    payload: { harnessRunId: 'run-b', ...payload },
  }) as unknown as RuntimeEvent

/** What the host records for Start again on an ACP session: a new run, no prompt. */
const relaunched = [
  event(1, 'run.created', {
    installationId: 'opencode-1',
    agentProfileId: 'profile-1',
    agentProfileVersion: 1,
  }),
  event(2, 'run.starting', { executableLabel: 'opencode' }),
  event(3, 'session.starting'),
]
const waiting = [
  ...relaunched,
  event(4, 'run.ready', { from: 'starting', to: 'awaiting_input', source: 'host' }),
  event(5, 'session.ready'),
]
const answering = [
  ...waiting,
  event(6, 'turn.assistant_delta', { messageId: 'm2', deltaIndex: 0, text: 'Back and' }, 'acp'),
  event(7, 'run.ready', { from: 'awaiting_input', to: 'working', source: 'acp' }),
]
const identity = { runtimeSessionId: 'session-a', generation: GENERATION }

const session = {
  id: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: GENERATION,
  version: GENERATION,
  activeHarnessRunId: 'run-b',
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
  generation: GENERATION,
  version: GENERATION,
  activeHarnessRunId: 'run-b',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function mount(events: readonly RuntimeEvent[], runState: string) {
  const model = {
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
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    // Start again hands chat the conversation `launch` returned: the session record (lifecycle
    // `active`) before any event of the new run reached it, as the web app's onRestarted does.
    () => <ChatView conversation={conversation([]) as never} model={model as never} />,
    host
  )
  return {
    host,
    status: () => host.querySelector('[data-chat-status]')?.textContent ?? '',
    working: () =>
      [...host.querySelectorAll('*')].some(
        (node) => node.children.length === 0 && node.textContent?.trim() === 'Working'
      ),
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('a structured run with no message and no harness activity is waiting for its first message', () => {
  expect(sessionRunAwaitingFirstMessage(relaunched, identity)).toBe(true)
  expect(sessionRunAwaitingFirstMessage(waiting, identity)).toBe(true)
  // Harness activity, or a message handed over, is work under way.
  expect(sessionRunAwaitingFirstMessage(answering, identity)).toBe(false)
  expect(
    sessionRunAwaitingFirstMessage(
      [...relaunched, event(4, 'turn.user_input', { text: 'Go', transport: 'acp' })],
      identity
    )
  ).toBe(false)
  // A terminal run, an ended run, and another generation are not this.
  expect(
    sessionRunAwaitingFirstMessage(
      [event(1, 'run.created', { terminalId: 'terminal-a', terminalGeneration: 1 })],
      identity
    )
  ).toBe(false)
  expect(
    sessionRunAwaitingFirstMessage(
      [...relaunched, event(4, 'run.disconnected', { transport: 'acp' })],
      identity
    )
  ).toBe(false)
  expect(sessionRunAwaitingFirstMessage(relaunched, { ...identity, generation: 3 })).toBe(false)
})

for (const runState of ['awaiting_input', 'starting']) {
  test(`after Start again (${runState}), chat reads Live and never says the agent is working`, async () => {
    const view = mount(runState === 'starting' ? relaunched : waiting, runState)
    try {
      await flush()
      await flush()
      const text = view.host.textContent ?? ''
      expect(view.status()).toBe('Live')
      expect(view.working()).toBe(false)
      expect(text).not.toContain('Assistant is responding')
      expect(text).not.toContain("This session's harness has ended.")
    } finally {
      view.dispose()
    }
  })
}

test('once the relaunched harness answers a message, chat says it is working', async () => {
  const view = mount(answering, 'working')
  try {
    await flush()
    await flush()
    expect(view.status()).toBe('Live')
    expect(view.working()).toBe(true)
  } finally {
    view.dispose()
  }
})
