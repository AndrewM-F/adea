// The lead-turn transcript draws a durable lead turn's RuntimeEvent stream with Dev's
// chat model and transcript, loading them on demand. The stream here has the shape the
// lead-turn events contract pins: `pi-lead:<dispatchId>` at generation 1, native events.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { clearRecordedToasts, recordedTitles } from './toast-recorder'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
// Solid 2 applies writes on its next flush; a person's input and their next click are separate
// tasks, so the tests flush between them.
const { flush: applyWrites } = await import('solid-js')
const { answerLeadTurnQuestion, LeadTurnTranscript } =
  await import('../../src/lead-turn-transcript')
const { fixtureEvent } = await import('../../../dev-view/src/chat/visual-fixture-data')
const { DEFAULT_CHAT_PREFERENCES, setChatPreferences } =
  await import('@adea-ai/dev-view/chat-preferences')

type Props = Parameters<typeof LeadTurnTranscript>[0]

const DISPATCH = 'dispatch_33333333333333333333333333333333'

function lead(
  seq: string,
  kind: RuntimeEvent['kind'],
  payload: Record<string, unknown>,
  classification: RuntimeEvent['classification'] = 'workspace_metadata'
): RuntimeEvent {
  return {
    ...fixtureEvent(seq, kind, payload, `lead-${seq}`),
    runtimeSessionId: `pi-lead:${DISPATCH}`,
    generation: 1,
    classification,
  }
}

const call = (seq: string, kind: RuntimeEvent['kind'], payload: Record<string, unknown>) =>
  lead(
    seq,
    kind,
    { schemaVersion: 1, permissionEligibility: 'unknown', ...payload },
    'workspace_private'
  )

const usage = (seq: string, extra: Record<string, unknown>) =>
  lead(seq, 'usage.observed', {
    schemaVersion: 1,
    model: { providerId: 'anthropic', modelId: 'lead-model' },
    generation: 1,
    context: { used: 42_000, total: 200_000 },
    ...extra,
  })

const delta = (seq: string, text: string, deltaIndex: number) =>
  lead(seq, 'turn.assistant_delta', { text, messageId: 'lead-reply', deltaIndex })

const replyEvents: readonly RuntimeEvent[] = [
  delta('1', 'The plan ', 0),
  delta('2', 'is ready.', 1),
  lead('3', 'turn.result', { messageId: 'lead-reply', summary: 'Done.' }),
]

const delegateEvents: readonly RuntimeEvent[] = [
  call('1', 'tool.started', {
    callId: 'delegate-1',
    parentCallId: null,
    phase: 'started',
    name: 'delegate',
  }),
  call('2', 'tool.started', {
    callId: 'child-read-1',
    parentCallId: 'delegate-1',
    phase: 'started',
    name: 'read_file',
  }),
  call('3', 'subagent.observed', {
    callId: 'child-agent-1',
    parentCallId: 'delegate-1',
    phase: 'started',
    name: 'researcher',
  }),
  call('4', 'tool.completed', {
    callId: 'child-read-1',
    parentCallId: 'delegate-1',
    phase: 'completed',
  }),
  call('5', 'tool.completed', { callId: 'delegate-1', parentCallId: null, phase: 'completed' }),
  usage('6', { cost: { amount: '0.0123', currency: 'USD' } }),
  lead('7', 'turn.result', { summary: 'Delegated.' }),
]

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  setChatPreferences(DEFAULT_CHAT_PREFERENCES)
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(props: Props): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <LeadTurnTranscript {...props} />, host)
  return host
}

/** The transcript module loads on demand; wait for it to draw. */
async function drawn(host: HTMLElement): Promise<HTMLElement> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const transcript = host.querySelector<HTMLElement>('[data-lead-turn-transcript]')
    if (transcript) return transcript
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('the lead turn transcript never drew')
}

const working = (host: HTMLElement) =>
  [...host.querySelectorAll('[data-slot="trace-line"]')].some((line) =>
    line.textContent?.includes('Working')
  )

