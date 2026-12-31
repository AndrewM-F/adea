import { expect, spyOn, test } from 'bun:test'
import { createEffect, createMemo, createRoot, createSignal, flush } from 'solid-js'
import type { ApiLeadTurnProgress, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { ApiModelFundingView } from '@adea-ai/api-client/model-connections'

import { projectModelFunding, type ProjectedModelFunding } from '../../src/lead-model-state'
import {
  createLeadTurnViewController,
  fundingRefreshAt,
  leadPreparationCurrent,
  leadTurnAnswerOwed,
  leadTurnFunding,
  leadTurnProviderUnreachable,
  payerWindowEnd,
  type LeadTurnPort,
  type LeadTurnScope,
} from '../../src/lead-turn-state'

const BASE_NOW = Date.parse('2026-10-08T10:00:00Z')
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out'])
const FOLLOWED = new Set([
  'dispatch_pending',
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'unknown',
])

const admitted = (patch: Partial<ApiLeadTurnStatus> = {}): ApiLeadTurnStatus => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'a0000000-0000-4000-8000-000000000001',
  messageId: 'b0000000-0000-4000-8000-000000000001',
  state: 'prepared',
  availability: 'available',
  executionId: `exe_${'0'.repeat(26)}`,
  attemptId: `att_${'0'.repeat(26)}`,
  selectionRef: `msel_${'a'.repeat(32)}`,
  selectionRevision: 1,
  preparationRef: `prep_${'c'.repeat(32)}`,
  preparationExpiresAt: '2026-10-08T10:30:00Z',
  ...patch,
})

const funded = (patch: Partial<ApiModelFundingView> = {}): ApiModelFundingView => ({
  schemaVersion: 'model-funding-display/v1',
  workspaceId: 'workspace',
  executionId: admitted().executionId!,
  attemptId: admitted().attemptId!,
  selectionRef: admitted().selectionRef!,
  selectionRevision: 1,
  state: 'ready',
  provider: 'provider',
  providerModel: 'model',
  accountRef: 'account',
  authKind: 'api_key',
  fundingSource: 'byo_api',
  fundingOwner: {
    ownerRef: 'payer',
    kind: 'provider_account',
    displayName: 'Recorded payer',
    revision: 1,
  },
  authorityRevision: 1,
  expiresAt: '2026-10-08T11:00:00Z',
  ...patch,
})

type Loose = Record<string, unknown>

function referencePreparationCurrent(turn: Loose | null, now: number): boolean {
  const expiry = turn?.preparationExpiresAt as string | undefined
  if (
    !/^prep_[a-f0-9]{32}$/.test((turn?.preparationRef as string | undefined) ?? '') ||
    !expiry ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(expiry)
  )
    return false
  const parsed = Date.parse(expiry)
  return (
    Number.isFinite(parsed) &&
    parsed > now &&
    new Date(parsed).toISOString().slice(0, 19) === expiry.slice(0, 19)
  )
}

function referenceBinding(turn: Loose | null) {
  if (
    !turn?.executionId ||
    !turn.attemptId ||
    !turn.selectionRef ||
    turn.selectionRevision === undefined
  )
    return undefined
  return {
    executionId: turn.executionId as string,
    attemptId: turn.attemptId as string,
    selectionRef: turn.selectionRef as string,
    selectionRevision: turn.selectionRevision as number,
  }
}

function referenceWithheld(events: readonly ApiLeadTurnProgress[], held: boolean): boolean {
  let unreachable = held
  for (const event of events)
    if (event.type === 'status' && event.state)
      unreachable = event.state === 'unknown' && event.causeCode === 'provider_error'
  return unreachable
}

