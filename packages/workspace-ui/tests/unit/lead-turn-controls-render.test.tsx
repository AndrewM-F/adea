// An unchanged refresh only re-reads canonical observations: it must not walk the turn's large
// event list again just because the view signal changed.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { LeadTurnControls } = await import('../../src/lead-turn-controls')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()
  flush()
}

const digest = (letter: string) => `sha256:${letter.repeat(64)}`

function makeEvents(count: number): { events: RuntimeEvent[]; reads: { kind: number } } {
  const reads = { kind: 0 }
  const events: RuntimeEvent[] = []
  const push = (seq: number, kind: RuntimeEvent['kind'], payload: unknown) => {
    const raw = {
      schemaVersion: 1,
      eventId: `render-evt-${seq}`,
      runtimeSessionId: '00000000-0000-4000-8000-000000000004',
      harnessRunId: '00000000-0000-4000-8000-000000000009',
      generation: 3,
      seq: String(seq),
      occurredAt: '2026-09-22T10:00:00.000Z',
      receivedAt: '2026-09-22T10:00:00.000Z',
      source: 'native',
      sourceEventId: `render-evt-${seq}`,
      confidence: 'authoritative',
      classification: 'workspace_private',
      kind,
      payload,
    }
    Object.defineProperty(raw, 'kind', {
      configurable: true,
      enumerable: true,
      get() {
        reads.kind += 1
        return kind
      },
    })
    events.push(raw as unknown as RuntimeEvent)
  }
  let seq = 0
  for (let index = 0; index < count; index += 1) {
    seq += 1
    if (index > 0 && index % 40 === 0)
      push(seq, 'subagent.observed', {
        callId: `agent-${index}`,
        parentCallId: null,
        phase: 'started',
        name: 'reviewer',
      })
    else if (index % 3 === 0)
      push(seq, 'tool.progress', {
        callId: 'call-long',
        parentCallId: null,
        phase: 'progress',
        name: 'bash',
      })
    else
      push(seq, 'turn.assistant_delta', {
        text: `chunk ${index} `,
        messageId: 'reply-1',
        deltaIndex: index,
      })
  }
  seq += 1
  push(seq, 'approval.requested', {
    schemaVersion: 1,
    requestId: 'approval-open-1',
    prompt: 'Deploy to staging',
    effectDigest: digest('c'),
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
  })
  seq += 1
  push(seq, 'question.requested', {
    schemaVersion: 1,
    requestId: 'question-open-1',
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [
      {
        id: 'q',
        prompt: 'Which island?',
        required: true,
        kind: 'choice',
        multiple: false,
        options: [
          { id: 'a', label: 'One' },
          { id: 'b', label: 'Two' },
        ],
      },
    ],
  })
  return { events, reads }
}

test('an unchanged refresh leaves the turn events alone, and a finished turn still updates', async () => {
  const { events, reads } = makeEvents(300)
  const turn: ApiLeadTurnStatus = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-render',
    messageId: 'message-render',
    state: 'awaiting_input',
    availability: 'available',
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    executionId: `exe_${'0'.repeat(26)}`,
    attemptId: `att_${'0'.repeat(26)}`,
    selectionRef: `msel_${'a'.repeat(32)}`,
    selectionRevision: 1,
    childAllowance: { state: 'stated', maximumMicrounits: 5_000_000, maximumTokens: 200_000 },
  } as unknown as ApiLeadTurnStatus
  let current = turn
  const funding = {
    schemaVersion: 'model-funding-display/v1',
    workspaceId: 'w-render',
    executionId: turn.executionId,
    attemptId: turn.attemptId,
    selectionRef: turn.selectionRef,
    selectionRevision: 1,
    state: 'ready',
    provider: 'openai',
    providerModel: 'gpt-render',
    accountRef: 'account-render',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    fundingOwner: {
      ownerRef: 'payer-render',
      kind: 'provider_account',
      displayName: 'Render Payer',
      revision: 1,
    },
    authorityRevision: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  }
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: { ...current } }),
    getLeadTurnStatus: async () => ({ leadTurn: { ...current } }),
    getLeadTurnProgress: async () => ({
      leadTurn: { ...current },
      events: [],
      nextSequence: 0,
    }),
    getModelSelectionFunding: async () => ({ funding }),
    getLeadTurnChildren: async () => ({
      leadTurn: current,
      childObservations: {
        availability: 'available',
        children: [],
        totalChildren: 0,
        complete: true,
      },
    }),
    leadTurnEvents: () => ({
      events: async (afterSeq: number) => {
        const fresh = events.filter((entry) => Number(entry.seq) > afterSeq)
        return {
          events: fresh,
          nextSeq: events.length ? Number(events[events.length - 1]!.seq) : afterSeq,
          complete: false,
        }
      },
    }),
    localAgentPort: () => undefined,
    hasLocalAgent: () => false,
    hasMachineLeadTurns: () => false,
  }
  dispose = render(
    () => (
      <LeadTurnControls
        client={client as never}
        workspaceId="w-render"
        channelId="c-render"
        audienceEpoch={0}
        onTimelineChange={() => undefined}
      />
    ),
    document.body
  )
  await settle()
  // Let the transcript module and the first event page land.
  await new Promise((resolve) => setTimeout(resolve, 60))
  await settle()
  expect(document.body.textContent).toContain('Deploy to staging')
  expect(document.body.textContent).toContain('The agent has a question')
  const textBefore = document.body.textContent

  const refresh = [...document.querySelectorAll('button')].find((button) =>
    /refresh/iu.test(button.getAttribute('aria-label') ?? '')
  )!
  reads.kind = 0
  refresh.click()
  await settle()
  expect(document.body.textContent).toBe(textBefore)
  expect(reads.kind).toBe(0)

  current = {
    ...turn,
    state: 'completed',
    publishedMessageId: 'message-posted',
  }
  refresh.click()
  await settle()
  expect(document.body.textContent).toContain('Completed')
  expect(document.body.textContent).not.toContain('Deploy to staging')
  expect(document.body.textContent).not.toContain('The agent has a question')
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
