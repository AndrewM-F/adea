import { expect, test } from 'bun:test'
import type { ApiLeadTurnProgressResponse, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { ApiModelFundingView } from '@adea-ai/api-client/model-connections'

import { blockedFundingMessage } from '../../src/lead-model-state'
import { publishMachineSelection } from '../../src/machine-selection'
import {
  createLeadTurnViewController,
  FUNDING_REFRESH_MARGIN_MS,
  fundingRefreshAt,
  LEAD_TURN_READ_FAILED_COPY,
  payerWindowEnd,
  sameFundingDisclosure,
  leadChildAllowanceChip,
  leadChildAllowanceText,
  leadTurnFunding,
  leadTurnRefusalState,
  leadTurnHostUnanswered,
  leadTurnAnswerOwed,
  leadTurnFollowed,
  leadTurnProviderUnreachable,
  leadTurnPrepareSkip,
  leadTurnSetupFailure,
  type LeadTurnPort,
  type LeadTurnScope,
  runningTurnFunding,
} from '../../src/lead-turn-state'

const now = Date.parse('2026-10-08T10:00:00Z')
const admitted = (): ApiLeadTurnStatus => ({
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
})
const running = (): ApiLeadTurnStatus => ({
  ...admitted(),
  dispatchId: `dispatch_${'b'.repeat(32)}`,
  runtimeSessionId: `ses_${'0'.repeat(26)}`,
  state: 'running',
})
const funded = (): Extract<ApiModelFundingView, { state: 'ready' }> => ({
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
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function fixture(
  initial: ApiLeadTurnStatus | null = admitted(),
  deadlines?: Readonly<{ readMs?: number; prepareMs?: number }>
) {
  let scope: LeadTurnScope = { workspaceId: 'workspace', channelId: 'channel', audienceEpoch: 0 }
  let currentTime = now
  const calls: string[] = []
  const cursors: number[] = []
  const drafts = new Map([
    ['channel', 'Unsent independent draft'],
    ['other-topic', 'Other draft'],
  ])
  const notices: string[] = []
  const overrides: Partial<LeadTurnPort> = {}
  const port: LeadTurnPort = {
    latest: async (...args) => {
      calls.push('latest')
      return overrides.latest?.(...args) ?? { leadTurn: initial }
    },
    status: async (...args) => {
      calls.push('status')
      return overrides.status?.(...args) ?? { leadTurn: initial! }
    },
    progress: async (...args) => {
      calls.push('progress')
      cursors.push(args[2])
      return (
        overrides.progress?.(...args) ?? { leadTurn: initial!, events: [], nextSequence: args[2] }
      )
    },
    funding: async (...args) => {
      calls.push('funding')
      return overrides.funding?.(...args) ?? { funding: funded() }
    },
    prepare: async (...args) => {
      calls.push('prepare')
      return overrides.prepare?.(...args) ?? { leadTurn: admitted() }
    },
    start: async (...args) => {
      calls.push('start')
      return overrides.start?.(...args) ?? { leadTurn: running() }
    },
    cancel: async (...args) => {
      calls.push('cancel')
      return overrides.cancel?.(...args) ?? { leadTurn: { ...running(), state: 'cancelling' } }
    },
  }
  const controller = createLeadTurnViewController({
    startWaitsMs: [0, 0],
    scope: () => scope,
    port,
    now: () => currentTime,
    changed: ({ notice }) => {
      if (notice) notices.push(notice)
    },
    ...(deadlines ? { deadlines } : {}),
  })
  controller.reset(initial)
  return {
    controller,
    overrides,
    calls,
    cursors,
    notices,
    drafts,
    advanceTime: (time: number) => {
      currentTime = time
    },
    changeScope: (patch: Partial<LeadTurnScope>) => {
      scope = { ...scope, ...patch }
      controller.reset()
    },
  }
}

test('preparation expiring during the funding recheck cannot start an accepted attempt', async () => {
  const h = fixture()
  const pendingFunding = deferred<{ funding: ApiModelFundingView }>()
  h.overrides.funding = () => pendingFunding.promise
  const starting = h.controller.start(funded())
  expect(h.calls).toEqual(['funding'])
  h.advanceTime(Date.parse(admitted().preparationExpiresAt!))
  pendingFunding.resolve({ funding: funded() })
  await starting
  expect(h.calls).toEqual(['funding'])
  expect(h.controller.view.turn).toEqual(admitted())
  expect(h.controller.view.turn?.dispatchId).toBeUndefined()
})

test('only explicit start rechecks the exact recorded payer before dispatch', async () => {
  const h = fixture()
  await h.controller.refresh()
  expect(h.calls).toEqual(['status', 'funding'])
  await h.controller.start(funded())
  expect(h.calls).toEqual(['status', 'funding', 'funding', 'start'])
  expect(h.controller.view.turn).toMatchObject({
    state: 'running',
    runtimeSessionId: running().runtimeSessionId,
  })
  expect([...h.drafts]).toEqual([
    ['channel', 'Unsent independent draft'],
    ['other-topic', 'Other draft'],
  ])
})

test('latest, status and progress reads never prepare or start inference', async () => {
  const h = fixture(null)
  h.overrides.latest = async () => ({ leadTurn: running() })
  h.overrides.status = async () => ({ leadTurn: running() })
  h.overrides.progress = async () => ({ leadTurn: running(), events: [], nextSequence: 0 })
  await h.controller.refresh()
  await h.controller.refresh()
  expect(h.calls).toEqual([
    'latest',
    'status',
    'progress',
    'funding',
    'status',
    'progress',
    'funding',
  ])
  expect(h.calls).not.toContain('start')
  expect(h.calls).not.toContain('prepare')
})

for (const key of [
  'workspaceId',
  'executionId',
  'attemptId',
  'selectionRef',
  'selectionRevision',
] as const) {
  test(`start rejects a disclosure bound to another ${key}`, async () => {
    const h = fixture()
    const invalid = { ...funded(), [key]: key === 'selectionRevision' ? 2 : 'other' }
    await h.controller.start(invalid as ApiModelFundingView)
    expect(h.calls).toEqual([])
    expect(h.controller.view.turn?.state).toBe('prepared')
  })
}

for (const expiresAt of ['2026-10-08T09:59:59Z', '2026-10-08T10:00:00Z', 'invalid']) {
  test(`expired or invalid disclosure cannot start: ${expiresAt}`, async () => {
    const h = fixture()
    await h.controller.start({ ...funded(), expiresAt })
    expect(h.calls).toEqual([])
  })
}

for (const change of [
  { fundingOwner: { ...funded().fundingOwner, ownerRef: 'new-payer' } },
  { fundingOwner: { ...funded().fundingOwner, revision: 2 } },
  { authorityRevision: 2 },
  { providerModel: 'new-model' },
]) {
  test(`changed current funding cannot renew the same accepted attempt: ${JSON.stringify(change)}`, async () => {
    const h = fixture()
    const fresh = { ...funded(), ...change }
    h.overrides.funding = async () => ({ funding: fresh })
    await h.controller.start(funded())
    expect(h.calls).toEqual(['funding'])
    expect(h.controller.view.funding).toEqual(fresh)
    expect(h.controller.view.notice).toContain('changed')
    await h.controller.start(fresh)
    expect(h.calls).toEqual(['funding'])
    await h.controller.refresh()
    expect(h.calls).toEqual(['funding', 'status', 'funding'])
    await h.controller.start(fresh)
    expect(h.calls).toEqual(['funding', 'status', 'funding'])
    expect(h.controller.view.turn).toEqual(admitted())
    expect(h.calls).not.toContain('prepare')
    expect(h.calls).not.toContain('start')
  })
}

for (const patch of [
  { preparationRef: undefined },
  { preparationRef: '' },
  { preparationRef: 'prep_invalid' },
  { preparationExpiresAt: undefined },
  { preparationExpiresAt: 'invalid' },
  { preparationExpiresAt: '2026-11-31T10:30:00Z' },
  { preparationExpiresAt: '2026-10-08T09:59:59Z' },
  { preparationExpiresAt: '2026-10-08T10:00:00Z' },
]) {
  // One whose window passed is prepared again; one that names no valid preparation never is.
  if (!patch.preparationExpiresAt?.startsWith('2026-10-08'))
    test(`already-prepared attempt cannot renew missing or invalid preparation: ${JSON.stringify(patch)}`, async () => {
      const turn = { ...admitted(), ...patch }
      const h = fixture(turn)
      await h.controller.prepare()
      expect(h.calls).toEqual([])
      expect(h.controller.view.turn).toEqual(turn)
      expect(h.controller.view.funding).toBeNull()
    })
  test(`missing, invalid or expired preparation rejects explicit start: ${JSON.stringify(patch)}`, async () => {
    const turn = { ...admitted(), ...patch }
    const h = fixture(turn)
    await h.controller.start(funded())
    expect(h.calls).toEqual([])
    expect(h.controller.view.turn).toEqual(turn)
    expect(h.controller.view.funding).toBeNull()
  })
  test(`missing, invalid or expired preparation cannot disclose funding or start: ${JSON.stringify(patch)}`, async () => {
    const turn = { ...admitted(), ...patch }
    const h = fixture(turn)
    await h.controller.refresh()
    expect(h.calls).toEqual(['status'])
    expect(h.controller.view.funding).toBeNull()
    await h.controller.start(funded())
    expect(h.calls).toEqual(['status'])
    expect(h.controller.view.turn).toEqual(turn)
    expect(h.calls).not.toContain('prepare')
    expect(h.calls).not.toContain('start')
  })
}

test('first explicit preparation remains allowed for a blocked saved message without preparation', async () => {
  const h = fixture({
    ...admitted(),
    state: 'blocked',
    availability: 'unavailable',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  })
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.prepare()
  expect(h.calls).toEqual(['prepare', 'status', 'funding'])
  expect(h.controller.view.turn).toEqual(admitted())
  expect(h.controller.view.funding?.state).toBe('ready')
  expect(h.calls).not.toContain('start')
})

test('revoked or expired funding at confirmation time never dispatches', async () => {
  for (const funding of [
    { ...funded(), expiresAt: '2026-10-08T10:00:00Z' },
    {
      schemaVersion: 'model-funding-display/v1',
      workspaceId: 'workspace',
      executionId: admitted().executionId!,
      attemptId: admitted().attemptId!,
      selectionRef: admitted().selectionRef!,
      selectionRevision: 1,
      state: 'blocked',
      reasonCode: 'CONNECTION_REVOKED',
    } as const,
  ]) {
    const h = fixture()
    h.overrides.funding = async () => ({ funding })
    await h.controller.start(funded())
    expect(h.calls).toEqual(['funding'])
    expect(h.controller.view.funding?.state).toBe('blocked')
  }
})

test('saved blocked, already dispatched and terminal turns cannot implicitly start', async () => {
  for (const turn of [
    { ...admitted(), availability: 'unavailable' as const, state: 'blocked' as const },
    running(),
    { ...admitted(), state: 'completed' as const },
    { ...admitted(), selectionRef: undefined },
  ]) {
    const h = fixture(turn)
    await h.controller.start(funded())
    expect(h.calls).toEqual([])
  }
})

test('a blocked turn cannot start even with available transport and exact ready funding', async () => {
  const blocked = { ...admitted(), state: 'blocked' as const }
  const h = fixture(blocked)
  await h.controller.refresh()
  expect(h.controller.view.turn).toEqual(blocked)
  expect(h.controller.view.funding?.state).toBe('ready')
  expect(h.calls).toEqual(['status', 'funding'])
  await h.controller.start(funded())
  expect(h.calls).toEqual(['status', 'funding'])
  expect(h.controller.view.turn?.state).toBe('blocked')
  expect(h.controller.view.busy).toBe(false)
})

test('dispatch-pending is not an explicitly prepared state and cannot start again', async () => {
  const h = fixture({ ...admitted(), state: 'dispatch_pending' })
  await h.controller.start(funded())
  expect(h.calls).toEqual([])
  expect(h.controller.view.turn?.state).toBe('dispatch_pending')
})

for (const state of [
  'running',
  'dispatch_pending',
  'unknown',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
] as const) {
  test(`preparation cannot readmit a ${state} record even without a dispatch reference`, async () => {
    const turn = { ...admitted(), state }
    const h = fixture(turn)
    // An ended turn shows no payer, so it reads none.
    const reads = ['running', 'dispatch_pending', 'unknown'].includes(state)
      ? ['status', 'funding']
      : ['status']
    await h.controller.refresh()
    expect(h.calls).toEqual(reads)
    expect(h.controller.view.turn?.state).toBe(state)
    await h.controller.prepare()
    expect(h.calls).toEqual(reads)
    expect(h.controller.view.turn).toEqual(turn)
  })
}

test('interrupted prepared recovery stays read-only until one explicit confirmed start', async () => {
  const h = fixture(null)
  h.overrides.latest = async () => ({ leadTurn: admitted() })
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.refresh()
  expect(h.calls).toEqual(['latest', 'status', 'funding'])
  expect(h.controller.view.turn?.state).toBe('prepared')
  expect(h.controller.view.funding?.state).toBe('ready')
  expect(h.calls).not.toContain('prepare')
  expect(h.calls).not.toContain('start')
  await h.controller.start(funded())
  await h.controller.start(funded())
  expect(h.calls).toEqual(['latest', 'status', 'funding', 'funding', 'start'])
  expect(h.controller.view.turn?.state).toBe('running')
  expect(h.calls.filter((call) => call === 'start')).toHaveLength(1)
})

test('a turn left undecided can be stopped, so the next one does not wait for its deadline', async () => {
  const undecided = { ...running(), state: 'unknown' as const }
  const h = fixture(undecided)
  h.overrides.cancel = async () => ({ leadTurn: { ...undecided, state: 'cancelling' } })
  await h.controller.refresh()
  expect(h.controller.canCancel()).toBe(true)
  await h.controller.cancel()
  expect(h.calls.at(-1)).toBe('cancel')
  expect(h.controller.view.turn?.state).toBe('cancelling')
})

test('cancel keeps the acknowledged cancelling state until observed termination', async () => {
  const h = fixture(running())
  expect(h.controller.canCancel()).toBe(true)
  await h.controller.cancel()
  expect(h.calls).toEqual(['cancel'])
  expect(h.controller.view.turn?.state).toBe('cancelling')
  expect(h.controller.view.turn?.state).not.toBe('cancelled')
  h.overrides.status = async () => ({ leadTurn: { ...running(), state: 'cancelled' } })
  h.overrides.progress = async () => ({
    leadTurn: { ...running(), state: 'cancelled' },
    events: [],
    nextSequence: 0,
  })
  await h.controller.refresh()
  expect(h.controller.view.turn?.state).toBe('cancelled')
  expect(h.controller.canCancel()).toBe(false)
})

test('a turn left undecided can be stopped, so the chat goes on', async () => {
  // Its agent host died mid-run: the messages after it wait until it ends.
  const h = fixture({ ...running(), state: 'unknown' })
  expect(h.controller.canCancel()).toBe(true)
  await h.controller.cancel()
  expect(h.calls).toEqual(['cancel'])
  expect(h.controller.view.turn?.state).toBe('cancelling')
  // One that was never dispatched has no run to stop.
  const { dispatchId: _none, ...undispatched } = running()
  expect(fixture({ ...undispatched, state: 'unknown' }).controller.canCancel()).toBe(false)
})

test('an ended turn reads no payer, so its machine refusing one never reads as unavailable', async () => {
  // The 2026-11-27 Mac cert (#4, row 1a): after a stop the ledger was clean, yet the turn read
  // "Cancelled · Status unavailable. Draft kept." A refused payer read failed the whole refresh.
  for (const state of ['cancelled', 'completed', 'failed', 'timed_out'] as const) {
    const ended = { ...running(), state }
    const h = fixture(ended)
    h.overrides.funding = async () => {
      throw new Error('PI_PRODUCTION_PRODUCT_DENIED')
    }
    h.overrides.progress = async () => ({ leadTurn: ended, events: [], nextSequence: 0 })
    await h.controller.refresh()
    expect(h.calls).not.toContain('funding')
    expect(h.controller.view.turn?.state).toBe(state)
    expect(h.controller.view.notice).toBeNull()
  }
  // A live turn still shows its payer.
  const live = fixture(running())
  await live.controller.refresh()
  expect(live.calls).toContain('funding')
})

test('a run its provider could not answer reads as that, never "Unknown · Status unavailable"', async () => {
  // Mac cert G1 (Nov 28): OpenCode Go was cut mid-request. For five minutes, until the deadline,
  // the turn read "Unknown · Status unavailable. Draft kept.": the run was left unknown, and its
  // payer read was refused, which failed the whole refresh.
  const undecided = { ...running(), state: 'unknown' as const }
  const h = fixture(undecided)
  h.overrides.funding = async () => {
    throw new Error('PI_PRODUCTION_PRODUCT_DENIED')
  }
  h.overrides.progress = async (_scope, _intent, cursor) => ({
    leadTurn: undecided,
    events:
      cursor === 0
        ? [
            { sequence: 1, occurredAt: '2026-11-28T04:40:00Z', type: 'status', state: 'running' },
            {
              sequence: 2,
              occurredAt: '2026-11-28T04:40:03Z',
              type: 'status',
              state: 'unknown',
              causeCode: 'provider_error',
            },
          ]
        : [],
    nextSequence: 2,
  })
  await h.controller.refresh()
  expect(h.controller.view.providerUnreachable).toBe(true)
  expect(h.controller.view.notice).toBeNull()
  // The run holds no permission to run or spend again, so it shows, and reads, no payer.
  expect(h.calls).toEqual(['status', 'progress'])
  // A later read with no new status keeps it.
  await h.controller.refresh()
  expect(h.controller.view.providerUnreachable).toBe(true)
  expect(h.controller.view.notice).toBeNull()
  // The deadline ends the run: it reads as timed out, no longer as the provider.
  const ended = { ...running(), state: 'timed_out' as const }
  h.overrides.status = async () => ({ leadTurn: ended })
  h.overrides.progress = async () => ({ leadTurn: ended, events: [], nextSequence: 2 })
  await h.controller.refresh()
  expect(h.controller.view.turn?.state).toBe('timed_out')
  expect(h.controller.view.providerUnreachable).toBe(false)
  expect(h.controller.view.notice).toBeNull()
})

test('only a provider failure reads as the provider; another undecided run still reads its payer', async () => {
  const at = '2026-11-28T04:40:00Z'
  expect(
    leadTurnProviderUnreachable(
      [{ sequence: 1, occurredAt: at, type: 'status', state: 'unknown', causeCode: 'sqlite_busy' }],
      false
    )
  ).toBe(false)
  expect(
    leadTurnProviderUnreachable(
      [{ sequence: 1, occurredAt: at, type: 'status', state: 'unknown' }],
      false
    )
  ).toBe(false)
  // Events without a status keep what was held; a later status replaces it.
  expect(leadTurnProviderUnreachable([{ sequence: 2, occurredAt: at, type: 'output' }], true)).toBe(
    true
  )
  expect(
    leadTurnProviderUnreachable(
      [{ sequence: 3, occurredAt: at, type: 'status', state: 'running' }],
      true
    )
  ).toBe(false)
  const undecided = { ...running(), state: 'unknown' as const }
  const h = fixture(undecided)
  h.overrides.progress = async () => ({
    leadTurn: undecided,
    events: [{ sequence: 1, occurredAt: at, type: 'status', state: 'unknown', causeCode: 'other' }],
    nextSequence: 1,
  })
  await h.controller.refresh()
  expect(h.controller.view.providerUnreachable).toBe(false)
  expect(h.calls).toEqual(['status', 'progress', 'funding'])
})

test('an undecided turn stays followed, so its timeout shows within one refresh', async () => {
  // Mac re-check on main ac929bbf (Nov 28): the turn went timed_out at 06:51:08, yet the open chat
  // still read "Unknown" 46 s later and showed "Timed out" only after the chat was reopened. The
  // view's poll re-read only live states, never an undecided one.
  expect(leadTurnFollowed('unknown')).toBe(true)
  for (const state of [
    'dispatch_pending',
    'starting',
    'running',
    'awaiting_input',
    'cancelling',
  ] as const)
    expect(leadTurnFollowed(state)).toBe(true)
  for (const state of [
    'blocked',
    'prepared',
    'completed',
    'failed',
    'cancelled',
    'timed_out',
  ] as const)
    expect(leadTurnFollowed(state)).toBe(false)
  expect(leadTurnFollowed(undefined)).toBe(false)
  // A refused payer read leaves the undecided turn with no payer line, never "Status unavailable"
  // (Dec 21 walk: it flickered on most turns); the next refresh still reads the turn, and the
  // timeout replaces it.
  const undecided = { ...running(), state: 'unknown' as const }
  const h = fixture(undecided)
  h.overrides.funding = async () => {
    throw new Error('PI_PRODUCTION_PRODUCT_DENIED')
  }
  h.overrides.progress = async () => ({ leadTurn: undecided, events: [], nextSequence: 0 })
  await h.controller.refresh()
  expect(h.controller.view.turn?.state).toBe('unknown')
  expect(h.controller.view.notice).toBeNull()
  expect(h.controller.view.funding).toBeNull()
  expect(leadTurnFollowed(h.controller.view.turn?.state)).toBe(true)
  const ended = { ...running(), state: 'timed_out' as const }
  h.overrides.status = async () => ({ leadTurn: ended })
  h.overrides.progress = async () => ({ leadTurn: ended, events: [], nextSequence: 0 })
  await h.controller.refresh()
  expect(h.controller.view.turn?.state).toBe('timed_out')
  expect(h.controller.view.notice).toBeNull()
  expect(leadTurnFollowed(h.controller.view.turn?.state)).toBe(false)
})

test('a turn that just started says nothing about its payer until that is read', async () => {
  const h = fixture()
  await h.controller.refresh()
  expect(h.controller.view.payerUnread).toBe(false)
  // The start's own answer can still read as ready, before the turn is seen running.
  h.overrides.start = async () => ({ leadTurn: admitted() })
  await h.controller.start(funded())
  const line = () =>
    leadTurnFunding({
      workspaceId: 'workspace',
      turn: h.controller.view.turn!,
      funding: h.controller.view.funding,
      loading: false,
      busy: false,
      payerUnread: h.controller.view.payerUnread,
      now,
    })
  expect(h.controller.view.payerUnread).toBe(true)
  expect(line()).toBeNull()
  await h.controller.refresh()
  expect(line()).toMatchObject({ state: 'ready' })
  // A read that failed is reported, not hidden.
  h.overrides.funding = async () => {
    throw new Error('offline')
  }
  await h.controller.refresh()
  expect(line()).toMatchObject({ state: 'blocked', reasonCode: 'READINESS_UNAVAILABLE' })
})

test('an ended turn shows no payer, while a turn waiting on its payer still says why', () => {
  // Row 2 of the 2026-11-27 Mac cert: every completed or cancelled turn read "Payer authorization
  // unavailable". The ended turn's payer is no longer read, but it keeps its execution, attempt and
  // selection, so projecting the missing read reported the payer as unavailable.
  const base = { workspaceId: 'workspace-1', loading: false, busy: false, now }
  const blocked = {
    state: 'blocked',
    reasonCode: 'QUOTA_EXHAUSTED',
    remedy: {
      action: 'review_provider_quota',
      message: 'Review provider quota or choose another connection.',
    },
  } as const
  for (const state of ['completed', 'cancelled', 'failed', 'timed_out'] as const) {
    const turn = { ...running(), state }
    expect(leadTurnFunding({ ...base, turn, funding: null })).toBeNull()
    expect(leadTurnFunding({ ...base, turn, funding: blocked })).toBeNull()
  }
  // A turn under way whose payer cannot be read right now is not blocked by it: Octy's card read
  // "Running · Payer authorization unavailable" over a turn that worked (omarchy, Dec 24).
  expect(leadTurnFunding({ ...base, turn: running(), funding: null })).toBeNull()
  expect(leadTurnFunding({ ...base, busy: true, turn: running(), funding: null })).toBeNull()
  expect(leadTurnFunding({ ...base, turn: running(), funding: blocked })).toBe(blocked)
  // One that has not started yet still says so.
  const unread = leadTurnFunding({ ...base, turn: admitted(), funding: null })
  expect(unread).toMatchObject({ state: 'blocked', reasonCode: 'READINESS_UNAVAILABLE' })
  expect(blockedFundingMessage(unread)).toBe('Payer authorization unavailable')
  // A payer still being read is not one that is unavailable, and a named reason stays through it.
  for (const reading of [{ loading: true }, { busy: true }]) {
    expect(leadTurnFunding({ ...base, ...reading, turn: admitted(), funding: null })).toBeNull()
    expect(leadTurnFunding({ ...base, ...reading, turn: admitted(), funding: blocked })).toBe(
      blocked
    )
  }
  // A turn that is waiting on its payer keeps the bounded reason and its remedy.
  const waiting = leadTurnFunding({ ...base, turn: admitted(), funding: blocked })
  expect(waiting).toBe(blocked)
  expect(blockedFundingMessage(waiting)).toBe(
    'Payer blocked. Review provider quota or choose another connection.'
  )
  // A turn with no recorded selection has no payer to report.
  expect(leadTurnFunding({ ...base, turn: null, funding: null })).toBeNull()
})

test('progress passes the committed cursor forward and replay preserves that frontier', async () => {
  const h = fixture(running())
  let nextSequence = 3
  h.overrides.progress = async () => ({ leadTurn: running(), events: [], nextSequence })
  await h.controller.refresh()
  await h.controller.refresh()
  nextSequence = 5
  await h.controller.refresh()
  expect(h.cursors).toEqual([0, 3, 3])
  expect(h.controller.view.cursor).toBe(5)
})

for (const nextSequence of [
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
]) {
  test(`invalid progress cursor is rejected: ${nextSequence}`, async () => {
    const h = fixture(running())
    h.overrides.progress = async () => ({ leadTurn: running(), events: [], nextSequence })
    await h.controller.refresh()
    expect(h.controller.view.cursor).toBe(0)
    expect(h.controller.view.notice).toContain('unavailable')
  })
}

test('an older progress cursor cannot rewind or replace the committed turn', async () => {
  const h = fixture(running())
  h.overrides.progress = async () => ({ leadTurn: running(), events: [], nextSequence: 3 })
  await h.controller.refresh()
  h.overrides.progress = async () => ({
    leadTurn: { ...running(), state: 'completed' },
    events: [],
    nextSequence: 2,
  })
  await h.controller.refresh()
  expect(h.controller.view.cursor).toBe(3)
  expect(h.controller.view.turn?.state).toBe('running')
  expect(h.controller.view.notice).toContain('unavailable')
})

for (const patch of [
  { workspaceId: 'other' },
  { channelId: 'other-topic' },
  { audienceEpoch: 1 },
]) {
  test(`late read and start confirmation cannot cross scope: ${JSON.stringify(patch)}`, async () => {
    const h = fixture()
    const pendingStatus = deferred<{ leadTurn: ApiLeadTurnStatus }>()
    h.overrides.status = () => pendingStatus.promise
    const refresh = h.controller.refresh()
    h.changeScope(patch)
    pendingStatus.resolve({ leadTurn: admitted() })
    await refresh
    expect(h.controller.view.turn).toBeNull()
    expect(h.controller.view.funding).toBeNull()
    expect(h.calls).toEqual(['status'])

    const starter = fixture()
    const pendingFunding = deferred<{ funding: ApiModelFundingView }>()
    starter.overrides.funding = () => pendingFunding.promise
    const start = starter.controller.start(funded())
    starter.changeScope(patch)
    pendingFunding.resolve({ funding: funded() })
    await start
    expect(starter.calls).toEqual(['funding'])
    expect(starter.controller.view.turn).toBeNull()
    expect([...starter.drafts]).toEqual([
      ['channel', 'Unsent independent draft'],
      ['other-topic', 'Other draft'],
    ])
  })
}

test('late progress, start and cancel acknowledgements cannot repopulate a reset audience', async () => {
  const progress = fixture(running())
  const pendingProgress = deferred<ApiLeadTurnProgressResponse>()
  progress.overrides.progress = () => pendingProgress.promise
  const reading = progress.controller.refresh()
  // Each read races its deadline, so the progress read starts a few microtasks later.
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve()
  expect(progress.calls).toEqual(['status', 'progress'])
  progress.changeScope({ audienceEpoch: 1 })
  pendingProgress.resolve({ leadTurn: running(), events: [], nextSequence: 3 })
  await reading
  expect(progress.controller.view.turn).toBeNull()
  expect(progress.controller.view.cursor).toBe(0)

  const starter = fixture()
  const pendingStart = deferred<{ leadTurn: ApiLeadTurnStatus }>()
  starter.overrides.start = () => pendingStart.promise
  const starting = starter.controller.start(funded())
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve()
  expect(starter.calls).toEqual(['funding', 'start'])
  starter.changeScope({ audienceEpoch: 1 })
  pendingStart.resolve({ leadTurn: running() })
  await starting
  expect(starter.controller.view.turn).toBeNull()

  const canceller = fixture(running())
  const pendingCancel = deferred<{ leadTurn: ApiLeadTurnStatus }>()
  canceller.overrides.cancel = () => pendingCancel.promise
  const cancelling = canceller.controller.cancel()
  expect(canceller.calls).toEqual(['cancel'])
  canceller.changeScope({ channelId: 'other' })
  pendingCancel.resolve({ leadTurn: { ...running(), state: 'cancelling' } })
  await cancelling
  expect(canceller.controller.view.turn).toBeNull()
})

test('latest recovery and preparation responses are ignored after the audience resets', async () => {
  const latest = fixture(null)
  const pendingLatest = deferred<{ leadTurn: ApiLeadTurnStatus | null }>()
  latest.overrides.latest = () => pendingLatest.promise
  const reading = latest.controller.refresh()
  latest.changeScope({ audienceEpoch: 1 })
  pendingLatest.resolve({ leadTurn: running() })
  await reading
  expect(latest.calls).toEqual(['latest'])
  expect(latest.controller.view.turn).toBeNull()

  const preparing = fixture({ ...admitted(), availability: 'unavailable', state: 'blocked' })
  const pendingPrepare = deferred<{ leadTurn: ApiLeadTurnStatus }>()
  preparing.overrides.prepare = () => pendingPrepare.promise
  const preparation = preparing.controller.prepare()
  preparing.changeScope({ channelId: 'other-topic' })
  pendingPrepare.resolve({ leadTurn: admitted() })
  await preparation
  expect(preparing.calls).toEqual(['prepare'])
  expect(preparing.controller.view.turn).toBeNull()
})

test('failed cancellation preserves observed runtime state and cannot claim completion', async () => {
  const h = fixture(running())
  h.overrides.cancel = async () => {
    throw new Error('Transport unavailable')
  }
  await h.controller.cancel()
  expect(h.controller.view.turn?.state).toBe('running')
  expect(h.controller.view.notice).toBe('Couldn’t stop this turn. Try again.')
  expect([...h.drafts]).toEqual([
    ['channel', 'Unsent independent draft'],
    ['other-topic', 'Other draft'],
  ])
})

test('disposing the view ignores a pending acknowledgement without further dispatch', async () => {
  const h = fixture()
  const pendingFunding = deferred<{ funding: ApiModelFundingView }>()
  h.overrides.funding = () => pendingFunding.promise
  const starting = h.controller.start(funded())
  h.controller.dispose()
  pendingFunding.resolve({ funding: funded() })
  await starting
  expect(h.calls).toEqual(['funding'])
  expect(h.controller.view.turn?.state).toBe('prepared')
})

test('response bound to another intent or canonical message is not adopted', async () => {
  for (const patch of [{ intentId: 'other' }, { messageId: 'other' }]) {
    const h = fixture()
    h.overrides.status = async () => ({ leadTurn: { ...admitted(), ...patch, state: 'completed' } })
    await h.controller.refresh()
    expect(h.controller.view.turn?.state).toBe('prepared')
    expect(h.controller.view.notice).toContain('unavailable')
    expect(h.calls).toEqual(['status'])
  }
})

const blockedTurn = (patch: Partial<ApiLeadTurnStatus> = {}): ApiLeadTurnStatus => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: admitted().intentId,
  messageId: admitted().messageId,
  state: 'blocked',
  availability: 'unavailable',
  ...patch,
})

test('a refused readiness check is held across status reads until the next check replaces it', async () => {
  const h = fixture(blockedTurn())
  h.overrides.prepare = async () => ({
    leadTurn: blockedTurn({ reasonCode: 'MODEL_NOT_READY', readinessReason: 'QUOTA_EXHAUSTED' }),
  })
  h.overrides.status = async () => ({ leadTurn: blockedTurn() })
  await h.controller.prepare()
  // The status read after prepare does not repeat the refusal; the view still knows it.
  expect(h.controller.view.turn?.reasonCode).toBeUndefined()
  expect(h.controller.view.lastRefusal).toBe('QUOTA_EXHAUSTED')
  await h.controller.refresh()
  expect(h.controller.view.lastRefusal).toBe('QUOTA_EXHAUSTED')
  // A later check that is admitted clears it.
  h.overrides.prepare = async () => ({ leadTurn: admitted() })
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.prepare()
  expect(h.controller.view.lastRefusal).toBeNull()
  // Resetting to another turn or scope never carries a refusal over.
  h.overrides.prepare = async () => ({
    leadTurn: blockedTurn({ reasonCode: 'MODEL_NOT_READY', readinessReason: 'CREDENTIAL_EXPIRED' }),
  })
  h.overrides.status = async () => ({ leadTurn: blockedTurn() })
  h.controller.reset(blockedTurn())
  await h.controller.prepare()
  expect(h.controller.view.lastRefusal).toBe('CREDENTIAL_EXPIRED')
  h.changeScope({ channelId: 'other-topic' })
  expect(h.controller.view.lastRefusal).toBeNull()
})

test('a refusal without a named reason is held as unverifiable, never as a guessed reason', async () => {
  const h = fixture(blockedTurn())
  h.overrides.prepare = async () => ({ leadTurn: blockedTurn({ reasonCode: 'MODEL_NOT_READY' }) })
  h.overrides.status = async () => ({ leadTurn: blockedTurn() })
  await h.controller.prepare()
  expect(h.controller.view.lastRefusal).toBe('READINESS_UNAVAILABLE')
})

test('child allowance text distinguishes stated, not stated and not disclosed', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  expect(leadChildAllowanceText(undefined)).toBe(
    'Child allowance: not disclosed by this control plane.'
  )
  expect(leadChildAllowanceText({ state: 'not_stated', executionPlanDigest: digest })).toBe(
    'Child allowance: not stated by the lead plan.'
  )
  expect(
    leadChildAllowanceText({
      state: 'stated',
      executionPlanDigest: digest,
      currency: 'USD',
      maximumMicrounits: 2_500_000,
      maximumTokens: 120_000,
    })
  ).toBe('Child allowance: up to $2.50 and 120,000 tokens for child executions.')
  expect(
    leadChildAllowanceText({
      state: 'stated',
      executionPlanDigest: digest,
      currency: 'USD',
      maximumMicrounits: 1_234_567,
      maximumTokens: 0,
    })
  ).toBe('Child allowance: up to $1.234567 and 0 tokens for child executions.')
  expect(
    leadChildAllowanceText({
      state: 'stated',
      executionPlanDigest: digest,
      currency: 'USD',
      maximumMicrounits: 0,
      maximumTokens: 1,
    })
  ).toBe('Child allowance: up to $0.00 and 1 token for child executions.')
})

