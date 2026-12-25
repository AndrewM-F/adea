// A question the lead asks in a conversation is answered there. A turn that handed no work off has
// no Task, so its conversation is the only place to answer it, signed in as on this computer alone.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { LeadTurnControls } = await import('../../src/lead-turn-controls')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const form = () => document.querySelector('[data-slot="questionnaire"]')

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const question = {
  schemaVersion: 1,
  eventId: 'lead-q',
  runtimeSessionId: 'pi-lead:d1',
  harnessRunId: 'd1',
  generation: 1,
  seq: '1',
  occurredAt: '2026-10-31T10:00:00.000Z',
  receivedAt: '2026-10-31T10:00:00.000Z',
  source: 'native',
  sourceEventId: 'pi-1',
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'question.requested',
  payload: {
    schemaVersion: 1,
    requestId: REQUEST,
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [{ id: 'branch', prompt: 'Which branch?', required: true, kind: 'text' }],
  },
}

for (const [where, local] of [
  ['a signed-in workspace', false],
  ['a workspace this computer serves', true],
] as const)
  test(`a question is answered in its conversation in ${where}`, async () => {
    const calls: unknown[] = []
    const leadTurn = {
      schemaVersion: 'adea-lead-turn/v1',
      intentId: 'i1',
      messageId: 'm1',
      state: 'awaiting_input',
      availability: 'available',
      dispatchId: 'd1',
    }
    const client = {
      hasLocalAgent: () => local,
      getChannelLeadTurn: async () => ({ leadTurn }),
      getLeadTurnStatus: async () => ({ leadTurn }),
      getLeadTurnProgress: async () => ({ leadTurn, events: [], nextSequence: 0 }),
      getLeadTurnChildren: async () => ({ children: [] }),
      leadTurnEvents: () => ({
        events: async () => ({ events: [question], nextSeq: 1, complete: true }),
      }),
      answerLeadQuestion: async (...args: unknown[]) => void calls.push(args),
    }
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <QueryClientProvider client={new QueryClient()}>
          <LeadTurnControls
            client={client as never}
            workspaceId="w"
            channelId="c"
            audienceEpoch={0}
            onTimelineChange={() => undefined}
          />
        </QueryClientProvider>
      ),
      root
    )
    await until(() => form()?.querySelector('textarea') != null, 'the question')
    const field = form()!.querySelector('textarea')!
    expect(field.disabled).toBe(false)
    field.value = 'main'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    const submit = [...form()!.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Submit answer')
    )!
    await until(() => !submit.disabled, 'the typed answer')
    submit.click()
    await until(() => calls.length === 1, 'the sent answer')
    expect(calls).toEqual([
      [
        'w',
        {
          dispatchId: 'd1',
          messageId: 'm1',
          requestId: REQUEST,
          answers: [{ questionId: 'branch', text: 'main' }],
          question: question.payload,
        },
      ],
    ])
  })