describe('LeadTurnTranscript', () => {
  test('a loading turn shows a skeleton and does not draw a transcript', () => {
    const host = mount({ events: [], state: 'loading' })
    expect(host.querySelector('[aria-busy="true"]')?.getAttribute('aria-label')).toBe(
      'Loading turn progress'
    )
    expect(host.querySelector('[data-lead-turn-transcript]')).toBeNull()
  })

  test('an unavailable turn says so in plain words', () => {
    const host = mount({ events: replyEvents, state: 'unavailable' })
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Live progress isn't available for this turn."
    )
    expect(host.querySelector('[data-lead-turn-transcript]')).toBeNull()
  })

  test('deltas and the turn result make one text block, with no working line once complete', async () => {
    const host = mount({ events: replyEvents, state: 'complete' })
    const transcript = await drawn(host)
    const texts = transcript.querySelectorAll('[data-entry-id][data-source]')
    expect(texts).toHaveLength(1)
    expect(texts[0]!.textContent).toContain('The plan is ready.')
    expect(working(host)).toBe(false)
    expect(transcript.querySelector('[data-lead-turn-usage]')).toBeNull()
  })

  test('a live turn draws the working line, even before its first event', async () => {
    const host = mount({ events: replyEvents.slice(0, 1), state: 'live' })
    await drawn(host)
    expect(working(host)).toBe(true)
    dispose?.()
    document.body.innerHTML = ''
    const empty = mount({ events: [], state: 'live' })
    await drawn(empty)
    expect(working(empty)).toBe(true)
  })

  test('in place under its message, the answer shows only when no message will', async () => {
    const host = mount({ events: replyEvents, state: 'complete', inline: true })
    expect((await drawn(host)).textContent).not.toContain('The plan is ready.')
    dispose?.()
    const stopped = mount({
      events: replyEvents.slice(0, 2),
      state: 'complete',
      inline: true,
      showAnswer: true,
    })
    expect((await drawn(stopped)).textContent).toContain('The plan is ready.')
  })

  test('at the Agent view default, the finished turn folds its calls into one line', async () => {
    const host = mount({ events: delegateEvents, state: 'complete' })
    const transcript = await drawn(host)
    const fold = transcript.querySelector('[data-turn-fold]')
    expect(fold?.textContent).toContain('Worked')
    expect(transcript.querySelector('[data-entry-id="lead-1"]')).toBeNull()
    expect(transcript.querySelector('[data-lead-turn-usage]')).not.toBeNull()
  })

  test('a delegate call nests its child tool and subagent, and the usage row shows', async () => {
    setChatPreferences({ agentDetail: 'detailed' })
    const host = mount({ events: delegateEvents, state: 'complete' })
    const transcript = await drawn(host)
    const delegate = transcript.querySelector('[data-entry-id="lead-1"]')!
    expect(delegate.getAttribute('data-kind')).toBe('tool.completed')
    // The delegate's line opens to show the calls it parented.
    delegate.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
    applyWrites()
    expect(delegate.querySelector('[data-entry-id="lead-2"]')?.getAttribute('data-kind')).toBe(
      'tool.completed'
    )
    expect(delegate.querySelector('[data-entry-id="lead-3"]')?.getAttribute('data-kind')).toBe(
      'subagent.observed'
    )
    const row = transcript.querySelector('[data-lead-turn-usage]')!
    expect(row.querySelector('[data-usage-model]')?.getAttribute('data-usage-model')).toBe(
      'lead-model'
    )
    expect(row.querySelector('[data-usage-cost]')?.textContent).toBe('Cost $0.01')
    // The producer's exact decimal text stays in the title.
    expect(row.querySelector('[data-usage-cost]')?.getAttribute('title')).toBe('0.0123 USD')
  })

  test('a usage figure the producer did not report stays absent', async () => {
    const host = mount({ events: [...replyEvents, usage('4', {})], state: 'complete' })
    const row = (await drawn(host)).querySelector('[data-lead-turn-usage]')!
    expect(row.querySelector('[data-usage-model]')).not.toBeNull()
    expect(row.querySelector('[data-usage-cost]')).toBeNull()
  })

  test('an approval is pending with its controls closed', async () => {
    const host = mount({
      events: [
        lead('1', 'approval.requested', {
          name: 'Push the branch',
          text: 'The lead wants to push the reviewed branch.',
        }),
      ],
      state: 'live',
    })
    const transcript = await drawn(host)
    const approval = transcript.querySelector('[data-slot="confirmation"]')!
    expect(approval.getAttribute('data-state')).toBe('requested')
    const buttons = [...approval.querySelectorAll('button')]
    expect(buttons.map((button) => button.textContent)).toEqual(['Deny', 'Approve'])
    expect(buttons.every((button) => button.getAttribute('aria-disabled') === 'true')).toBe(true)
    expect(approval.querySelector('[role="status"]')?.textContent).toContain(
      'Approval response unavailable'
    )
  })
})

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const ELIGIBLE = { eligible: true, command: 'pi-durable.lead.question-answer' } as const