test("a lead profile the machine can't run reads as that state on prepare and start, and nothing more is asked", async () => {
  const refusal = Object.assign(new Error('lead_profile_not_on_device'), {
    code: 'lead_profile_not_on_device',
  })
  const notice =
    "This machine can't run this agent's profile. Choose the built-in Octy profile in Customize. Your saved message and draft are preserved."
  const blocked = fixture({
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  })
  blocked.overrides.prepare = async () => {
    throw refusal
  }
  await blocked.controller.prepare()
  expect(blocked.calls).toEqual(['prepare'])
  expect(blocked.controller.view.notice).toBe(notice)

  const ready = fixture()
  ready.overrides.start = async () => {
    throw refusal
  }
  await ready.controller.start(funded())
  expect(ready.calls).toEqual(['funding', 'start'])
  expect(ready.controller.view.notice).toBe(notice)

  // Any other failure says the start failed: there is no draft to speak of.
  const other = fixture()
  other.overrides.start = async () => {
    throw new Error('RUNTIME_UNAVAILABLE')
  }
  await other.controller.start(funded())
  expect(other.controller.view.notice).toBe('Couldn’t start this turn. Try again.')
})

test('a step from another machine reads as the machine-mismatch state, naming the bound machine', async () => {
  const desk = `rnr_${'1'.repeat(26)}`
  const refusal = Object.assign(new Error('Conflict'), {
    status: 409,
    code: 'LEAD_TURN_MACHINE_MISMATCH',
  })
  expect(leadTurnRefusalState(refusal)).toBe('lead_turn_machine_mismatch')
  expect(leadTurnRefusalState({ code: 'lead_turn_machine_mismatch' })).toBe(
    'lead_turn_machine_mismatch'
  )
  expect(leadTurnRefusalState({ code: 'lead_profile_not_on_device' })).toBe(
    'lead_profile_not_on_device'
  )
  // Only Adea's 409 is the mismatch; the same code on another status is a plain failure.
  expect(leadTurnRefusalState({ code: 'LEAD_TURN_MACHINE_MISMATCH', status: 500 })).toBeNull()
  expect(leadTurnRefusalState(new Error('RUNTIME_UNAVAILABLE'))).toBeNull()

  publishMachineSelection('workspace', {
    machines: [
      {
        deviceId: desk,
        runtimeNodeId: 'n-desk',
        name: 'Desk',
        manager: true,
        state: 'online',
        lastSeenAt: null,
      },
    ] as never,
    choice: null,
  })
  const blocked = fixture({
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
    runtimeNodeRefId: desk,
  })
  blocked.overrides.prepare = async () => {
    throw refusal
  }
  await blocked.controller.prepare()
  // Nothing more is asked: a refresh would only hide why.
  expect(blocked.calls).toEqual(['prepare'])
  expect(blocked.controller.view.notice).toBe(
    'This turn runs on Desk. It can only continue there, so nothing was sent to another machine. Start a new message to use the machine you picked.'
  )

  const ready = fixture()
  ready.overrides.start = async () => {
    throw refusal
  }
  await ready.controller.start(funded())
  expect(ready.controller.view.notice).toBe(
    'This turn runs on the machine it started on. It can only continue there, so nothing was sent to another machine. Start a new message to use the machine you picked.'
  )
})

