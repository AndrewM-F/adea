// Agent automations at scale: formatter caches, single-pass grouping and unchanged-poll
// reconciliation keep 300 rows and their runs from re-projecting, re-formatting or rewriting the
// DOM when a read returns the same data, while changed rows still update in place.
import { afterAll, afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { AgentAutomations } = await import('../../src/agent-automations')
const model = await import('../../src/agent-automations-model')
type Automation = import('../../src/platform').Automation
type AutomationRun = import('../../src/platform').AutomationRun
type AutomationStep = import('../../src/platform').AutomationStep
type AutomationStepRun = import('../../src/platform').AutomationStepRun
type AutomationsService = import('../../src/platform').AutomationsService

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  window.localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const AGENT = { id: 'agent-octy', name: 'Octy', ownsHostAutomations: true }
const DIGEST = `sha256:${'a'.repeat(64)}`
const REVOKED_DIGEST = `sha256:${'b'.repeat(64)}`
const BASE = Date.parse('2025-03-01T10:00:00Z')
const iso = (offset: number) => new Date(BASE + offset).toISOString()
const ZONES = ['America/Puerto_Rico', 'Europe/London', 'America/Los_Angeles', 'UTC']
const CRONS = [
  '0 15 * * 5',
  '0 8 * * *',
  '30 9 * * 1-5',
  '0 9 1 * *',
  '0 */2 * * *',
  '0 8-20/3 * * *',
  '5 4 * 2 1',
]
const COUNT = 300
const RUNS_PER_AUTOMATION = 6
const OPEN_INDEX = 8
const idOf = (index: number) => `uwf_${String(index).padStart(4, '0')}`
const OPEN_ID = idOf(OPEN_INDEX)
const LATEST_RUN_AUTOMATION = 22
const NEXT_RUN_AUTOMATION = 20
const REVOKED_AUTOMATION = 26

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function buildAutomations(): Automation[] {
  return Array.from({ length: COUNT }, (_, index) => {
    const automationId = idOf(index)
    const builtIn = index % 5 === 0
    const scheduled = index % 6 !== 0
    const proposal = scheduled && index % 7 === 0
    const revoked = scheduled && !proposal && index % 11 === 0
    const check = index % 8 === 0
    const steps: AutomationStep[] = [
      ...(check
        ? [
            {
              id: 'ci',
              title: 'Watch CI',
              kind: 'check' as const,
              check: {
                id: 'ci.status',
                inputs: { project: `adea-ai/${automationId}`, ref: 'main' },
              },
              maxAttempts: 1,
            },
          ]
        : []),
      {
        id: 'work',
        title: 'Do the work',
        kind: 'agent' as const,
        prompt: 'Do the work',
        maxAttempts: 1,
      },
      ...(index % 2 === 0
        ? [{ id: 'ship', title: 'Ship it', kind: 'approval' as const, maxAttempts: 1 }]
        : []),
    ]
    return {
      automationId,
      version: 2,
      specDigest: DIGEST,
      updatedAt: iso(index * 60_000),
      ...(builtIn ? { builtIn: true as const } : {}),
      ...(index % 9 === 0 ? { webhook: { configuredAt: iso(index * 60_000) } } : {}),
      ...(proposal
        ? {}
        : scheduled
          ? {
              approval: {
                version: revoked ? 1 : 2,
                specDigest: revoked ? REVOKED_DIGEST : DIGEST,
                approvedAt: iso(index * 60_000),
              },
            }
          : {}),
      ...(scheduled && !proposal && !revoked
        ? { nextRunAt: iso(((index % 24) + 1) * 3_600_000 + index * 60_000) }
        : {}),
      spec: {
        name: `Automation ${String(index).padStart(4, '0')}`,
        ...(index % 3 === 0 ? { description: `Automation ${index} description` } : {}),
        inputs: [],
        steps,
        ...(scheduled
          ? {
              schedule: {
                cron: CRONS[index % CRONS.length]!,
                timeZone: ZONES[index % ZONES.length]!,
                overlap: index % 2 === 0 ? ('skip' as const) : ('queue' as const),
                ...(index % 4 === 0 ? { expireAfterMinutes: 60 } : {}),
              },
            }
          : {}),
        maxConcurrentRuns: 1,
      },
    }
  })
}

function buildRuns(automations: readonly Automation[]) {
  const all: AutomationRun[] = []
  const recent = new Map<string, AutomationRun[]>()
  for (const [index, automation] of automations.entries()) {
    const automationId = automation.automationId
    const hasCheck = index % 8 === 0
    const list: AutomationRun[] = []
    for (let r = 0; r < RUNS_PER_AUTOMATION; r += 1) {
      const kind = (index + r) % 5
      const state: AutomationRun['state'] =
        kind === 0 ? 'failed' : kind === 3 ? 'skipped' : kind === 4 ? 'cancelled' : 'succeeded'
      const at = iso(r * 3_600_000 + index * 60_000)
      const finishedAt = iso(r * 3_600_000 + index * 60_000 + 45_000)
      const succeeded = state === 'succeeded'
      const steps: AutomationStepRun[] = [
        ...(hasCheck
          ? [
              {
                stepId: 'ci',
                kind: 'check' as const,
                verdict:
                  (index + r) % 3 === 0
                    ? ('quiet' as const)
                    : (index + r) % 3 === 1
                      ? ('actionable' as const)
                      : ('failure' as const),
                state: 'succeeded' as const,
                attempts: 1,
                finishedAt: iso(r * 3_600_000 + index * 60_000 + 20_000),
              },
            ]
          : []),
        {
          stepId: 'work',
          kind: 'agent' as const,
          state: state === 'failed' ? ('failed' as const) : ('succeeded' as const),
          attempts: 1,
          ...(state === 'failed' ? { failureCode: 'STEP_AGENT_FAILED' } : {}),
          ...(succeeded ? { outputReference: `task:tsk_${index}_${r}` } : {}),
        },
        ...(index % 2 === 0
          ? [
              {
                stepId: 'ship',
                kind: 'approval' as const,
                state: 'succeeded' as const,
                attempts: 0,
              },
            ]
          : []),
      ]
      list.push({
        runId: `${automationId}-run-${r}`,
        automationId,
        version: 2,
        trigger: r % 2 === 0 ? 'schedule' : 'manual',
        state,
        createdAt: at,
        updatedAt: iso(r * 3_600_000 + index * 60_000 + 30_000),
        scheduledFor: at,
        finishedAt,
        ...(state === 'skipped'
          ? { skipReason: r % 2 === 0 ? ('precheck' as const) : ('expired' as const) }
          : {}),
        ...(state === 'failed' ? { failure: { stepId: 'work', code: 'STEP_FAILED' } } : {}),
        steps,
      })
    }
    all.push(...list)
    recent.set(automationId, list.toReversed())
  }
  return { all, recent }
}

const baseAutomations = buildAutomations()
const baseRuns = buildRuns(baseAutomations)

function counted<T>(values: readonly T[]) {
  let reads = 0
  const methods: Record<string, number> = {}
  const tracked = new Set([
    'map',
    'filter',
    'toSorted',
    'sort',
    'find',
    'some',
    'flatMap',
    'slice',
    'reduce',
    'forEach',
    'findIndex',
  ])
  const proxy = new Proxy([...values] as T[], {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) reads += 1
      if (typeof prop === 'string' && tracked.has(prop)) methods[prop] = (methods[prop] ?? 0) + 1
      return Reflect.get(target, prop, receiver)
    },
  }) as unknown as readonly T[]
  return {
    proxy,
    reset() {
      reads = 0
      for (const key of Object.keys(methods)) delete methods[key]
    },
    stats() {
      return { reads, methods: { ...methods } }
    },
  }
}