function referenceTurnFunding(input: {
  workspaceId: string
  turn: Loose | null
  funding: unknown
  loading: boolean
  busy: boolean
  payerUnread?: boolean
  now: number
}) {
  const { turn } = input
  if (!turn || TERMINAL.has(turn.state as string)) return null
  const binding = referenceBinding(turn)
  if (!binding) return null
  const preparationCurrent =
    turn.state !== 'prepared' || referencePreparationCurrent(turn, input.now)
  if (!preparationCurrent) return null
  const view = input.funding as Loose | null | undefined
  const funding =
    view?.state === 'blocked'
      ? view
      : projectModelFunding(
          input.funding,
          { workspaceId: input.workspaceId, ...binding } as never,
          {
            current:
              FOLLOWED.has((turn.state as string | undefined) ?? '') ||
              (!input.loading && !input.busy),
            now: input.now,
          }
        )
  if (
    (FOLLOWED.has((turn.state as string | undefined) ?? '') ||
      input.loading ||
      input.busy ||
      input.payerUnread) &&
    funding.state === 'blocked' &&
    funding.reasonCode === 'READINESS_UNAVAILABLE'
  )
    return null
  return funding
}

function randomSource(seed = 0x12345678) {
  let state = seed
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!
  const maybe = (probability = 0.75) => next() < probability
  return { next, pick, maybe }
}

function randomTimestamp(source: ReturnType<typeof randomSource>) {
  return source.pick([
    '2026-10-08T10:30:00Z',
    '2026-10-08T09:59:59Z',
    '2026-10-08T10:00:00.123Z',
    '2026-10-08T02:30:00-07:00',
    '2026-02-30T10:00:00Z',
    'not-a-time',
    '',
    new Date(BASE_NOW + 30_000).toISOString(),
  ])
}

function randomTurn(source: ReturnType<typeof randomSource>): Loose {
  const { pick, maybe } = source
  return {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'a',
    messageId: 'b',
    state: pick([
      'blocked',
      'prepared',
      'running',
      'unknown',
      'completed',
      'cancelled',
      'starting',
      'awaiting_input',
      'timed_out',
      undefined,
    ]),
    availability: 'available',
    executionId: maybe() ? `exe_${'0'.repeat(26)}` : pick([undefined, '', 'x']),
    attemptId: maybe() ? `att_${'0'.repeat(26)}` : pick([undefined, '', 'y']),
    selectionRef: maybe() ? `msel_${'a'.repeat(32)}` : pick([undefined, '', 'z']),
    selectionRevision: maybe() ? 1 : pick([0, -1, 1.5, undefined, Number.NaN]),
    preparationRef: pick([
      `prep_${'a'.repeat(32)}`,
      `prep_${'b'.repeat(32)}`,
      'prep_bad',
      undefined,
    ]),
    preparationExpiresAt: randomTimestamp(source),
    observedAt: randomTimestamp(source),
    publishedMessageId: maybe() ? 'pub' : undefined,
    publicationRefusal: maybe() ? 'refused' : undefined,
  }
}

function randomFunding(source: ReturnType<typeof randomSource>): unknown {
  const { next, pick, maybe } = source
  const kind = Math.floor(next() * 8)
  if (kind === 0) return null
  if (kind === 1) return undefined
  if (kind === 2)
    return {
      ...funded(),
      state: 'blocked',
      reasonCode: pick(['QUOTA_EXHAUSTED', 'READINESS_UNAVAILABLE', undefined]),
    }
  if (kind === 3) return pick([[1, 2], 'str', 42, new Date(BASE_NOW)])
  const funding: Loose = { ...funded(), fundingOwner: { ...funded().fundingOwner } }
  if (maybe(0.4)) funding.expiresAt = randomTimestamp(source)
  if (maybe(0.2)) funding.providerModel = pick(['other', '', 123, undefined])
  if (maybe(0.15)) funding.selectionRevision = pick([2, 0, undefined])
  if (maybe(0.15)) funding.extra = 'extra'
  if (maybe(0.15))
    funding.fundingOwner = pick([
      null,
      'x',
      { ...funded().fundingOwner, extra: 1 },
      { ...funded().fundingOwner, displayName: '' },
    ])
  return funding
}