test('a prepare queued for an offline machine says so until it is collected, then clears', async () => {
  publishMachineSelection('workspace', {
    machines: [],
    choice: { machine: { name: 'Desk' }, reason: null } as never,
  })
  const blocked: ApiLeadTurnStatus = {
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  }
  const h = fixture(blocked)
  const waiting = { state: 'queued' as const, expiresAt: '2026-10-08T10:15:00.000Z' }
  h.overrides.prepare = async () => ({ leadTurn: blocked, machineQueue: waiting })
  h.overrides.status = async () => ({ leadTurn: blocked, machineQueue: waiting })
  await h.controller.prepare()
  expect(h.controller.view.machineQueuedUntil).toBe(waiting.expiresAt)
  expect(h.controller.view.notice).toMatch(
    /^Desk is offline\. This turn is queued for it and prepares when it reconnects, until .+\. Nothing runs on another machine\.$/
  )
  // The machine answered: the next read carries no queue, and the notice goes with it.
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.refresh()
  expect(h.controller.view.machineQueuedUntil).toBeNull()
  expect(h.controller.view.notice).toBeNull()

  // A queue that lapsed says nothing ran, and nothing moved.
  h.overrides.status = async () => ({ leadTurn: blocked, machineQueue: { state: 'expired' } })
  await h.controller.refresh()
  expect(h.controller.view.notice).toBe(
    "Desk didn't come back in time, so nothing ran and nothing moved to another machine. Send the message again once it's online."
  )
  // The browser forgets the lapsed command, so later reads carry no queue: the reason stays.
  h.overrides.status = async () => ({ leadTurn: blocked })
  await h.controller.refresh()
  expect(h.controller.view.setupFailure).toBe('RELAY_INTENT_EXPIRED')
})