type Dataset = {
  list: readonly Automation[]
  runs: readonly AutomationRun[]
  openRuns: readonly AutomationRun[]
  listCounter: ReturnType<typeof counted<Automation>>
  runsCounter: ReturnType<typeof counted<AutomationRun>>
  openCounter: ReturnType<typeof counted<AutomationRun>>
}

function makeDataset(mutate?: (list: Automation[], runs: AutomationRun[]) => void): Dataset {
  const list = structuredClone(baseAutomations) as Automation[]
  const runs = structuredClone(baseRuns.all) as AutomationRun[]
  mutate?.(list, runs)
  const openRuns = structuredClone(baseRuns.recent.get(OPEN_ID) ?? []) as AutomationRun[]
  const listCounter = counted(list)
  const runsCounter = counted(runs)
  const openCounter = counted(openRuns)
  return {
    list: listCounter.proxy,
    runs: runsCounter.proxy,
    openRuns: openCounter.proxy,
    listCounter,
    runsCounter,
    openCounter,
  }
}

function createService(state: { dataset: Dataset }, calls: string[] = []): AutomationsService {
  return {
    available: async () => true,
    list: async () => {
      calls.push('list')
      return state.dataset.list
    },
    save: async () => {
      throw new Error('not used')
    },
    approve: async (_workspace, automationId, version, grant) => {
      calls.push(`approve:${automationId}:${version}:${grant}`)
      const current = state.dataset.list.find((entry) => entry.automationId === automationId)
      return {
        ...(current ?? baseAutomations[0]!),
        approval:
          grant === 'unattended' ? { version, specDigest: DIGEST, approvedAt: iso(0) } : undefined,
      }
    },
    run: async () => {
      throw new Error('not used')
    },
    runs: async (_workspace, automationId) => {
      calls.push(automationId === undefined ? 'runs' : `runs:${automationId}`)
      if (automationId === undefined) return state.dataset.runs
      if (automationId === OPEN_ID) return state.dataset.openRuns
      return []
    },
    cancel: async () => {
      throw new Error('not used')
    },
    pause: async () => {
      throw new Error('not used')
    },
    resume: async () => {
      throw new Error('not used')
    },
    decide: async () => {
      throw new Error('not used')
    },
    enableWebhook: async () => {
      throw new Error('not used')
    },
    disableWebhook: async () => {
      throw new Error('not used')
    },
    webhookEndpoint: async () => {
      throw new Error('not used')
    },
    stepWorker: async () => ({ enabled: true, worktreeId: 'wt_1' }),
    setStepWorker: async () => {
      throw new Error('not used')
    },
    checkouts: async () => [{ worktreeId: 'wt_1', label: 'adea' }],
    remove: async () => undefined,
  } as unknown as AutomationsService
}

