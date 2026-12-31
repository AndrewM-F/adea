import { expect, test } from 'bun:test'
import type { ApiLeadChildAllowance, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { subagentProgress } from '../../src/agent-subtask-handoff'
import {
  fundingRefreshAt,
  leadChildAllowanceChip,
  leadPreparationCurrent,
  leadTurnFunding,
  payerWindowEnd,
} from '../../src/lead-turn-state'
import {
  fundingProjectionNow,
  formatTimeLeft,
  leadChildJobsObservedCount,
  leadTurnAllowanceChip,
  parseTimestampMs,
  payerDeadlines,
  preparationDeadlineMs,
  projectEarlierTurnEvents,
  projectLeadTurnEvents,
  sameProjectedFunding,
} from '../../src/lead-turn-controls-projection'
import { eventsBesideApprovals, eventsWithoutOpenQuestions } from '../../src/lead-turn-events'
import { openLeadApprovals, pendingLeadApprovals } from '../../src/pending-lead-approvals'
import type { ProjectedModelFunding } from '../../src/lead-model-state'

const event = (
  seq: number,
  kind: RuntimeEvent['kind'],
  payload: unknown,
  eventId = `evt-${seq}`
): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId,
    runtimeSessionId: '00000000-0000-4000-8000-000000000004',
    harnessRunId: '00000000-0000-4000-8000-000000000009',
    generation: 3,
    seq: String(seq),
    occurredAt: '2026-09-22T10:00:00.000Z',
    receivedAt: '2026-09-22T10:00:00.000Z',
    source: 'native',
    sourceEventId: eventId,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
  }) as unknown as RuntimeEvent

const digest = (letter: string) => `sha256:${letter.repeat(64)}`

function trickyEvents(): RuntimeEvent[] {
  const events: RuntimeEvent[] = [
    event(1, 'turn.assistant_delta', { text: 'a', messageId: 'reply', deltaIndex: 0 }),
    event(2, 'subagent.observed', { callId: 'agent-1', parentCallId: null, phase: 'started' }),
    event(3, 'approval.requested', {
      requestId: 'a-resolved-early',
      prompt: 'Already done',
      effectDigest: digest('a'),
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    }),
    event(4, 'approval.resolved', { requestId: 'a-resolved-early', decision: 'approved' }),
    event(5, 'question.requested', {
      requestId: 'q-open',
      eligibility: { eligible: true },
      questions: [{ id: 'q', prompt: 'Which?', kind: 'text', required: true }],
    }),
    event(6, 'question.resolved', { requestId: 'q-closed' }),
    event(7, 'question.requested', {
      requestId: 'q-closed',
      eligibility: { eligible: true },
      questions: [{ id: 'q', prompt: 'Closed?', kind: 'text', required: true }],
    }),
    event(8, 'approval.requested', {
      requestId: 'a-pending',
      prompt: 'Deploy to staging',
      effectDigest: digest('b'),
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
      recommendation: { decision: 'allow', reason: 'Safe change.' },
      standingRule: {
        tool: 'bash',
        action: 'bash',
        scope: 'git status',
        label: 'Run git status',
        short: 'git status',
      },
    }),
    // A duplicate request keeps the first object and does not become a second pending approval.
    event(9, 'approval.requested', {
      requestId: 'a-pending',
      prompt: 'Deploy again',
      effectDigest: digest('b'),
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    }),
    event(10, 'approval.requested', {
      requestId: 'a-ineligible',
      prompt: 'Read only',
      effectDigest: digest('c'),
      eligibility: { eligible: false, command: 'pi-durable.lead.approval-answer' },
    }),
    event(11, 'approval.requested', {
      requestId: 'a-bad-digest',
      prompt: 'Bad digest',
      effectDigest: 'sha256:nope',
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    }),
    event(12, 'approval.requested', { requestId: 42, prompt: 'Bad payload' }),
    event(13, 'approval.expired', { requestId: 'a-expired' }),
    event(14, 'approval.requested', {
      requestId: 'a-expired',
      prompt: 'Expired later',
      effectDigest: digest('d'),
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    }),
    event(15, 'tool.progress', { callId: 'call-1', phase: 'progress' }),
    event(16, 'question.expired', { requestId: 'q-expired' }),
    event(17, 'question.requested', {
      requestId: 'q-expired',
      eligibility: { eligible: false },
      questions: [{ id: 'q', prompt: 'Went stale?', kind: 'text', required: true }],
    }),
    event(18, 'question.requested', { prompt: 'Malformed request' }),
    event(19, 'subagent.observed', { callId: 'agent-1', parentCallId: null, phase: 'completed' }),
    event(20, 'turn.assistant_message', { text: 'done', messageId: 'reply' }),
  ]
  return events
}