test('a follow-up held behind the conversation’s running turn is re-read without an offline notice', async () => {
  const held: ApiLeadTurnStatus = {
    ...admitted(),
    state: 'blocked',
    reasonCode: 'CONVERSATION_BUSY',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  }
  const h = fixture({ ...held, reasonCode: undefined })
  const waiting = {
    state: 'queued' as const,
    reason: 'conversation' as const,
    expiresAt: '2026-10-08T10:15:00.000Z',
  }
  h.overrides.prepare = async () => ({ leadTurn: held, machineQueue: waiting })
  await h.controller.prepare()
  h.overrides.status = async () => ({ leadTurn: held, machineQueue: waiting })
  await h.controller.refresh()
  expect(h.controller.view.machineQueuedUntil).toBe(waiting.expiresAt)
  expect(h.controller.view.notice).toBeNull()
  expect(h.controller.view.turn?.reasonCode).toBe('CONVERSATION_BUSY')
  // Released: the read that prepares it carries no queue.
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.refresh()
  expect(h.controller.view.machineQueuedUntil).toBeNull()
})

test('a start that came second waits for the turn that went first, and says nothing ran wrong', async () => {
  const h = fixture()
  await h.controller.refresh()
  const waiting = {
    state: 'queued' as const,
    reason: 'conversation' as const,
    expiresAt: '2026-10-08T10:15:00.000Z',
  }
  h.overrides.start = async () => ({
    leadTurn: { ...admitted(), state: 'blocked', reasonCode: 'CONVERSATION_BUSY' },
    machineQueue: waiting,
  })
  await h.controller.start(funded())
  expect(h.controller.view.machineQueuedUntil).toBe(waiting.expiresAt)
  expect(h.controller.view.notice).toBeNull()
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.refresh()
  expect(h.controller.view.machineQueuedUntil).toBeNull()
  expect(h.controller.view.turn?.state).toBe('prepared')
})