function captureIntervals() {
  const ticks: { run: () => unknown; ms: number }[] = []
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((run: () => unknown, ms = 0) => {
    ticks.push({ run, ms })
    return ticks.length as unknown as ReturnType<typeof setInterval>
  }) as unknown as typeof setInterval
  globalThis.clearInterval = (() => undefined) as typeof clearInterval
  return {
    ticks,
    restore() {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
    },
  }
}

const LOCALE_METHODS = ['toLocaleTimeString', 'toLocaleDateString', 'toLocaleString'] as const
const ARRAY_METHODS = ['map', 'filter', 'flatMap', 'toSorted', 'sort'] as const

function instrumentOperations() {
  let active = true
  const counts = {
    intl: 0,
    locale: 0,
    largeScans: 0,
    largeSortCalls: 0,
    largeSorts: 0,
    largeMethods: {} as Record<string, number>,
  }
  const originalDtf = Intl.DateTimeFormat
  const dtfDescriptor = Object.getOwnPropertyDescriptor(Intl, 'DateTimeFormat')!
  const wrappedDtf = new Proxy(originalDtf, {
    construct(target, args, newTarget) {
      if (active) counts.intl += 1
      return Reflect.construct(target, args, newTarget)
    },
    apply(target, thisArg, args) {
      if (active) counts.intl += 1
      return Reflect.apply(target, thisArg, args)
    },
  })
  Object.defineProperty(Intl, 'DateTimeFormat', {
    value: wrappedDtf,
    configurable: true,
    writable: true,
  })
  const localeSpies = LOCALE_METHODS.map((name) => {
    const original = Date.prototype[name] as (...args: unknown[]) => string
    return spyOn(Date.prototype, name).mockImplementation(function (
      this: Date,
      ...args: unknown[]
    ) {
      if (active) counts.locale += 1
      return original.apply(this, args)
    } as never)
  })
  const arraySpies = ARRAY_METHODS.map((name) => {
    const original = (
      Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
    )[name]!
    return spyOn(Array.prototype, name).mockImplementation(function (
      this: unknown[],
      ...args: unknown[]
    ) {
      if (active && this.length >= 50) {
        counts.largeScans += this.length
        counts.largeSortCalls += 1
        counts.largeMethods[name] = (counts.largeMethods[name] ?? 0) + 1
        if (name === 'sort' || name === 'toSorted') counts.largeSorts += 1
      }
      return original.apply(this, args)
    } as never)
  })
  return {
    counts,
    pause() {
      active = false
    },
    reset() {
      active = true
      counts.intl = 0
      counts.locale = 0
      counts.largeScans = 0
      counts.largeSortCalls = 0
      counts.largeSorts = 0
      counts.largeMethods = {}
    },
    restore() {
      active = false
      Object.defineProperty(Intl, 'DateTimeFormat', dtfDescriptor)
      for (const spy of localeSpies) spy.mockRestore()
      for (const spy of arraySpies) spy.mockRestore()
    },
  }
}