function referenceAskedKey(events: readonly RuntimeEvent[]): string | undefined {
  const last = events.findLast((entry) => entry.kind.startsWith('question.'))
  const question = last?.kind === 'question.requested' ? last.eventId : ''
  const approval = pendingLeadApprovals(events).at(-1)?.approvalId ?? ''
  return question || approval ? `${question} ${approval}` : undefined
}

function referenceProjection(
  events: readonly RuntimeEvent[],
  waiting: boolean,
  ended: boolean
): {
  approvals: ReturnType<typeof openLeadApprovals>
  transcriptEvents: readonly RuntimeEvent[]
} {
  const approvals = openLeadApprovals(waiting ? 'awaiting_input' : 'running', events)
  const beside = eventsBesideApprovals(events, approvals, waiting, ended)
  return {
    approvals,
    transcriptEvents: ended ? eventsWithoutOpenQuestions(beside) : beside,
  }
}

const referenceTimeLeft = (now: number, value: string | undefined) => {
  const ends = [Date.parse(value ?? '')].filter(Number.isFinite)
  if (!ends.length) return undefined
  const ms = Math.min(...ends) - now
  if (ms <= 0) return undefined
  const minutes = Math.ceil(ms / 60_000)
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m left` : `${minutes}m left`
}

function expectSameEvents(actual: readonly RuntimeEvent[], expected: readonly RuntimeEvent[]) {
  expect(actual.length).toBe(expected.length)
  for (let index = 0; index < expected.length; index += 1)
    expect(actual[index]).toBe(expected[index])
}

test('lead turn event projection matches the reference projections and keeps approval identity', () => {
  const events = trickyEvents()
  const variants = [
    events,
    events.slice(0, 8),
    events.slice(0, 6).toReversed(),
    events.filter((entry) => entry.kind === 'turn.assistant_delta'),
    [...events, ...events.slice(2, 5)],
  ]
  for (const list of variants) {
    for (const waiting of [false, true]) {
      for (const ended of [false, true]) {
        const reference = referenceProjection(list, waiting, ended)
        const actual = projectLeadTurnEvents(list, waiting, ended)
        expect(actual.askedKey).toBe(referenceAskedKey(list))
        expect(actual.subagentObserved).toBe(
          list.filter((entry) => entry.kind === 'subagent.observed').length
        )
        expect(actual.transcriptEvents).toEqual(reference.transcriptEvents)
        expectSameEvents(actual.transcriptEvents, reference.transcriptEvents)
        if (waiting) {
          expect(actual.approvals).toEqual(reference.approvals)
          const again = projectLeadTurnEvents(list, waiting, ended)
          for (let index = 0; index < actual.approvals.length; index += 1)
            expect(again.approvals[index]).toBe(actual.approvals[index])
        } else {
          expect(actual.approvals).toEqual([])
        }
      }
    }
  }
  expect(projectLeadTurnEvents([], false, false)).toEqual({
    askedKey: undefined,
    approvals: [],
    transcriptEvents: [],
    subagentObserved: 0,
  })
})

test('the asked key preserves question and approval formatting and precedence', () => {
  const question = event(1, 'question.requested', { requestId: 'q' }, 'question-1')
  const approval = event(2, 'approval.requested', {
    requestId: 'a',
    prompt: 'p',
    effectDigest: digest('a'),
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
  })
  const resolvedQuestion = event(3, 'question.resolved', { requestId: 'q' }, 'resolved-q')
  const cases = [
    [question],
    [approval],
    [question, approval],
    [approval, resolvedQuestion],
    [question, resolvedQuestion],
  ] as const
  for (const list of cases)
    expect(projectLeadTurnEvents(list, false, false).askedKey).toBe(referenceAskedKey(list))
})

test('earlier-turn projection matches the waiting approvals and question list', () => {
  const events = trickyEvents()
  const refApprovals = openLeadApprovals('awaiting_input', events)
  const projected = projectEarlierTurnEvents(events, true)
  expect(projected.approvals).toEqual(refApprovals)
  expectSameEvents(
    projected.questions,
    events.filter((entry) => entry.kind.startsWith('question.'))
  )
  const none = projectEarlierTurnEvents(events, false)
  expect(none.approvals).toEqual([])
  expect(none.questions).toEqual([])
  // Re-reading the same events keeps each approval's object, so its card stays put.
  const again = projectEarlierTurnEvents(events, true)
  for (let index = 0; index < projected.approvals.length; index += 1)
    expect(again.approvals[index]).toBe(projected.approvals[index])
})

test('projection scans stay within one pass, or two when the transcript filters', () => {
  let kindReads = 0
  const countingEvent = (
    seq: number,
    kind: RuntimeEvent['kind'],
    payload: unknown
  ): RuntimeEvent => {
    const raw = event(seq, kind, payload)
    const actual = raw.kind
    Object.defineProperty(raw, 'kind', {
      configurable: true,
      get() {
        kindReads += 1
        return actual
      },
    })
    return raw
  }
  const plain: RuntimeEvent[] = []
  for (let index = 0; index < 400; index += 1)
    plain.push(
      index % 25 === 0
        ? countingEvent(index + 1, 'subagent.observed', {
            callId: `agent-${index}`,
            phase: 'started',
          })
        : countingEvent(index + 1, 'turn.assistant_delta', {
            text: 'chunk',
            deltaIndex: index,
          })
    )
  kindReads = 0
  const plainProjection = projectLeadTurnEvents(plain, false, false)
  expect(plainProjection.subagentObserved).toBe(16)
  expect(kindReads).toBeLessThanOrEqual(plain.length)

  const withApprovals = [...plain]
  withApprovals.push(
    countingEvent(401, 'approval.requested', {
      requestId: 'approval-1',
      prompt: 'Apply?',
      effectDigest: digest('a'),
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    }),
    countingEvent(402, 'approval.resolved', { requestId: 'approval-1' })
  )
  kindReads = 0
  const filtered = projectLeadTurnEvents(withApprovals, true, false)
  expect(filtered.approvals).toHaveLength(0)
  expect(kindReads).toBeLessThanOrEqual(2 * withApprovals.length)

  kindReads = 0
  const earlier = projectEarlierTurnEvents(withApprovals, true)
  expect(earlier.questions).toEqual([])
  expect(kindReads).toBeLessThanOrEqual(withApprovals.length)

  kindReads = 0
  projectEarlierTurnEvents(withApprovals, false)
  expect(kindReads).toBe(0)
})

test('preparation deadline parses once and matches leadPreparationCurrent', () => {
  const ref = `prep_${'a'.repeat(32)}`
  const cases: { ref?: string; expiry?: string }[] = [
    { ref, expiry: '2026-10-08T10:30:00Z' },
    { ref, expiry: '2026-10-08T10:30:00.123Z' },
    { ref, expiry: '2026-10-08T10:30:00.12Z' },
    { ref, expiry: '2026-10-08T10:30:00.1Z' },
    { ref, expiry: '2026-10-08T10:30:00.1234Z' },
    { ref, expiry: '2026-02-30T10:30:00Z' },
    { ref, expiry: 'not-a-date' },
    { ref: 'prep_short', expiry: '2026-10-08T10:30:00Z' },
    { ref: `prep_${'A'.repeat(32)}`, expiry: '2026-10-08T10:30:00Z' },
    { expiry: '2026-10-08T10:30:00Z' },
    { ref },
    {},
  ]
  const nows = [
    Date.parse('2026-10-08T10:00:00Z'),
    Date.parse('2026-10-08T10:30:00Z') - 1,
    Date.parse('2026-10-08T10:30:00Z'),
    Date.parse('2026-10-08T10:30:01Z'),
  ]
  for (const item of cases) {
    const turn = {
      preparationRef: item.ref,
      preparationExpiresAt: item.expiry,
    } as ApiLeadTurnStatus
    const deadline = preparationDeadlineMs(item.ref, item.expiry)
    for (const now of nows)
      expect(deadline !== undefined && deadline > now).toBe(leadPreparationCurrent(turn, now))
  }
})

test('payer deadlines and time left match the reference formatting', () => {
  const pairs: [string | undefined, string | undefined][] = [
    ['2026-10-08T10:30:00Z', '2026-10-08T11:00:00Z'],
    ['2026-10-08T10:30:00Z', '2026-10-08T10:20:00Z'],
    ['2026-10-08T10:30:00Z', undefined],
    ['not-a-date', '2026-10-08T11:00:00Z'],
    ['not-a-date', undefined],
    [undefined, '2026-10-08T11:00:00Z'],
    [undefined, undefined],
    ['', '2026-10-08T11:00:00Z'],
    ['2026-10-08T10:30:00Z', ''],
  ]
  for (const [prep, fund] of pairs) {
    const turn = { preparationExpiresAt: prep } as ApiLeadTurnStatus
    const funding = fund === undefined ? null : { expiresAt: fund }
    const end = Date.parse(payerWindowEnd(turn, funding) ?? '')
    const refresh = fundingRefreshAt(turn, funding)
    const actual = payerDeadlines(prep, fund)
    if (Number.isNaN(end)) expect(Number.isNaN(actual.endMs)).toBe(true)
    else expect(actual.endMs).toBe(end)
    expect(actual.refreshMs).toBe(refresh)
  }
  const now = Date.parse('2026-10-08T10:00:00Z')
  for (const value of [
    '2026-10-08T10:00:00Z',
    '2026-10-08T10:00:01Z',
    '2026-10-08T10:00:59Z',
    '2026-10-08T10:01:00Z',
    '2026-10-08T10:42:00Z',
    '2026-10-08T11:00:00Z',
    '2026-10-08T12:30:00Z',
    'not-a-date',
    undefined,
  ])
    expect(formatTimeLeft(now, parseTimestampMs(value))).toBe(referenceTimeLeft(now, value))
})

test('child allowance chip matches the formatter and repeated calls are cached', () => {
  const allowances: (ApiLeadChildAllowance | undefined)[] = [
    undefined,
    { state: 'not_stated' } as ApiLeadChildAllowance,
    { state: 'stated', maximumMicrounits: 5_000_000, maximumTokens: 200_000 },
    { state: 'stated', maximumMicrounits: 1_000_000, maximumTokens: 1 },
    { state: 'stated', maximumMicrounits: 999_000_000, maximumTokens: 12_345 },
    { state: 'stated', maximumMicrounits: 100_000 * 1_000_000, maximumTokens: 5 },
  ]
  for (const allowance of allowances) {
    const chip = leadTurnAllowanceChip(allowance)
    expect(chip).toBe(leadChildAllowanceChip(allowance))
    expect(leadTurnAllowanceChip(allowance)).toBe(chip)
  }
})

test('child jobs observed count matches subagentProgress over the events', () => {
  const events = trickyEvents()
  const count = projectLeadTurnEvents(events, false, false).subagentObserved
  for (const state of ['running', 'awaiting_input', undefined])
    for (const cursor of [0, 3, 99])
      expect(leadChildJobsObservedCount(state, cursor, count)).toBe(
        `${state ?? ''}:${cursor}:${subagentProgress(events)}`
      )
})

test('funding projection clock gives the same payer view as the real clock', () => {
  const scope = {
    workspaceId: 'w-projection',
    executionId: `exe_${'0'.repeat(26)}`,
    attemptId: `att_${'0'.repeat(26)}`,
    selectionRef: `msel_${'a'.repeat(32)}`,
    selectionRevision: 1,
  }
  const readyFunding = (expiresAt: string): ProjectedModelFunding => ({
    schemaVersion: 'model-funding-display/v1',
    ...scope,
    state: 'ready',
    provider: 'openai',
    providerModel: 'gpt-test',
    accountRef: 'account',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    fundingOwner: {
      ownerRef: 'payer',
      kind: 'provider_account',
      displayName: 'Payer',
      revision: 1,
    },
    authorityRevision: 1,
    expiresAt,
  })
  const blockedFunding: ProjectedModelFunding = {
    state: 'blocked',
    reasonCode: 'READINESS_UNAVAILABLE',
    remedy: { action: 'manage_credentials', message: 'Unavailable.' },
  }
  const baseTurn = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-1',
    messageId: 'message-1',
    availability: 'available',
    ...scope,
    dispatchId: `dispatch_${'a'.repeat(32)}`,
  } as ApiLeadTurnStatus
  const prepRef = `prep_${'a'.repeat(32)}`
  const turns: ApiLeadTurnStatus[] = [
    { ...baseTurn, state: 'running' },
    { ...baseTurn, state: 'blocked', dispatchId: undefined },
    { ...baseTurn, state: 'completed', dispatchId: undefined },
    {
      ...baseTurn,
      state: 'prepared',
      dispatchId: undefined,
      preparationRef: prepRef,
      preparationExpiresAt: '2026-10-08T10:30:00Z',
    },
    {
      ...baseTurn,
      state: 'prepared',
      dispatchId: undefined,
      preparationRef: prepRef,
      preparationExpiresAt: '2026-10-08T10:00:00Z',
    },
    {
      ...baseTurn,
      state: 'prepared',
      dispatchId: undefined,
      preparationRef: 'bad-ref',
      preparationExpiresAt: '2026-10-08T10:30:00Z',
    },
  ]
  const fundings: (ProjectedModelFunding | null)[] = [
    readyFunding('2026-10-08T11:00:00Z'),
    readyFunding('2026-10-08T10:15:00Z'),
    readyFunding('2026-10-08T10:30:00Z'),
    readyFunding('not-a-date'),
    blockedFunding,
    null,
  ]
  const nows = [
    Date.parse('2026-10-08T00:00:00Z'),
    Date.parse('2026-10-08T10:14:59.999Z'),
    Date.parse('2026-10-08T10:15:00Z'),
    Date.parse('2026-10-08T10:29:59.999Z'),
    Date.parse('2026-10-08T10:30:00Z'),
    Date.parse('2026-10-08T10:30:00.001Z'),
    Date.parse('2026-10-08T11:00:00Z'),
    Date.parse('2026-10-08T11:00:00.001Z'),
  ]
  for (const turn of turns)
    for (const funding of fundings) {
      const preparationExpiresMs = preparationDeadlineMs(
        turn.preparationRef,
        turn.preparationExpiresAt
      )
      const fundingExpiresMs =
        funding?.state === 'ready' ? parseTimestampMs(funding.expiresAt) : undefined
      const fundingBlocked = funding?.state === 'blocked'
      for (const now of nows) {
        const preparationCurrent = leadPreparationCurrent(turn, now)
        const fundingExpired =
          fundingExpiresMs !== undefined &&
          Number.isFinite(fundingExpiresMs) &&
          fundingExpiresMs <= now
        const rep = fundingProjectionNow({
          turnState: turn.state,
          preparationCurrent,
          preparationExpiresMs,
          fundingExpiresMs:
            fundingExpiresMs !== undefined && Number.isFinite(fundingExpiresMs)
              ? fundingExpiresMs
              : undefined,
          fundingExpired,
          fundingBlocked,
        })
        expect(Number.isFinite(rep) && rep >= 0).toBe(true)
        for (const loading of [false, true])
          for (const busy of [false, true])
            for (const payerUnread of [false, true]) {
              const input = {
                workspaceId: scope.workspaceId,
                turn,
                funding,
                loading,
                busy,
                payerUnread,
              }
              const expected = leadTurnFunding({ ...input, now })
              const actual = leadTurnFunding({ ...input, now: rep })
              expect(sameProjectedFunding(expected, actual)).toBe(true)
              if (expected && actual) {
                expect(actual.state).toBe(expected.state)
              }
            }
      }
    }
})