test('the allowance chip is short and exact', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  expect(leadChildAllowanceChip(undefined)).toBe('Allowance hidden')
  expect(leadChildAllowanceChip({ state: 'not_stated', executionPlanDigest: digest })).toBe(
    'No allowance set'
  )
  expect(
    leadChildAllowanceChip({
      state: 'stated',
      executionPlanDigest: digest,
      currency: 'USD',
      maximumMicrounits: 5_000_000,
      maximumTokens: 200_000,
    })
  ).toBe('$5.00 · 200k tokens')
  // The ceiling a plan without a limit names is no amount to show a person.
  const unlimited = {
    state: 'stated',
    executionPlanDigest: digest,
    currency: 'USD',
    maximumMicrounits: 1_000_000_000_000,
    maximumTokens: 41_943_040_000,
  } as const
  expect(leadChildAllowanceChip(unlimited)).toBe('No limit')
  expect(leadChildAllowanceText(unlimited)).toBe('Child allowance: no limit.')
})

test("a machine that already holds a turn for the message reads as that state, never 'unavailable'", async () => {
  expect(leadTurnRefusalState({ code: 'RELAY_MESSAGE_INTENT_CONFLICT', status: 409 })).toBe(
    'lead_turn_message_conflict'
  )
  expect(leadTurnRefusalState({ code: 'lead_turn_message_conflict', status: 409 })).toBe(
    'lead_turn_message_conflict'
  )
  expect(leadTurnRefusalState({ code: 'RELAY_MESSAGE_INTENT_CONFLICT', status: 500 })).toBeNull()
  // The desktop bridge passes the code as the message alone.
  expect(leadTurnRefusalState(new Error('lead_turn_message_conflict'))).toBe(
    'lead_turn_message_conflict'
  )

  const blocked = fixture({
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  })
  blocked.overrides.prepare = async () => {
    throw Object.assign(new Error('lead_turn_message_conflict'), {
      code: 'lead_turn_message_conflict',
      status: 409,
    })
  }
  await blocked.controller.prepare()
  expect(blocked.controller.view.notice).toMatch(
    /already has a turn for this message, so nothing new ran/
  )
})

test("a refused machine authority reads as its own final refusal, never 'unavailable'", async () => {
  // The 2026-11-27 Mac cert, run 6: a profile restored from a file-level copy does not inherit the
  // device's canonical authority, by design. Its prepare is refused, and the turn sat at Preparing.
  expect(leadTurnRefusalState({ code: 'lead_turn_machine_authority_invalid', status: 0 })).toBe(
    'lead_turn_machine_authority_invalid'
  )
  const blocked = fixture({
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  })
  blocked.overrides.prepare = async () => {
    throw Object.assign(new Error('lead_turn_machine_authority_invalid'), {
      code: 'lead_turn_machine_authority_invalid',
      status: 0,
    })
  }
  await blocked.controller.prepare()
  expect(blocked.controller.view.notice).toMatch(/^Nothing ran\./)
  expect(blocked.controller.view.notice).toMatch(/Pair this machine again or sign in again/)
  expect(blocked.controller.view.notice).not.toMatch(/unavailable/i)
  // A refusal is final: nothing re-reads or prepares again on its own.
  expect(blocked.calls).toEqual(['prepare'])
})

test("this computer's agent host not answering a prepare reads as that at once, kept until it answers", async () => {
  // The desktop bridge passes the host's refusal as the message; a relay client names it as code.
  expect(leadTurnHostUnanswered(new Error('RELAY_UNAVAILABLE'))).toBe(true)
  expect(leadTurnHostUnanswered(new Error('local_agent_unavailable'))).toBe(true)
  expect(leadTurnHostUnanswered({ code: 'RELAY_DEVICE_OFFLINE' })).toBe(true)
  expect(leadTurnHostUnanswered(new Error('MODEL_NOT_READY'))).toBe(false)
  expect(leadTurnHostUnanswered(null)).toBe(false)

  const local = {
    runtimeNodeId: 'local',
    deviceId: 'local',
    name: 'This computer',
    manager: true,
    state: 'online',
    lastSeenAt: null,
  } as const
  publishMachineSelection('workspace', {
    machines: [local],
    choice: { machine: local, reason: 'last_used' },
  })
  const blocked: ApiLeadTurnStatus = {
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  }
  const h = fixture(blocked)
  h.overrides.prepare = async () => {
    throw new Error('RELAY_UNAVAILABLE')
  }
  await h.controller.prepare()
  // Nothing more is asked, so the reason is not cleared by a refresh that follows.
  expect(h.calls).toEqual(['prepare'])
  expect(h.controller.view.hostUnreachable).toBe(true)
  expect(h.controller.view.notice).toBeNull()
  expect(h.controller.view.busy).toBe(false)

  // Status reads of the still-unprepared turn keep it.
  await h.controller.refresh()
  expect(h.controller.view.hostUnreachable).toBe(true)

  // A retry that the host answers clears it.
  h.overrides.prepare = async () => ({ leadTurn: admitted() })
  h.overrides.status = async () => ({ leadTurn: admitted() })
  await h.controller.prepare()
  expect(h.controller.view.hostUnreachable).toBe(false)
  expect(h.controller.view.turn?.state).toBe('prepared')
})

test('the same refusal on another machine keeps the general failure, never names this computer', async () => {
  publishMachineSelection('workspace', {
    machines: [],
    choice: { machine: { deviceId: 'rnr_desk', name: 'Desk' }, reason: 'last_used' } as never,
  })
  const h = fixture({
    ...admitted(),
    state: 'blocked',
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  })
  h.overrides.prepare = async () => {
    throw new Error('RELAY_UNAVAILABLE')
  }
  await h.controller.prepare()
  expect(h.controller.view.hostUnreachable).toBe(false)
})

test('a prepare that leaves the turn unprepared keeps why, across the refresh after it (adea#454)', async () => {
  const blocked: ApiLeadTurnStatus = {
    ...admitted(),
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'RUNTIME_UNAVAILABLE',
    executionId: undefined,
    attemptId: undefined,
    selectionRef: undefined,
    selectionRevision: undefined,
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  }
  // The machine refused with a code Adea records only as "runtime unavailable".
  const refused = fixture(blocked)
  refused.overrides.prepare = async () => ({
    leadTurn: blocked,
    machineRefusal: 'PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED',
  })
  await refused.controller.prepare()
  expect(refused.controller.view.setupFailure).toBe('PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED')
  await refused.controller.refresh()
  expect(refused.controller.view.setupFailure).toBe('PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED')

  // This window had no machine driver: the prepare threw before anything reached a machine. The
  // refresh after it used to clear the notice, and the turn read "Model connection unavailable".
  const unconnected = fixture(blocked)
  unconnected.overrides.prepare = async () => {
    throw Object.assign(new Error('MACHINE_NOT_CONNECTED'), { code: 'MACHINE_NOT_CONNECTED' })
  }
  await unconnected.controller.prepare()
  expect(unconnected.calls).toEqual(['prepare', 'status'])
  expect(unconnected.controller.view.setupFailure).toBe('MACHINE_NOT_CONNECTED')

  // A later prepare that gets the turn prepared clears it.
  unconnected.overrides.prepare = async () => ({ leadTurn: admitted() })
  unconnected.overrides.status = async () => ({ leadTurn: admitted() })
  await unconnected.controller.prepare()
  expect(unconnected.controller.view.setupFailure).toBeNull()
})

test('an intent too old to reach the machine keeps saying so after the refresh (adea#454)', async () => {
  const blocked: ApiLeadTurnStatus = {
    ...admitted(),
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
    executionId: undefined,
    attemptId: undefined,
    selectionRef: undefined,
    selectionRevision: undefined,
    preparationRef: undefined,
    preparationExpiresAt: undefined,
  }
  const h = fixture(blocked)
  h.overrides.prepare = async () => ({ leadTurn: blocked, machineQueue: { state: 'expired' } })
  expect(await h.controller.prepare()).toBe(true)
  expect(h.calls).toEqual(['prepare', 'status'])
  // The refresh cleared the expiry notice; the turn still names why it never ran.
  expect(h.controller.view.notice).toBeNull()
  expect(h.controller.view.setupFailure).toBe('RELAY_INTENT_EXPIRED')
})

test('a prepare that was not tried says so, so the sent turn is tried again later', async () => {
  const h = fixture(null)
  expect(await h.controller.prepare()).toBe(false)
  expect(h.calls).toEqual([])
})

const unpreparedAdmission = (): ApiLeadTurnStatus => ({
  ...admitted(),
  state: 'blocked',
  availability: 'unavailable',
  reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
  executionId: undefined,
  attemptId: undefined,
  selectionRef: undefined,
  selectionRevision: undefined,
  preparationRef: undefined,
  preparationExpiresAt: undefined,
})
const never = <T>() => new Promise<T>(() => {})

test('a prepare that never answers ends as a named failure, not a view stuck busy (adea#454)', async () => {
  const h = fixture(unpreparedAdmission(), { prepareMs: 20 })
  h.overrides.prepare = () => never()
  expect(await h.controller.prepare()).toBe(true)
  expect(h.controller.view.busy).toBe(false)
  expect(h.controller.view.setupFailure).toBe('PREPARE_TIMEOUT')
})

test('a read that never answers lets go of the view, so the next prepare runs (adea#454)', async () => {
  const h = fixture(unpreparedAdmission(), { readMs: 20 })
  h.overrides.status = () => never()
  await h.controller.refresh()
  expect(h.controller.view.loading).toBe(false)
  // One read that never answers is a blip; a second in a row says so.
  expect(h.controller.view.notice).toBeNull()
  await h.controller.refresh()
  expect(h.controller.view.notice).toBe('Status unavailable. Draft kept.')
  h.overrides.prepare = async () => ({ leadTurn: admitted() })
  h.overrides.status = async () => ({ leadTurn: admitted() })
  expect(await h.controller.prepare()).toBe(true)
  expect(h.controller.view.turn?.state).toBe('prepared')
})