const question = (
  questions: readonly Record<string, unknown>[],
  eligibility: Record<string, unknown> = ELIGIBLE
) =>
  lead(
    '1',
    'question.requested',
    { schemaVersion: 1, requestId: REQUEST, eligibility, questions },
    'workspace_private'
  )

const textQuestion = (required = true) =>
  question([{ id: 'branch', prompt: 'Which branch should I push?', required, kind: 'text' }])

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function type(host: HTMLElement, text: string) {
  const field = host.querySelector<HTMLTextAreaElement>('[data-slot="questionnaire"] textarea')!
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
  applyWrites()
}

const submitButton = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>('[data-slot="questionnaire"] button')].find(
    (button) => button.textContent?.includes('Submit answer')
  )!

describe('LeadTurnTranscript questions', () => {
  test('an answerable question sends its answers with the question they answer', async () => {
    const calls: unknown[][] = []
    const event = textQuestion()
    const host = mount({
      events: [event],
      state: 'live',
      onAnswerQuestion: async (...args) => {
        calls.push(args)
      },
    })
    await drawn(host)
    type(host, '  main  ')
    submitButton(host).click()
    await flush()
    expect(calls).toEqual([
      [REQUEST, [{ questionId: 'branch', text: 'main' }], event.payload, event],
    ])
    // Sent, the form stays closed until the stream settles the question.
    expect(submitButton(host).disabled).toBe(true)
    expect(host.querySelector('[data-slot="questionnaire"] [role="status"]')?.textContent).toBe(
      'Answer sent. Waiting for the agent.'
    )
  })

  test('a text answer over the host limit is held back with a reason', async () => {
    const calls: unknown[][] = []
    const host = mount({
      events: [textQuestion()],
      state: 'live',
      onAnswerQuestion: async (...args) => {
        calls.push(args)
      },
    })
    await drawn(host)
    type(host, 'x'.repeat(16_385))
    clearRecordedToasts()
    submitButton(host).click()
    await flush()
    expect(calls).toEqual([])
    expect(recordedTitles()).toContain('Shorten your answer to 16,384 characters or fewer.')
    type(host, 'x'.repeat(16_384))
    submitButton(host).click()
    await flush()
    expect(calls).toHaveLength(1)
  })

  test('a choice question answers by option id, and an optional one left empty is skipped', async () => {
    const calls: unknown[][] = []
    const host = mount({
      events: [
        question([
          {
            id: 'scope',
            prompt: 'Which packages?',
            required: true,
            kind: 'choice',
            multiple: true,
            options: [
              { id: 'ui', label: 'UI' },
              { id: 'api', label: 'API' },
            ],
          },
          { id: 'note', prompt: 'Anything else?', required: false, kind: 'text' },
        ]),
      ],
      state: 'live',
      onAnswerQuestion: async (...args) => {
        calls.push(args)
      },
    })
    await drawn(host)
    const boxes = host.querySelectorAll<HTMLInputElement>(
      '[data-slot="questionnaire"] input[type="checkbox"]'
    )
    expect(boxes).toHaveLength(2)
    boxes[1]!.click()
    await flush()
    const next = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Next'
    )!
    next.click()
    await flush()
    submitButton(host).click()
    await flush()
    expect(calls[0]?.[1]).toEqual([
      { questionId: 'scope', optionIds: ['api'] },
      { questionId: 'note', skipped: true },
    ])
  })

  test('a question its host did not mark answerable stays read-only and says why', async () => {
    let called = false
    const host = mount({
      events: [
        question([{ id: 'q', prompt: 'Which branch?', required: true, kind: 'text' }], {
          eligible: false,
          reason: 'response_unavailable',
        }),
      ],
      state: 'live',
      onAnswerQuestion: async () => {
        called = true
      },
    })
    await drawn(host)
    const form = host.querySelector('[data-slot="questionnaire"]')!
    expect(form.querySelector('textarea')!.disabled).toBe(true)
    expect(submitButton(host).disabled).toBe(true)
    expect(form.querySelector('[role="status"]')?.textContent).toBe(
      "This question can't be answered here."
    )
    submitButton(host).click()
    await flush()
    expect(called).toBe(false)
  })

  test('without a handler an answerable question stays closed', async () => {
    const host = mount({ events: [textQuestion()], state: 'live' })
    await drawn(host)
    expect(submitButton(host).disabled).toBe(true)
  })

  test('a second submit while one is sending sends nothing, and a refusal shows its words', async () => {
    let release: ((error: Error) => void) | undefined
    let calls = 0
    const host = mount({
      events: [textQuestion()],
      state: 'live',
      onAnswerQuestion: () => {
        calls += 1
        return new Promise<void>((_, reject) => (release = reject))
      },
    })
    await drawn(host)
    type(host, 'main')
    submitButton(host).click()
    submitButton(host).click()
    await flush()
    expect(submitButton(host).disabled).toBe(true)
    submitButton(host).click()
    await flush()
    expect(calls).toBe(1)
    clearRecordedToasts()
    release?.(new Error('Check your answer and try again.'))
    await flush()
    expect(recordedTitles()).toContain('Check your answer and try again.')
    // A refusal reopens the form for another try.
    expect(submitButton(host).disabled).toBe(false)
  })
})