function freshEquivalent(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Loose
  const owner = record.fundingOwner
  return {
    ...record,
    fundingOwner:
      owner && typeof owner === 'object' && !Array.isArray(owner) ? { ...(owner as Loose) } : owner,
  }
}

const sameJson = (left: unknown, right: unknown) =>
  expect(JSON.stringify(left)).toBe(JSON.stringify(right))

test('provider reachability differential matches the full forward scan', () => {
  const source = randomSource(0x51f15e)
  for (let iteration = 0; iteration < 1000; iteration += 1) {
    const length = Math.floor(source.next() * 14)
    const events: ApiLeadTurnProgress[] = []
    for (let index = 0; index < length; index += 1) {
      events.push(
        source.next() < 0.3
          ? {
              sequence: index,
              occurredAt: '2026-10-08T10:00:00Z',
              type: 'status',
              state: source.pick([undefined, 'unknown', 'running']),
              causeCode: source.pick([undefined, 'provider_error', 'other']),
            }
          : {
              sequence: index,
              occurredAt: '2026-10-08T10:00:00Z',
              type: source.pick(['output', 'status']),
              state: undefined,
            }
      )
    }
    const held = source.next() < 0.5
    expect(leadTurnProviderUnreachable(events, held)).toBe(referenceWithheld(events, held))
  }
})

test('funding and timestamp projections differential matches the reference per tick', () => {
  const source = randomSource(0xc0ffee)
  for (let iteration = 0; iteration < 2000; iteration += 1) {
    const now = source.pick([
      BASE_NOW,
      BASE_NOW + 5_000,
      BASE_NOW + 30 * 60_000,
      BASE_NOW + 60 * 60_000,
      Number.NaN,
      -1,
      BASE_NOW - 10_000,
    ])
    const turn = source.maybe() ? randomTurn(source) : null
    const funding = randomFunding(source)
    const input = {
      workspaceId: source.pick(['workspace', 'w2']),
      turn,
      funding,
      loading: source.next() < 0.3,
      busy: source.next() < 0.2,
      payerUnread: source.next() < 0.2,
      now,
    }
    const actual = leadTurnFunding({
      ...input,
      turn: turn as unknown as ApiLeadTurnStatus | null,
      funding: funding as ProjectedModelFunding | null,
    })
    const expected = referenceTurnFunding(input)
    sameJson(actual, expected)
    if (actual === null) expect(expected).toBeNull()

    // A fresh refetch of the same unchanged snapshot must project the same value.
    if (iteration % 3 === 0 && typeof now === 'number' && Number.isFinite(now)) {
      const repeatedTurn = turn ? { ...turn } : null
      const repeatedFunding = freshEquivalent(funding)
      const repeated = leadTurnFunding({
        ...input,
        turn: repeatedTurn as unknown as ApiLeadTurnStatus | null,
        funding: repeatedFunding as ProjectedModelFunding | null,
        now: now + 1,
      })
      sameJson(
        repeated,
        referenceTurnFunding({
          ...input,
          turn: repeatedTurn,
          funding: repeatedFunding,
          now: now + 1,
        })
      )
    }

    sameJson(leadPreparationCurrent(turn as never, now), referencePreparationCurrent(turn, now))
    const disclosure = source.pick([
      { expiresAt: randomTimestamp(source) },
      null,
      undefined,
      { expiresAt: new Date(BASE_NOW + 3_600_000).toISOString() },
    ])
    expect(payerWindowEnd(turn as never, disclosure)).toBe(
      payerWindowEndReference(turn, disclosure)
    )
    expect(fundingRefreshAt(turn as never, disclosure)).toBe(
      fundingRefreshAtReference(turn, disclosure)
    )
    if (turn?.state === 'completed')
      expect(leadTurnAnswerOwed(turn as never, now)).toBe(
        !turn.publishedMessageId &&
          !turn.publicationRefusal &&
          now - Date.parse((turn.observedAt as string | undefined) ?? '') < 2 * 60_000
      )
  }
})