test('a prepare that comes back unprepared with no reason says Adea did not record it', async () => {
  const h = fixture(unpreparedAdmission())
  h.overrides.prepare = async () => ({ leadTurn: unpreparedAdmission() })
  h.overrides.status = async () => ({ leadTurn: unpreparedAdmission() })
  await h.controller.prepare()
  expect(h.controller.view.setupFailure).toBe('PREPARE_NOT_RECORDED')
})

test('a failed prepare is named by a bounded code, never by its text', () => {
  expect(leadTurnSetupFailure({ code: 'MACHINE_NOT_CONNECTED' })).toBe('MACHINE_NOT_CONNECTED')
  expect(leadTurnSetupFailure({ code: 'RELAY_SESSION_NOT_APPROVED' })).toBe(
    'RELAY_SESSION_NOT_APPROVED'
  )
  expect(leadTurnSetupFailure(new Error('provider said: sk-secret'))).toBe('PREPARE_FAILED')
  expect(leadTurnSetupFailure({ code: 'invalid_request' })).toBe('PREPARE_FAILED_INVALID_REQUEST')
})

test('a failed prepare with no upper-case code carries what is known of it (adea#454)', () => {
  expect(leadTurnSetupFailure({ code: 'lead_turn_conflict', status: 409 })).toBe(
    'PREPARE_FAILED_LEAD_TURN_CONFLICT_HTTP_409'
  )
  expect(leadTurnSetupFailure({ status: 503 })).toBe('PREPARE_FAILED_HTTP_503')
  expect(leadTurnSetupFailure(new TypeError('Failed to fetch'))).toBe('PREPARE_FAILED_TYPEERROR')
  expect(leadTurnSetupFailure({ code: 'has spaces and words' })).toBe('PREPARE_FAILED')
  expect(leadTurnSetupFailure({ status: 500 }, 'READ_FAILED')).toBe('READ_FAILED_HTTP_500')
})

test('a read that fails says which step and how', async () => {
  const h = fixture(unpreparedAdmission())
  h.overrides.status = async () => {
    throw Object.assign(new Error('nope'), { status: 500, code: 'internal_error' })
  }
  await h.controller.refresh()
  await h.controller.refresh()
  expect(h.controller.view.notice).toBe('Status unavailable. Draft kept.')
  expect(h.controller.lastReadFailure).toMatchObject({
    step: 'status',
    code: 'READ_FAILED_INTERNAL_ERROR_HTTP_500',
  })
})

test('a prepare that does not run says why, on the console and in its record (adea#454)', async () => {
  const h = fixture({ ...admitted(), state: 'running', dispatchId: 'dsp_1' } as ApiLeadTurnStatus)
  const logged: unknown[][] = []
  const info = console.info
  console.info = (...args: unknown[]) => void logged.push(args)
  try {
    expect(await h.controller.prepare()).toBe(false)
  } finally {
    console.info = info
  }
  expect(h.calls).toEqual([])
  expect(h.controller.lastPrepare).toMatchObject({
    outcome: 'skipped',
    code: 'PREPARE_SKIPPED_DISPATCHED',
  })
  expect(h.controller.prepareSkip()).toBe('PREPARE_SKIPPED_DISPATCHED')
  expect(String(logged[0]?.[0])).toBe('ADEA lead turn: prepare skipped PREPARE_SKIPPED_DISPATCHED')
})

test('each skip reason is its own code', () => {
  const view = {
    turn: unpreparedAdmission(),
    funding: null,
    loading: false,
    busy: false,
    cursor: 0,
    notice: null,
    requiresNewAdmission: false,
    lastRefusal: null,
  }
  expect(leadTurnPrepareSkip(view, true, now)).toBeNull()
  expect(leadTurnPrepareSkip({ ...view, turn: null }, true, now)).toBe('PREPARE_SKIPPED_NO_TURN')
  expect(leadTurnPrepareSkip({ ...view, busy: true }, true, now)).toBe('PREPARE_SKIPPED_BUSY')
  expect(leadTurnPrepareSkip({ ...view, loading: true }, true, now)).toBe('PREPARE_SKIPPED_LOADING')
  expect(leadTurnPrepareSkip(view, false, now)).toBe('PREPARE_SKIPPED_NO_PORT')
  expect(
    leadTurnPrepareSkip({ ...view, turn: { ...admitted(), state: 'completed' } }, true, now)
  ).toBe('PREPARE_SKIPPED_STATE_COMPLETED')
})

test('a prepare that answers with its own reason keeps it across the refresh (adea#454)', async () => {
  const runtime = { ...unpreparedAdmission(), reasonCode: 'RUNTIME_UNAVAILABLE' as const }
  const h = fixture(unpreparedAdmission())
  h.overrides.prepare = async () => ({ leadTurn: runtime })
  h.overrides.status = async () => ({ leadTurn: unpreparedAdmission() })
  expect(await h.controller.prepare()).toBe(true)
  expect(h.calls).toEqual(['prepare', 'status'])
  expect(h.controller.view.setupFailure).toBe('RUNTIME_UNAVAILABLE')
  expect(h.controller.lastPrepare).toMatchObject({
    outcome: 'resolved',
    code: 'RUNTIME_UNAVAILABLE',
    reasonCode: 'RUNTIME_UNAVAILABLE',
  })
})

test('a prepare held behind its conversation records the queue as its code', async () => {
  const h = fixture(unpreparedAdmission())
  h.overrides.prepare = async () => ({
    leadTurn: unpreparedAdmission(),
    machineQueue: { state: 'queued', reason: 'conversation', expiresAt: '2026-10-08T10:05:00Z' },
  })
  await h.controller.prepare()
  expect(h.controller.lastPrepare).toMatchObject({
    code: 'MACHINE_QUEUE_QUEUED_CONVERSATION',
    machineQueue: 'MACHINE_QUEUE_QUEUED_CONVERSATION',
  })
})

test('a prepare that throws records its bounded code', async () => {
  const h = fixture(unpreparedAdmission())
  h.overrides.prepare = async () => {
    throw Object.assign(new Error('MACHINE_NOT_CONNECTED'), { code: 'MACHINE_NOT_CONNECTED' })
  }
  await h.controller.prepare()
  expect(h.controller.lastPrepare).toMatchObject({
    outcome: 'threw',
    code: 'MACHINE_NOT_CONNECTED',
  })
})

test('a status read that fails once keeps the turn quiet; it says so only when it keeps failing', async () => {
  // Dec 21 walk: "Status unavailable. Draft kept." flickered on most turns.
  const shown = { ...running() }
  const h = fixture(shown)
  h.overrides.progress = async () => ({ leadTurn: shown, events: [], nextSequence: 0 })
  let failing = true
  h.overrides.status = async () => {
    if (failing) throw Object.assign(new Error('blip'), { status: 502 })
    return { leadTurn: shown }
  }
  const notices: (string | null | undefined)[] = []
  await h.controller.refresh()
  notices.push(h.controller.view.notice)
  failing = false
  await h.controller.refresh()
  notices.push(h.controller.view.notice)
  expect(notices).toEqual([null, null])
  expect(h.controller.view.turn?.state).toBe('running')
  // Failing again and again: it says so, and stays said (no blinking) until a read succeeds.
  failing = true
  await h.controller.refresh()
  await h.controller.refresh()
  expect(h.controller.view.notice).toBe(LEAD_TURN_READ_FAILED_COPY)
  await h.controller.refresh()
  expect(h.controller.view.notice).toBe(LEAD_TURN_READ_FAILED_COPY)
  failing = false
  await h.controller.refresh()
  expect(h.controller.view.notice).toBeNull()
})

test('a payer read that fails never reads as the turn failing', async () => {
  const h = fixture()
  h.overrides.funding = async () => {
    throw Object.assign(new Error('lapsed'), { status: 409 })
  }
  await h.controller.refresh()
  await h.controller.refresh()
  expect(h.controller.view.notice).toBeNull()
  expect(h.controller.view.funding).toBeNull()
})

test('the payer window counts to the turn’s own deadline, and the disclosure is read again first', () => {
  const turn = {
    ...admitted(),
    preparationExpiresAt: '2026-10-08T11:05:00Z',
  } as ApiLeadTurnStatus
  const disclosure = { expiresAt: '2026-10-08T11:02:00Z' }
  // "2m left" seconds after sending was the disclosure's own expiry, not the turn's window.
  expect(payerWindowEnd(turn, disclosure)).toBe('2026-10-08T11:05:00Z')
  expect(fundingRefreshAt(turn, disclosure)).toBe(
    Date.parse('2026-10-08T11:02:00Z') - FUNDING_REFRESH_MARGIN_MS
  )
  // A window that ends first needs no read again.
  expect(fundingRefreshAt(turn, { expiresAt: '2026-10-08T11:09:00Z' })).toBeUndefined()
  // With no preparation deadline, the disclosure is the window.
  expect(payerWindowEnd({ ...turn, preparationExpiresAt: undefined } as never, disclosure)).toBe(
    '2026-10-08T11:02:00Z'
  )
})

test('the same payer read again keeps the confirmation; another payer does not', () => {
  const first = funded()
  expect(sameFundingDisclosure(first, { ...first, expiresAt: '2026-10-08T12:00:00Z' })).toBe(true)
  expect(sameFundingDisclosure(first, { ...first, providerModel: 'another-model' } as never)).toBe(
    false
  )
  expect(sameFundingDisclosure(first, null)).toBe(false)
})

test('Start accepts a payer read again whose only change is how long it holds', async () => {
  const h = fixture()
  const shown = funded()
  h.overrides.funding = async () => ({ funding: { ...shown, expiresAt: '2026-10-08T11:30:00Z' } })
  await h.controller.start(shown)
  expect(h.calls).toEqual(['funding', 'start'])
  expect(h.controller.view.requiresNewAdmission).toBe(false)
})

test('a start asks for its payer again while the machine reconnects, and not after a refusal', async () => {
  const h = fixture()
  let failures = 2
  h.overrides.funding = async () => {
    if (failures-- > 0) throw Object.assign(new Error('RELAY_UNAVAILABLE'), { status: 502 })
    return { funding: funded() }
  }
  await h.controller.start(funded())
  expect(h.calls).toEqual(['funding', 'funding', 'funding', 'start'])
  expect(h.controller.view.notice).toBeNull()

  const refused = fixture()
  refused.overrides.funding = async () => {
    throw Object.assign(new Error('PI_LEAD_SPEND_CAP_REACHED'), {
      code: 'PI_LEAD_SPEND_CAP_REACHED',
      status: 409,
    })
  }
  await refused.controller.start(funded())
  expect(refused.calls).toEqual(['funding'])
})

