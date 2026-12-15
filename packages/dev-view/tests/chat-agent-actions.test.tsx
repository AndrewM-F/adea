// Chat offers Switch agent, Compare and Fork from here (adea#399, adea#402) only when the host
// supplies this machine's agents and a runtime; the switch dialog previews the exact handoff before
// anything runs; and a conversation a handoff made says where it came from.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { sessionLineageStore } = await import('../src/chat/model/session-lineage')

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

function mount(options: { withAgents: boolean; id?: string }) {
  const host = document.createElement('div')
  document.body.append(host)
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
    cancel: async () => conversation(),
    runState: async () => 'completed' as const,
    runs: async () => [
      {
        id: 'run-a',
        scope,
        runtimeSessionId: 'session-a',
        installationId: 'claude-1',
        agentProfile: { id: 'profile-1', version: 1 },
        state: 'completed',
        generation: 2,
        version: 1,
      },
    ],
    create: async () => conversation('session-new'),
    relaunch: async () => conversation(),
    attach: async (id: string) => conversation(id),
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
    await flush(12)
    const dialog = document.querySelector('[data-agent-switch-dialog="switch"]')
    expect(dialog).not.toBeNull()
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
    sourceAgent: { installationId: 'claude-1', harness: 'Claude Code' },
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
    expect(marker?.textContent).toContain('Context handoff from Claude Code to Codex')
    expect(marker?.textContent).toContain('1 reasoning summary (never handed off)')
  } finally {
    view.dispose()
  }
})
