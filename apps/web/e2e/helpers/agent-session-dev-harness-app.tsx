import '../../src/start/globals.css'
import { createSignal, Show } from 'solid-js'
import { render } from 'solid-js/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevCommand, DevReply, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { AgentSessionDevView } from '../../src/components/agent-session-dev-view'

/**
 * Dev's read-only Octy session view over a fake machine. The session is a child job Octy runs
 * for the workspace, with no project. The machine answers only `dev.session.list` and
 * `dev.session.history` and records any other operation as refused.
 */
const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const runtimeSessionId = 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const event = (seq: number, kind: RuntimeEvent['kind'], text: string): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId,
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-10-31T00:00:00Z',
    receivedAt: '2026-10-31T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    ...(kind === 'turn.assistant_message'
      ? {
          harnessRunId: 'run-reviewer',
          payload: { messageId: `message-${seq}`, text, supersedes: 'deltas' },
        }
      : { payload: { text } }),
  }) as RuntimeEvent
const events = [
  event(1, 'turn.user_input', 'Review the release notes'),
  event(2, 'turn.assistant_message', 'The release notes are ready for review.'),
]
const operations: string[] = []
const refused: string[] = []
let failNext = false
const runtime = {
  preferenceScope: () => scope,
  state: () => ({ status: 'ready' }),
  execute: async (command: DevCommand) => {
    operations.push(command.operation)
    if (failNext) {
      failNext = false
      throw new Error('machine unavailable')
    }
    let value: unknown
    if (command.operation === 'dev.session.list')
      value = {
        items: [
          {
            id: runtimeSessionId,
            scope,
            displayName: 'Reviewer',
            lifecycle: 'completed',
            archived: false,
            generation: 1,
            version: 1,
          },
        ],
      }
    else if (command.operation === 'dev.session.history')
      value = {
        runtimeSessionId,
        generation: 1,
        beforeSequence: '3',
        retainedFromSequence: '1',
        retainedThroughSequence: '2',
        historyStart: 'generation_start',
        items: events,
      }
    else {
      refused.push(command.operation)
      throw new Error(`Unexpected operation: ${command.operation}`)
    }
    return {
      schemaVersion: 1,
      operation: command.operation,
      requestId: command.requestId,
      ok: true,
      observedAt: '2026-10-31T00:00:00.000Z',
      value,
    } as DevReply
  },
} as unknown as DevRuntimeService

const [open, setOpen] = createSignal(false)
render(
  () => (
    <Show
      when={open()}
      fallback={<Button onClick={() => setOpen(true)}>Open Octy session in Dev</Button>}
    >
      <AgentSessionDevView
        runtime={runtime}
        selection={{ scope, runtimeSessionId }}
        onClose={() => setOpen(false)}
      />
    </Show>
  ),
  document.getElementById('app')!
)
Object.assign(window, {
  agentSessionHarness: {
    report: () => ({ operations: [...operations], refused: [...refused] }),
    failNext: () => {
      failNext = true
    },
  },
})