async function mountView(
  service: AutomationsService,
  links: Readonly<{
    onOpenTask?: (taskId: string) => void
    onOpenSession?: (runtimeSessionId: string) => void
  }> = {}
) {
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <AgentAutomations
        service={service}
        workspaceId={WORKSPACE}
        agent={AGENT}
        header={<div data-test-header="">Background work on</div>}
        {...links}
      />
    ),
    container
  )
  await settle()
  return container
}

// ---- Pure model -----------------------------------------------------------------------------

describe('agent automations model caching and reconciliation', () => {
  test('zonedTime reuses one formatter per zone and mode, keeping exact output', () => {
    const operations = instrumentOperations()
    const dates = Array.from(
      { length: 24 },
      (_, index) => new Date(Date.UTC(2025, 2, 1 + index, 12, 0))
    )
    const zones = ['Pacific/Chatham', 'Australia/Eucla']
    const outputs: string[] = []
    try {
      operations.reset()
      for (const zone of zones)
        for (const at of dates)
          for (const withZone of [true, false]) outputs.push(model.zonedTime(at, zone, withZone))
      // 2 zones × 2 modes = at most 4 Intl formatters for 96 calls.
      expect(operations.counts.intl).toBeLessThanOrEqual(4)
    } finally {
      operations.restore()
    }
    const expected: string[] = []
    for (const zone of zones)
      for (const at of dates)
        for (const withZone of [true, false])
          expected.push(
            new Intl.DateTimeFormat('en-US', {
              timeZone: zone,
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              ...(withZone ? { timeZoneName: 'short' as const } : {}),
            }).format(at)
          )
    expect(outputs).toEqual(expected)
    // An unknown zone still falls back to the local reading.
    const fallback = new Date('2025-03-01T12:00:00Z')
    expect(model.zonedTime(fallback, 'Not/AZone')).toBe(fallback.toLocaleString())
    expect(model.zonedTime('not-a-date', 'UTC')).toBe('Invalid Date')
  })

  test('nextOccurrences reuses its wall clock formatter per zone', () => {
    const operations = instrumentOperations()
    const schedule = { cron: '30 9 * * *', timeZone: 'Asia/Kathmandu' }
    const after = new Date('2026-03-28T12:00:00Z')
    const outputs: string[][] = []
    try {
      operations.reset()
      for (let call = 0; call < 8; call += 1)
        outputs.push(model.nextOccurrences(schedule, after, 3).map((at) => at.toISOString()))
      expect(operations.counts.intl).toBeLessThanOrEqual(1)
    } finally {
      operations.restore()
    }
    const expected = [
      '2026-03-29T03:45:00.000Z',
      '2026-03-30T03:45:00.000Z',
      '2026-03-31T03:45:00.000Z',
    ]
    for (const output of outputs) expect(output).toEqual(expected)
  })

  test('reconcileRecords keeps unchanged records and lists, replacing only what changed', () => {
    const key = (entry: Automation) => entry.automationId
    const first = structuredClone(baseAutomations) as Automation[]
    const same = structuredClone(baseAutomations) as Automation[]
    const list = counted(first)
    const fresh = counted(same)
    expect(model.reconcileRecords(undefined, fresh.proxy, key)).toBe(fresh.proxy)
    expect(model.reconcileRecords(list.proxy, fresh.proxy, key)).toBe(list.proxy)
    // One linear pass over the fresh list; no map/filter/sort rebuild.
    expect(fresh.stats().reads).toBeLessThanOrEqual(COUNT)
    expect(fresh.stats().methods).toEqual({})

    const changed = structuredClone(baseAutomations) as Automation[]
    changed[NEXT_RUN_AUTOMATION] = {
      ...changed[NEXT_RUN_AUTOMATION]!,
      nextRunAt: iso(12 * 3_600_000),
    }
    const nextFresh = counted(changed)
    const reconciled = model.reconcileRecords(first, nextFresh.proxy, key)
    expect(reconciled).not.toBe(first)
    expect(reconciled[NEXT_RUN_AUTOMATION]).toBe(changed[NEXT_RUN_AUTOMATION])
    for (const [index, entry] of reconciled.entries())
      if (index !== NEXT_RUN_AUTOMATION) expect(entry).toBe(first[index])
    expect(nextFresh.stats().reads).toBeLessThanOrEqual(COUNT + 2)

    // Reordered, added and removed records still reuse the unchanged records by id.
    const reordered = counted([structuredClone(first[1]!), structuredClone(first[0]!)])
    const reused = model.reconcileRecords(first, reordered.proxy, key)
    expect(reused[0]).toBe(first[1])
    expect(reused[1]).toBe(first[0])
    const added = counted([...structuredClone(first), structuredClone(first[0]!)])
    expect(model.reconcileRecords(first, added.proxy, key)).toHaveLength(first.length + 1)
    const removed = model.reconcileRecords(first.slice(1), first, key)
    expect(removed).toHaveLength(first.length)
    expect(removed[0]).toBe(first[0])

    const empty: Automation[] = []
    expect(model.reconcileRecords(empty, [], key)).toBe(empty)
    expect(model.reconcileRecords([], first, key)).toHaveLength(COUNT)
    expect(model.sameData({ a: 1, b: [1, { c: 2 }] }, { a: 1, b: [1, { c: 2 }] })).toBe(true)
    expect(model.sameData({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(model.sameData([1, 2], [1, 2, 3])).toBe(false)
  })

  test('groupAutomations dedupes last-value-first-position and sorts each group', () => {
    const one = {
      ...baseAutomations[0]!,
      automationId: 'same',
      spec: { ...baseAutomations[0]!.spec, name: 'Zed' },
    }
    const two = {
      ...baseAutomations[1]!,
      automationId: 'same',
      spec: { ...baseAutomations[1]!.spec, name: 'Alpha' },
    }
    const builtIn = {
      ...baseAutomations[2]!,
      automationId: 'built',
      builtIn: true as const,
      spec: { ...baseAutomations[2]!.spec, name: 'Mid' },
    }
    const other = {
      ...baseAutomations[3]!,
      automationId: 'other',
      spec: { ...baseAutomations[3]!.spec, name: 'Beta' },
    }
    const grouped = model.groupAutomations([one, builtIn, two, other])
    expect(grouped.builtIn.map((entry) => entry.automationId)).toEqual(['built'])
    expect(grouped.yours.map((entry) => entry.automationId)).toEqual(['same', 'other'])
    // The duplicate id keeps the last value, in its first position.
    expect(grouped.yours[0]!.spec.name).toBe('Alpha')
  })

  test('scheduleText keeps every cadence wording and cron fallback', () => {
    const cases: Array<[string, string]> = [
      ['0 8 * * *', 'Every day · 8:00 AM'],
      ['30 9 * * 1-5', 'Weekdays · 9:30 AM'],
      ['0 15 * * 5', 'Fridays · 3:00 PM'],
      ['0 9 1 * *', '1st of the month · 9:00 AM'],
      ['0 8-20/3 * * *', 'Every 3 hours · 8:00 AM to 8:00 PM'],
      ['0 */2 * * *', 'Every 2 hours'],
      ['5 4 * 2 1', '5 4 * 2 1'],
      [' 5 4 * 2 1 ', ' 5 4 * 2 1 '],
      ['0 * * * *', 'Every hour'],
      ['15 * * * *', 'Every hour at :15'],
    ]
    for (const [cron, text] of cases) expect(model.scheduleText({ cron })).toBe(text)
    for (const [cron] of cases)
      expect(model.scheduleText({ cron })).toBe(model.scheduleText({ cron }))
  })
})

// ---- Component at scale ---------------------------------------------------------------------

describe('agent automations at 300 automations', () => {
  test('mount formats with cached formatters and groups in one sorted pass', async () => {
    const operations = instrumentOperations()
    const intervals = captureIntervals()
    const state = { dataset: makeDataset() }
    const service = createService(state)
    try {
      operations.reset()
      const container = await mountView(service)
      const counts = { ...operations.counts }
      operations.pause()
      const rows = [...container.querySelectorAll<HTMLElement>('[data-automation-row]')]
      expect(rows).toHaveLength(COUNT)
      const expectedBuiltIn = Array.from({ length: COUNT }, (_, index) => index)
        .filter((index) => index % 5 === 0)
        .map(idOf)
      const expectedYours = Array.from({ length: COUNT }, (_, index) => index)
        .filter((index) => index % 5 !== 0)
        .map(idOf)
      expect(rows.map((row) => row.getAttribute('data-automation-row'))).toEqual([
        ...expectedBuiltIn,
        ...expectedYours,
      ])
      expect(
        [...container.querySelectorAll('[data-automation-group]')].map((group) =>
          group.getAttribute('data-automation-group')
        )
      ).toEqual(['Built in', 'Yours'])
      expect(
        container.querySelector('[data-automation-group="Yours"] button')?.textContent
      ).toContain(`Yours · ${expectedYours.length}`)

      const open = baseAutomations[OPEN_INDEX]!
      const openRow = container.querySelector(`[data-automation-row="${OPEN_ID}"]`)!
      expect(openRow.textContent).toContain('Automation 0008')
      expect(openRow.textContent).toContain(
        `Next ${model.zonedTime(open.nextRunAt!, open.spec.schedule!.timeZone)} · ${model.scheduleText(open.spec.schedule!)}`
      )
      const proposalRow = container.querySelector(`[data-automation-row="${idOf(7)}"]`)!
      expect(proposalRow.textContent).toContain('Off · ')
      expect(proposalRow.textContent).toContain('Proposed')
      expect(proposalRow.getAttribute('aria-current')).toBeNull()

      // 4 zones and 2 modes at most, not one formatter per row (195 in the uncached code).
      expect(counts.intl).toBeLessThanOrEqual(8)
      expect(counts.locale).toBe(0)
      expect(counts.largeSorts).toBeLessThanOrEqual(2)
      expect(counts.largeScans).toBeLessThanOrEqual(COUNT)
    } finally {
      operations.restore()
      dispose?.()
      dispose = undefined
      intervals.restore()
    }
  })

  test('an unchanged poll keeps rows, DOM, focus and projections with a linear read', async () => {
    const operations = instrumentOperations()
    const intervals = captureIntervals()
    const calls: string[] = []
    const state = { dataset: makeDataset() }
    const service = createService(state, calls)
    try {
      operations.reset()
      const container = await mountView(service)
      const rowsBefore = [...container.querySelectorAll<HTMLElement>('[data-automation-row]')]
      expect(rowsBefore).toHaveLength(COUNT)
      const row = container.querySelector<HTMLButtonElement>(
        `[data-automation-row="${idOf(NEXT_RUN_AUTOMATION)}"]`
      )!
      row.focus()
      const htmlBefore = container.innerHTML
      const textBefore = container.textContent
      const listCallsBefore = calls.filter((call) => call === 'list').length

      const next = makeDataset()
      state.dataset = next
      next.listCounter.reset()
      next.runsCounter.reset()
      operations.reset()
      const records: MutationRecord[] = []
      const observer = new MutationObserver((entries) => records.push(...entries))
      observer.observe(container, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      })
      const listTick = intervals.ticks.find((entry) => entry.ms === 30_000)
      expect(listTick).toBeDefined()
      listTick!.run()
      await settle()
      records.push(...observer.takeRecords())
      observer.disconnect()
      const counts = { ...operations.counts }
      const listStats = next.listCounter.stats()
      const runStats = next.runsCounter.stats()
      operations.pause()

      expect(calls.filter((call) => call === 'list').length).toBeGreaterThan(listCallsBefore)
      // One linear equality pass over the fresh arrays: no map/filter/sort, no formatter, no DOM.
      expect(listStats.reads).toBeLessThanOrEqual(COUNT)
      expect(runStats.reads).toBeLessThanOrEqual(baseRuns.all.length)
      expect(listStats.methods).toEqual({})
      expect(runStats.methods).toEqual({})
      expect(counts.intl).toBe(0)
      expect(counts.locale).toBe(0)
      expect(counts.largeScans).toBe(0)
      expect(counts.largeSorts).toBe(0)
      expect(records).toHaveLength(0)
      expect(container.innerHTML).toBe(htmlBefore)
      expect(container.textContent).toBe(textBefore)
      expect([...container.querySelectorAll('[data-automation-row]')]).toEqual(rowsBefore)
      expect(document.activeElement).toBe(row)
    } finally {
      operations.restore()
      dispose?.()
      dispose = undefined
      intervals.restore()
    }
  })

  test('a status and schedule update rewrites only the changed rows in place', async () => {
    const operations = instrumentOperations()
    const intervals = captureIntervals()
    const state = { dataset: makeDataset() }
    const service = createService(state)
    try {
      operations.reset()
      const container = await mountView(service)
      const rowsBefore = [...container.querySelectorAll<HTMLElement>('[data-automation-row]')]
      const byIdBefore = new Map(
        rowsBefore.map((row) => [row.getAttribute('data-automation-row')!, row])
      )
      const htmlBefore = new Map(
        rowsBefore.map((row) => [row.getAttribute('data-automation-row')!, row.outerHTML])
      )
      expect(rowsBefore).toHaveLength(COUNT)
      const changedRow = byIdBefore.get(idOf(NEXT_RUN_AUTOMATION))!
      const focusTarget = changedRow as HTMLButtonElement
      focusTarget.focus()

      const nextNextRunAt = iso(12 * 3_600_000 + NEXT_RUN_AUTOMATION * 60_000)
      const next = makeDataset((list, runs) => {
        list[NEXT_RUN_AUTOMATION] = {
          ...list[NEXT_RUN_AUTOMATION]!,
          nextRunAt: nextNextRunAt,
        }
        list[REVOKED_AUTOMATION] = { ...list[REVOKED_AUTOMATION]!, approval: undefined }
        const latestIndex = runs.findIndex(
          (entry) => entry.runId === `${idOf(LATEST_RUN_AUTOMATION)}-run-5`
        )
        expect(latestIndex).toBeGreaterThanOrEqual(0)
        runs[latestIndex] = {
          ...runs[latestIndex]!,
          state: 'failed',
          failure: { stepId: 'work', code: 'STEP_FAILED' },
          steps: runs[latestIndex]!.steps?.map((step) =>
            step.stepId === 'work'
              ? { ...step, state: 'failed' as const, failureCode: 'STEP_AGENT_FAILED' }
              : step
          ),
        }
      })
      state.dataset = next
      next.listCounter.reset()
      next.runsCounter.reset()
      operations.reset()
      const records: MutationRecord[] = []
      const observer = new MutationObserver((entries) => records.push(...entries))
      observer.observe(container, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      })
      const listTick = intervals.ticks.find((entry) => entry.ms === 30_000)!
      listTick.run()
      await settle()
      records.push(...observer.takeRecords())
      observer.disconnect()
      const counts = { ...operations.counts }
      const listStats = next.listCounter.stats()
      const runStats = next.runsCounter.stats()
      operations.pause()

      const rowsAfter = [...container.querySelectorAll<HTMLElement>('[data-automation-row]')]
      expect(rowsAfter).toHaveLength(COUNT)
      rowsAfter.forEach((row, index) => expect(row).toBe(rowsBefore[index]))
      const changedIds = new Set([
        idOf(NEXT_RUN_AUTOMATION),
        idOf(REVOKED_AUTOMATION),
        idOf(LATEST_RUN_AUTOMATION),
      ])
      for (const row of rowsAfter) {
        const id = row.getAttribute('data-automation-row')!
        if (changedIds.has(id)) expect(row.outerHTML).not.toBe(htmlBefore.get(id)!)
        else expect(row.outerHTML).toBe(htmlBefore.get(id)!)
      }

      const scheduled = baseAutomations[NEXT_RUN_AUTOMATION]!
      const schedule = scheduled.spec.schedule!
      expect(byIdBefore.get(idOf(NEXT_RUN_AUTOMATION))!.textContent).toContain(
        `Next ${model.zonedTime(nextNextRunAt, schedule.timeZone)} · ${model.scheduleText(schedule)}`
      )
      const revoked = byIdBefore.get(idOf(REVOKED_AUTOMATION))!
      expect(revoked.textContent).toContain('Off · ')
      expect(revoked.textContent).toContain('Proposed')
      const latest = byIdBefore.get(idOf(LATEST_RUN_AUTOMATION))!
      expect(latest.querySelector('[data-automation-last]')?.textContent).toContain(
        'Failed · The agent failed'
      )
      expect(document.activeElement).toBe(focusTarget)

      expect(counts.intl).toBe(0)
      expect(counts.locale).toBe(0)
      expect(counts.largeSorts).toBeLessThanOrEqual(2)
      expect(counts.largeScans).toBeLessThanOrEqual(COUNT * 2)
      expect(records.length).toBeGreaterThan(0)
      expect(records.length).toBeLessThanOrEqual(64)
      expect(listStats.reads).toBeLessThanOrEqual(COUNT + 8)
      expect(runStats.reads).toBeLessThanOrEqual(baseRuns.all.length + 8)
    } finally {
      operations.restore()
      dispose?.()
      dispose = undefined
      intervals.restore()
    }
  })

  test('an unchanged list still tells the last run by today, past midnight and in another time zone', async () => {
    const zone = process.env.TZ
    process.env.TZ = 'UTC'
    const state = { dataset: makeDataset() }
    const last = baseRuns.recent.get(OPEN_ID)![0]!
    const at = new Date(last.createdAt)
    const evening = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), 23, 59)
    setSystemTime(evening)
    const intervals = captureIntervals()
    // The clock and the next read of the same list, as they come while the panel is open.
    const pass = async (time: number) => {
      setSystemTime(time)
      for (const { run } of intervals.ticks) void run()
      await settle()
    }
    try {
      const container = await mountView(createService(state))
      const row = () => container.querySelector(`[data-automation-row="${OPEN_ID}"]`)!
      const shown = () => row().querySelector('[data-automation-last]')!.textContent
      const before = row()
      expect(shown()).toMatch(/\d:\d\d [AP]M/u)
      await pass(evening + 120_000)
      expect(shown()).not.toMatch(/\d:\d\d/u)
      expect(shown()).toContain(`Mar ${at.getUTCDate()}`)
      await pass(evening)
      const utc = shown()
      process.env.TZ = 'America/Puerto_Rico'
      await pass(evening + 15_000)
      expect(shown()).toMatch(/\d:\d\d [AP]M/u)
      expect(shown()).not.toBe(utc)
      expect(row()).toBe(before)
    } finally {
      dispose?.()
      dispose = undefined
      intervals.restore()
      setSystemTime()
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  test('selection, runs and the delete dialog keep exact content, focus and actions', async () => {
    const operations = instrumentOperations()
    const intervals = captureIntervals()
    const opened: string[] = []
    const calls: string[] = []
    const state = { dataset: makeDataset() }
    const service = createService(state, calls)
    try {
      operations.reset()
      const container = await mountView(service, { onOpenTask: (id) => opened.push(id) })
      expect(container.querySelectorAll('[data-automation-row]')).toHaveLength(COUNT)
      // The list is mounted; selection must not re-project it or construct per-run formatters.
      state.dataset.listCounter.reset()
      state.dataset.openCounter.reset()
      operations.reset()
      const row = container.querySelector<HTMLButtonElement>(`[data-automation-row="${OPEN_ID}"]`)!
      row.focus()
      row.click()
      await settle()
      const counts = { ...operations.counts }
      const listStats = state.dataset.listCounter.stats()
      operations.pause()

      const detail = container.querySelector(`[data-agent-automation-detail="${OPEN_ID}"]`)!
      expect(detail).not.toBeNull()
      const heading = container.querySelector('[data-automation-heading]')!
      expect(heading.textContent).toBe('Automation 0008')
      expect(document.activeElement).toBe(heading)
      const automation = baseAutomations[OPEN_INDEX]!
      const schedule = automation.spec.schedule!
      expect(detail.textContent).toContain(`${model.scheduleText(schedule)}, ${schedule.timeZone}`)
      expect(
        detail.querySelector('[data-automation-next]')?.textContent?.split(' · ')
      ).toHaveLength(3)
      expect(detail.textContent).toContain('Octy · this computer')
      expect(detail.textContent).toContain('adea')
      const check = detail.querySelector('[data-automation-check="ci"]')!
      expect(check.textContent).toContain('CI status')
      expect(check.textContent).toContain('Latest CI pipeline of adea-ai/uwf_0008 · main')
      expect(check.getAttribute('data-check-verdict')).toBe('actionable')
      expect(check.textContent).toContain('Actionable')

      const runLinks = [...detail.querySelectorAll<HTMLButtonElement>('[data-run-link="task"]')]
      expect(runLinks.length).toBeGreaterThan(0)
      runLinks[0]!.click()
      expect(opened).toEqual(['tsk_8_4'])

      const deleteButton = container.querySelector<HTMLButtonElement>(
        '[aria-label="Delete automation"]'
      )!
      deleteButton.click()
      await settle()
      const dialog = document.querySelector('[data-automation-delete]')!
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).toContain('Delete Automation 0008?')
      expect(dialog.textContent).toContain('It will not run again')
      const cancel = [...dialog.querySelectorAll('button')].find(
        (entry) => entry.textContent?.trim() === 'Cancel'
      )!
      cancel.click()
      await settle()
      expect(document.querySelector('[data-automation-delete]')).toBeNull()
      expect(container.querySelector(`[data-agent-automation-detail="${OPEN_ID}"]`)).not.toBeNull()

      const back = container.querySelector<HTMLButtonElement>('[aria-label="Back to automations"]')!
      back.click()
      await settle()
      expect(container.querySelector('[data-agent-automation-detail]')).toBeNull()
      expect(container.querySelectorAll('[data-automation-row]')).toHaveLength(COUNT)

      // Only the detail's runs template and one wall clock formatter are touched; the cached
      // schedule formatters and the list are not scanned again.
      expect(counts.intl).toBeLessThanOrEqual(2)
      expect(counts.locale).toBe(0)
      expect(listStats.reads).toBeLessThanOrEqual(16)
      expect(listStats.methods.filter).toBeUndefined()
      expect(listStats.methods.map).toBeUndefined()
      expect(listStats.methods.toSorted).toBeUndefined()
    } finally {
      operations.restore()
      dispose?.()
      dispose = undefined
      intervals.restore()
    }
  })
})