test("Dev's chat stays off Agent view's static graph", () => {
  const source = join(import.meta.dir, '../../src')
  const valueImports = readdirSync(source)
    .filter((name) => /\.tsx?$/.test(name))
    .filter((name) =>
      /^import (?!type\b)[^;']*?from '@adea-ai\/dev-view\/chat(?:\/lead-turn-transcript)?'/m.test(
        readFileSync(join(source, name), 'utf8')
      )
    )
  expect(valueImports).toEqual([])
  expect(readFileSync(join(source, 'lead-turn-transcript.tsx'), 'utf8')).toContain(
    "import('@adea-ai/dev-view/chat/lead-turn-transcript')"
  )
})

test.each([
  ['PI_QUESTION_NOT_PENDING', 'This question was already answered or closed.'],
  ['PI_LEAD_DEADLINE_EXPIRED', 'This turn ran out of time before it could take your answer.'],
  ['toString', 'Your answer could not be sent. Try again.'],
])('this computer’s own host refuses an answer with the code alone: %s', async (code, words) => {
  const answer = answerLeadTurnQuestion(
    {
      // The desktop bridge keeps an error's message and nothing else.
      answerLeadQuestion: async () => {
        throw new Error(code)
      },
    },
    'w1',
    { dispatchId: DISPATCH, messageId: 'message-1' },
    REQUEST,
    [{ questionId: 'branch', text: 'main' }],
    textQuestion().payload as never
  )
  await expect(answer).rejects.toThrow(words)
})