test('explicit start records the step that ended it and a bounded code (adea#454)', async () => {
  const ok = fixture()
  expect(ok.controller.lastStart).toBeNull()
  await ok.controller.start(funded())
  expect(ok.controller.lastStart).toMatchObject({
    intentId: admitted().intentId,
    step: 'start',
    code: 'STARTED',
  })

  const changed = fixture()
  changed.overrides.funding = async () => ({
    funding: {
      ...funded(),
      state: 'blocked',
      reasonCode: 'CONNECTION_REVOKED',
    } as ApiModelFundingView,
  })
  await changed.controller.start(funded())
  expect(changed.controller.lastStart).toMatchObject({
    step: 'funding',
    code: 'START_FUNDING_BLOCKED',
  })

  const fundingThrew = fixture()
  fundingThrew.overrides.funding = async () => {
    throw Object.assign(new Error('nope'), { status: 503 })
  }
  await fundingThrew.controller.start(funded())
  expect(fundingThrew.controller.lastStart).toMatchObject({
    step: 'funding',
    code: 'START_FAILED_HTTP_503',
  })

  const startThrew = fixture()
  startThrew.overrides.start = async () => {
    throw Object.assign(new Error('nope'), { code: 'RUNTIME_RESPONSE_INVALID' })
  }
  await startThrew.controller.start(funded())
  expect(startThrew.controller.lastStart).toMatchObject({
    step: 'start',
    code: 'RUNTIME_RESPONSE_INVALID',
  })
  expect(startThrew.controller.view.turn?.dispatchId).toBeUndefined()
})

test('a refusal that crossed the desktop bridge, where its code is the message, still says why', async () => {
  const unprepared = { ...unpreparedAdmission() }
  const refused = fixture(unprepared)
  refused.overrides.prepare = async () => {
    throw new Error('lead_profile_not_on_device')
  }
  await refused.controller.prepare()
  expect(refused.calls).toEqual(['prepare'])
  expect(refused.controller.view.notice).toStartWith("This machine can't run this agent's profile.")

  const conflicted = fixture(unprepared)
  conflicted.overrides.prepare = async () => {
    throw new Error('lead_turn_message_conflict')
  }
  await conflicted.controller.prepare()
  expect(conflicted.controller.view.notice).not.toBe(LEAD_TURN_READ_FAILED_COPY)

  // A bounded code is kept; anything else in a message is not.
  expect(leadTurnSetupFailure(new Error('PI_LEAD_UNAVAILABLE'))).toBe('PI_LEAD_UNAVAILABLE')
  expect(leadTurnSetupFailure(new Error('Provider said no'))).toBe('PREPARE_FAILED')
})

test('an ended turn keeps what its status says, whatever its progress read answers', async () => {
  const withheld: ApiLeadTurnStatus = {
    ...running(),
    state: 'completed',
    availability: 'unavailable',
    reasonCode: 'PUBLICATION_WITHHELD',
  }
  const h = fixture(running())
  h.overrides.status = async () => ({ leadTurn: withheld })
  // Adea's progress answer carries the turn without the reason its answer is missing.
  h.overrides.progress = async (_scope, _intentId, cursor) => ({
    leadTurn: { ...running(), state: 'completed' },
    events: [],
    nextSequence: cursor,
  })
  await h.controller.refresh()
  expect(h.controller.view.turn).toMatchObject({
    state: 'completed',
    reasonCode: 'PUBLICATION_WITHHELD',
  })

  // A machine that no longer answers for a finished turn does not make it unreadable.
  const done: ApiLeadTurnStatus = { ...running(), state: 'completed', publishedMessageId: 'm-9' }
  const old = fixture(done)
  old.overrides.progress = async () => {
    throw new Error('retired')
  }
  await old.controller.refresh()
  await old.controller.refresh()
  expect(old.controller.view.notice).toBeNull()
  expect(old.controller.view.turn).toEqual(done)
})

test('a stop outruns the poll in flight: its older answer never puts the turn back', async () => {
  const h = fixture(running())
  const poll = deferred<{ leadTurn: ApiLeadTurnStatus }>()
  h.overrides.status = () => poll.promise
  const refreshing = h.controller.refresh()
  await h.controller.cancel()
  expect(h.controller.view.turn?.state).toBe('cancelling')
  poll.resolve({ leadTurn: running() })
  await refreshing
  expect(h.controller.view.turn?.state).toBe('cancelling')
  expect(h.controller.view).toMatchObject({ loading: false, busy: false })
  // The next poll reads the turn as before.
  h.overrides.status = async () => ({ leadTurn: { ...running(), state: 'cancelled' } })
  await h.controller.refresh()
  expect(h.controller.view.turn?.state).toBe('cancelled')
})

test('a poll in flight does not wipe that a stop failed', async () => {
  const h = fixture(running())
  const poll = deferred<{ leadTurn: ApiLeadTurnStatus }>()
  h.overrides.status = () => poll.promise
  h.overrides.cancel = async () => {
    throw new Error('Transport unavailable')
  }
  const refreshing = h.controller.refresh()
  await h.controller.cancel()
  poll.resolve({ leadTurn: running() })
  await refreshing
  expect(h.controller.view.notice).toBe('Couldn’t stop this turn. Try again.')
})

const unanswered = () => new Promise<never>(() => undefined)

test('a stop or start whose machine never answers lets go of the turn', async () => {
  const stopping = fixture(running(), { readMs: 5, prepareMs: 5 })
  stopping.overrides.cancel = unanswered
  await stopping.controller.cancel()
  expect(stopping.controller.view.busy).toBe(false)
  expect(stopping.controller.canCancel()).toBe(true)

  for (const step of ['funding', 'start'] as const) {
    const starting = fixture(admitted(), { readMs: 5, prepareMs: 5 })
    starting.overrides[step] = unanswered
    await starting.controller.start(funded())
    expect(starting.controller.view.busy).toBe(false)
    expect(starting.controller.view.notice).toBe('Couldn’t start this turn. Try again.')
  }
})

test('a start whose answer was lost reads whether the turn began', async () => {
  const h = fixture()
  h.overrides.start = async () => {
    throw Object.assign(new Error('RELAY_DISPATCH_TIMEOUT'), { code: 'RELAY_DISPATCH_TIMEOUT' })
  }
  h.overrides.status = async () => ({ leadTurn: running() })
  h.overrides.progress = async (_scope, _intentId, cursor) => ({
    leadTurn: running(),
    events: [],
    nextSequence: cursor,
  })
  await h.controller.start(funded())
  expect(h.controller.view.turn?.state).toBe('running')
  // Nor did it say, before that read, that the turn did not start.
  expect(h.notices).toEqual([])
  expect(h.controller.lastStart).toMatchObject({ step: 'start', code: 'RELAY_DISPATCH_TIMEOUT' })
})

test('a start whose answer was lost, and that cannot be read either, does not say it failed', async () => {
  const h = fixture()
  let offline = false
  h.overrides.start = async () => {
    offline = true
    throw new TypeError('Failed to fetch')
  }
  h.overrides.status = async () => {
    if (offline) throw new TypeError('Failed to fetch')
    return { leadTurn: running() }
  }
  h.overrides.progress = async (_scope, _intentId, cursor) => ({
    leadTurn: running(),
    events: [],
    nextSequence: cursor,
  })
  await h.controller.start(funded())
  // It may be running: only its status is unknown, and it is read again (lead-turn-controls).
  expect(h.notices).not.toContain('Couldn’t start this turn. Try again.')
  expect(h.controller.view.notice).toBe(LEAD_TURN_READ_FAILED_COPY)
  offline = false
  await h.controller.refresh()
  expect(h.controller.view.turn?.state).toBe('running')
  expect(h.controller.view.notice).toBeNull()
})

test('a start that never reached the machine can be started again', async () => {
  const h = fixture()
  h.overrides.start = async () => {
    throw new Error('Failed to fetch')
  }
  await h.controller.start(funded())
  expect(h.controller.view.turn?.state).toBe('prepared')
  expect(h.controller.view.notice).toBe('Couldn’t start this turn. Try again.')
  // Start and its payer show only with the payer that was read.
  expect(h.controller.view.funding?.state).toBe('ready')
  h.overrides.start = async () => ({ leadTurn: running() })
  await h.controller.start(funded())
  expect(h.controller.view.turn?.state).toBe('running')
  expect(h.controller.view.notice).toBeNull()
})

test('a queued turn keeps saying it is queued while it is re-read', async () => {
  const blocked = unpreparedAdmission()
  const waiting = { state: 'queued' as const, expiresAt: '2026-10-08T10:15:00.000Z' }
  const h = fixture(blocked)
  h.overrides.prepare = async () => ({ leadTurn: blocked, machineQueue: waiting })
  h.overrides.status = async () => ({ leadTurn: blocked, machineQueue: waiting })
  await h.controller.prepare()
  const notice = h.controller.view.notice
  expect(notice).toContain('queued')
  const poll = deferred<void>()
  h.overrides.status = async () => {
    await poll.promise
    return { leadTurn: blocked, machineQueue: waiting }
  }
  const refreshing = h.controller.refresh()
  expect(h.controller.view.loading).toBe(true)
  expect(h.controller.view.notice).toBe(notice)
  poll.resolve()
  await refreshing
  expect(h.controller.view.notice).toBe(notice)
})

test('one failed read of the next conversation is as quiet as the first’s was', async () => {
  const h = fixture(running())
  h.overrides.status = async () => {
    throw new Error('offline')
  }
  await h.controller.refresh()
  expect(h.controller.view.notice).toBeNull()
  h.controller.reset(running())
  await h.controller.refresh()
  expect(h.controller.view.notice).toBeNull()
})