function payerWindowEndReference(turn: Loose | null, funding: Loose | null | undefined) {
  const preparation = turn?.preparationExpiresAt as string | undefined
  if (preparation && Number.isFinite(Date.parse(preparation))) return preparation
  return funding?.expiresAt
}

function fundingRefreshAtReference(turn: Loose | null, funding: Loose | null | undefined) {
  const disclosure = Date.parse((funding?.expiresAt as string | undefined) ?? '')
  if (!Number.isFinite(disclosure)) return undefined
  const window = Date.parse((turn?.preparationExpiresAt as string | undefined) ?? '')
  if (Number.isFinite(window) && window <= disclosure) return undefined
  return disclosure - 15_000
}

test('leadTurnProviderUnreachable reads only the trailing status event', () => {
  const events = Array.from({ length: 20_000 }, (_, index) =>
    index === 19_999
      ? {
          sequence: index,
          occurredAt: '2026-10-08T10:00:00Z',
          type: 'status',
          state: 'unknown',
          causeCode: 'provider_error',
        }
      : {
          sequence: index,
          occurredAt: '2026-10-08T10:00:00Z',
          type: 'output',
        }
  ) as ApiLeadTurnProgress[]
  let reads = 0
  const observed = new Proxy(events, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  expect(leadTurnProviderUnreachable(observed, false)).toBe(true)
  expect(reads).toBe(1)
})

test('controller progress refresh scans a large event page once at its tail', async () => {
  const events = Array.from({ length: 5_000 }, (_, index) =>
    index === 4_999
      ? {
          sequence: index,
          occurredAt: '2026-10-08T10:00:00Z',
          type: 'status',
          state: 'unknown',
          causeCode: 'provider_error',
        }
      : {
          sequence: index,
          occurredAt: '2026-10-08T10:00:00Z',
          type: 'output',
        }
  ) as ApiLeadTurnProgress[]
  let reads = 0
  const observed = new Proxy(events, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  const turn = admitted({ state: 'unknown', dispatchId: `dispatch_${'b'.repeat(32)}` })
  const scope: LeadTurnScope = { workspaceId: 'workspace', channelId: 'channel', audienceEpoch: 0 }
  const port: LeadTurnPort = {
    latest: async () => ({ leadTurn: turn }),
    status: async () => ({ leadTurn: turn }),
    progress: async () => ({ leadTurn: turn, events: observed, nextSequence: 1 }) as never,
    funding: async () => ({ funding: funded() }),
    start: async () => ({ leadTurn: turn }),
    cancel: async () => ({ leadTurn: turn }),
  }
  const controller = createLeadTurnViewController({
    scope: () => scope,
    port,
    changed: () => undefined,
    now: () => BASE_NOW,
  })
  controller.reset(turn)
  await controller.refresh()
  expect(controller.view.providerUnreachable).toBe(true)
  expect(reads).toBe(1)
})

test('unchanged funding ticks reuse identity and do not refire reactors', () => {
  const turn = admitted()
  const funding = funded()
  let writeNow!: (value: number) => void
  let writeView!: (value: {
    turn: ApiLeadTurnStatus
    funding: ProjectedModelFunding
    loading: boolean
    busy: boolean
    payerUnread: boolean
  }) => void
  let dispose!: () => void
  let effectRuns = 0
  let first: ProjectedModelFunding | null = null
  createRoot((stop) => {
    dispose = stop
    const [now, setNow] = createSignal(BASE_NOW)
    writeNow = setNow
    const [view, setView] = createSignal({
      turn,
      funding: funding as unknown as ProjectedModelFunding,
      loading: false,
      busy: false,
      payerUnread: false,
    })
    writeView = setView
    const projected = createMemo(() =>
      leadTurnFunding({
        workspaceId: 'workspace',
        turn: view().turn,
        funding: view().funding,
        loading: view().loading && !view().payerUnread,
        busy: view().busy,
        payerUnread: view().payerUnread,
        now: now(),
      })
    )
    createEffect(
      () => projected(),
      (next) => {
        effectRuns += 1
        if (!first) first = next
        else expect(next).toBe(first)
      }
    )
    flush()
  })
  for (let tick = 1; tick <= 100; tick += 1) {
    writeNow(BASE_NOW + tick * 5_000)
    if (tick % 5 === 0)
      writeView({
        turn: admitted(),
        funding: { ...funded(), fundingOwner: { ...funded().fundingOwner } } as never,
        loading: false,
        busy: false,
        payerUnread: false,
      })
    flush()
  }
  expect(effectRuns).toBe(1)
  expect(first).toMatchObject({ state: 'ready' })
  dispose()
})

test('unchanged tick derivation parses timestamps only once', () => {
  const turn = admitted({
    preparationRef: `prep_${'d'.repeat(32)}`,
    preparationExpiresAt: '2099-02-03T08:05:06Z',
  })
  const funding = funded({
    expiresAt: '2099-02-03T06:07:08Z',
  }) as unknown as ProjectedModelFunding
  const parse = spyOn(Date, 'parse')
  try {
    const first = leadTurnFunding({
      workspaceId: 'workspace',
      turn,
      funding,
      loading: false,
      busy: false,
      payerUnread: false,
      now: BASE_NOW,
    })
    expect(first).toMatchObject({ state: 'ready' })
    const firstCalls = parse.mock.calls.length
    expect(firstCalls).toBeLessThanOrEqual(4)
    for (let tick = 1; tick <= 100; tick += 1) {
      const next = leadTurnFunding({
        workspaceId: 'workspace',
        turn: admitted({
          preparationRef: `prep_${'d'.repeat(32)}`,
          preparationExpiresAt: '2099-02-03T08:05:06Z',
        }),
        funding: {
          ...funded({ expiresAt: '2099-02-03T06:07:08Z' }),
          fundingOwner: { ...funded().fundingOwner },
        } as unknown as ProjectedModelFunding,
        loading: false,
        busy: false,
        payerUnread: false,
        now: BASE_NOW + tick * 5_000,
      })
      expect(next).toBe(first)
    }
    expect(parse.mock.calls).toHaveLength(firstCalls)

    // Crossing the disclosure expiry still re-projects; stepping back re-projects as before.
    const expired = leadTurnFunding({
      workspaceId: 'workspace',
      turn,
      funding,
      loading: false,
      busy: false,
      payerUnread: false,
      now: Date.parse('2099-02-03T06:07:08Z'),
    })
    expect(expired).toMatchObject({ state: 'blocked', reasonCode: 'READINESS_UNAVAILABLE' })
    const earlier = leadTurnFunding({
      workspaceId: 'workspace',
      turn,
      funding,
      loading: false,
      busy: false,
      payerUnread: false,
      now: Date.parse('2099-02-03T06:07:07Z'),
    })
    expect(earlier).toMatchObject({ state: 'ready' })
  } finally {
    parse.mockRestore()
  }
})

test('repeated preparation checks reuse the validated expiry', () => {
  const preparationRef = `prep_${'e'.repeat(32)}`
  const preparationExpiresAt = '2098-04-05T06:07:08Z'
  const expiry = Date.parse(preparationExpiresAt)
  const parse = spyOn(Date, 'parse')
  try {
    for (let tick = 0; tick < 100; tick += 1) {
      const turn = admitted({ preparationRef, preparationExpiresAt })
      expect(leadPreparationCurrent(turn, BASE_NOW + tick * 5_000)).toBe(true)
    }
    expect(parse.mock.calls).toHaveLength(1)
    expect(leadPreparationCurrent(admitted({ preparationRef, preparationExpiresAt }), expiry)).toBe(
      false
    )
    expect(parse.mock.calls).toHaveLength(1)
  } finally {
    parse.mockRestore()
  }
})