test('the polls of a running turn read its payer every 30 s, and every other read goes through', async () => {
  const scope: LeadTurnScope = { workspaceId: 'workspace', channelId: 'channel', audienceEpoch: 0 }
  const binding = {
    executionId: 'exe',
    attemptId: 'att',
    selectionRef: 'msel',
    selectionRevision: 1,
  }
  let clock = Date.parse('2026-10-08T10:00:00Z')
  let answer = funded()
  let reads = 0
  const read = runningTurnFunding(
    async () => {
      reads += 1
      return { funding: answer }
    },
    () => clock
  )
  for (let poll = 0; poll < 12; poll += 1) {
    expect((await read(scope, binding, 'dsp')).funding).toBe(answer)
    clock += 5_000
  }
  expect(reads).toBe(2)
  // A start reads the payer as it is now, and so does another run or attempt.
  await read(scope, binding)
  await read(scope, binding, 'dsp_2')
  await read(scope, { ...binding, attemptId: 'att_2' }, 'dsp_2')
  expect(reads).toBe(5)
  // A disclosure about to lapse is read again, at once.
  answer = { ...funded(), expiresAt: new Date(clock + 40_000).toISOString() } as ApiModelFundingView
  await read(scope, binding, 'dsp_3')
  clock += 25_000
  await read(scope, binding, 'dsp_3')
  expect(reads).toBe(7)
  // A block is never kept.
  answer = { ...funded(), state: 'blocked' } as unknown as ApiModelFundingView
  await read(scope, binding, 'dsp_4')
  await read(scope, binding, 'dsp_4')
  expect(reads).toBe(9)
})

/** A renewed preparation, as a machine that proved the attempt before never started answers. */
const renewed = (): ApiLeadTurnStatus => ({
  ...admitted(),
  executionId: `exe_${'1'.repeat(26)}`,
  attemptId: `att_${'1'.repeat(26)}`,
  selectionRef: `msel_${'d'.repeat(32)}`,
  preparationRef: `prep_${'e'.repeat(32)}`,
  preparationExpiresAt: '2026-10-08T10:05:00Z',
})
const renewedFunding = () => ({
  ...funded(),
  executionId: renewed().executionId!,
  attemptId: renewed().attemptId!,
  selectionRef: renewed().selectionRef!,
  expiresAt: '2026-10-08T10:05:00Z',
})
/** Funding is answered for the attempt it is asked about, as the machine does. */
const fundingByAttempt: LeadTurnPort['funding'] = async (_scope, binding) => ({
  funding: binding.attemptId === renewed().attemptId ? renewedFunding() : funded(),
})

test('a prepared turn whose window passed is prepared again and shows its new payer', async () => {
  const lapsed = { ...admitted(), preparationExpiresAt: '2026-10-08T09:59:59Z' }
  const h = fixture(lapsed)
  h.overrides.prepare = async () => ({ leadTurn: renewed() })
  h.overrides.status = async () => ({ leadTurn: renewed() })
  h.overrides.funding = fundingByAttempt
  expect(h.controller.prepareSkip()).toBeNull()
  expect(await h.controller.prepare()).toBe(true)
  expect(h.calls).toEqual(['prepare', 'status', 'funding'])
  expect(h.controller.view.turn?.attemptId).toBe(renewed().attemptId)
  expect(h.controller.view.funding?.state).toBe('ready')
})

test('a host that cannot prepare a lapsed turn again (10.23.0) says to send again', async () => {
  const lapsed = { ...admitted(), preparationExpiresAt: '2026-10-08T09:59:59Z' }
  const h = fixture(lapsed)
  h.overrides.prepare = async () => ({ leadTurn: lapsed, machineRefusal: 'PI_LEAD_UNAVAILABLE' })
  await h.controller.prepare()
  expect(h.controller.view.setupFailure).toBe('PI_LEAD_DEADLINE_EXPIRED')
  // The poll keeps it: Adea's plain record says only that the turn is prepared.
  await h.controller.refresh()
  expect(h.controller.view.setupFailure).toBe('PI_LEAD_DEADLINE_EXPIRED')
  expect(h.calls).not.toContain('start')
})

test('a start with little time left prepares again first, then sends once', async () => {
  const short = { ...admitted(), preparationExpiresAt: '2026-10-08T10:03:59Z' }
  // Either machine: one renews with new ids, 10.23.0 repeats the answer it gave.
  for (const again of [renewed(), short]) {
    const h = fixture(short)
    h.overrides.prepare = async () => ({ leadTurn: again })
    h.overrides.funding = fundingByAttempt
    await h.controller.start(funded())
    expect(h.calls).toEqual(['prepare', 'funding', 'start'])
    expect(h.controller.view.turn?.state).toBe('running')
    expect(h.controller.lastStart?.code).toBe('STARTED')
  }
  const enough = fixture({ ...admitted(), preparationExpiresAt: '2026-10-08T10:04:00Z' })
  await enough.controller.start(funded())
  expect(enough.calls).toEqual(['funding', 'start'])
})

// The new host names a payer by its account and the preparation's own grant, so preparing again
// changes that name while the payer stays; read whole, every late start said "Payer changed".
test('a turn prepared again keeps its payer when only the grant in its name is new', async () => {
  const owned = (funding: ReturnType<typeof funded>, ownerRef: string) => ({
    ...funding,
    fundingOwner: { ...funding.fundingOwner, ownerRef },
  })
  const start = async (again: string, patch: object = {}) => {
    const h = fixture({ ...admitted(), preparationExpiresAt: '2026-10-08T10:01:00Z' })
    h.overrides.prepare = async () => ({ leadTurn: renewed() })
    h.overrides.funding = async () => ({ funding: { ...owned(renewedFunding(), again), ...patch } })
    await h.controller.start(owned(funded(), 'payer:account/grant-1'))
    return h.controller.lastStart?.code
  }
  expect(await start('payer:account/grant-2')).toBe('STARTED')
  for (const other of ['payer:other/grant-2', 'payer:account-2/grant-2', 'payer:account/x/y'])
    expect(await start(other)).toBe('START_FUNDING_CHANGED')
  for (const patch of [
    { accountRef: 'other' },
    { providerModel: 'other' },
    { authorityRevision: 2 },
  ])
    expect(await start('payer:account/grant-2', patch)).toBe('START_FUNDING_CHANGED')
  // The same preparation read again names the same grant, or its payer did change.
  const h = fixture()
  h.overrides.funding = async () => ({ funding: owned(funded(), 'payer:account/grant-2') })
  await h.controller.start(owned(funded(), 'payer:account/grant-1'))
  expect(h.controller.lastStart?.code).toBe('START_FUNDING_CHANGED')
})

test('a turn prepared again never starts with another payer, or when it already runs', async () => {
  const short = { ...admitted(), preparationExpiresAt: '2026-10-08T10:01:00Z' }
  const changed = fixture(short)
  changed.overrides.prepare = async () => ({ leadTurn: renewed() })
  changed.overrides.funding = async () => ({
    funding: { ...renewedFunding(), accountRef: 'another-account' },
  })
  await changed.controller.start(funded())
  expect(changed.calls).toEqual(['prepare', 'funding'])
  expect(changed.controller.view.requiresNewAdmission).toBe(true)
  expect(changed.controller.lastStart?.code).toBe('START_FUNDING_CHANGED')

  for (const [answer, code] of [
    [{ leadTurn: running() }, 'START_NOT_PREPARED'],
    [{ leadTurn: short, machineRefusal: 'LEAD_TURN_MAYBE_SENT' }, 'LEAD_TURN_MAYBE_SENT'],
  ] as const) {
    const h = fixture(short)
    h.overrides.prepare = async () => answer
    await h.controller.start(funded())
    expect(h.calls).toEqual(['prepare'])
    expect(h.controller.lastStart).toMatchObject({ step: 'prepare', code })
  }
})

test('a start its machine no longer takes is prepared again once, and a lost answer never is', async () => {
  const stale = {
    leadTurn: admitted(),
    machineRefusal: 'PI_LEAD_FUNDING_CONFIRMATION_STALE',
  }
  const h = fixture()
  h.overrides.funding = fundingByAttempt
  h.overrides.prepare = async () => ({ leadTurn: renewed() })
  h.overrides.start = async () => ({ ...stale, leadTurn: h.controller.view.turn! })
  await h.controller.start(funded())
  expect(h.calls).toEqual(['funding', 'start', 'prepare', 'funding', 'start'])
  expect(h.controller.lastStart?.code).toBe('PI_LEAD_FUNDING_CONFIRMATION_STALE')

  const lost = fixture()
  lost.overrides.start = async () => {
    throw new Error('connection lost')
  }
  lost.overrides.status = async () => ({ leadTurn: running() })
  lost.overrides.progress = async () => ({ leadTurn: running(), events: [], nextSequence: 0 })
  await lost.controller.start(funded())
  expect(lost.calls.filter((call) => call === 'start')).toHaveLength(1)
  expect(lost.calls).not.toContain('prepare')
  expect(lost.controller.view.turn?.state).toBe('running')
})

test('a stop that did not go through says so, not that a draft was kept', async () => {
  const h = fixture(running())
  h.overrides.cancel = async () => {
    throw new TypeError('Failed to fetch')
  }
  await h.controller.cancel()
  expect(h.controller.view.notice).toBe('Couldn’t stop this turn. Try again.')
  // The next poll finds it still running: what was asked still did not happen.
  h.overrides.status = async () => ({ leadTurn: running() })
  h.overrides.progress = async (_scope, _intentId, cursor) => ({
    leadTurn: running(),
    events: [],
    nextSequence: cursor,
  })
  await h.controller.refresh()
  expect(h.controller.view.notice).toBe('Couldn’t stop this turn. Try again.')
  // The stop had arrived after all.
  const cancelling = { ...running(), state: 'cancelling' as const }
  h.overrides.status = async () => ({ leadTurn: cancelling })
  h.overrides.progress = async (_scope, _intentId, cursor) => ({
    leadTurn: cancelling,
    events: [],
    nextSequence: cursor,
  })
  await h.controller.refresh()
  expect(h.controller.view.notice).toBeNull()
})

test('a finished turn is re-read for a short while when its answer is not in the chat yet', () => {
  const owed = {
    ...running(),
    state: 'completed' as const,
    reasonCode: 'PUBLICATION_WITHHELD' as const,
    observedAt: '2026-10-08T09:59:30Z',
  }
  expect(leadTurnAnswerOwed(owed, now)).toBe(true)
  // It never polls for ever, for an answer that is in the chat, or for one refused for good.
  expect(leadTurnAnswerOwed(owed, now + 10 * 60_000)).toBe(false)
  expect(leadTurnAnswerOwed({ ...owed, observedAt: undefined }, now)).toBe(false)
  expect(leadTurnAnswerOwed({ ...owed, publishedMessageId: 'message-2' }, now)).toBe(false)
  expect(
    leadTurnAnswerOwed(
      {
        ...owed,
        publicationRefusal: {
          code: 'PI_LEAD_PUBLICATION_REFUSED',
          reasonCode: 'grant_revoked',
          refusalId: 'refusal-1',
        },
      } as ApiLeadTurnStatus,
      now
    )
  ).toBe(false)
  expect(leadTurnAnswerOwed(running(), now)).toBe(false)
})
