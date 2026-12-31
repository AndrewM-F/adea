import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AutomationsPane } = await import('../../src/automations-pane')
type Automation = import('../../src/platform').Automation
type Run = import('../../src/platform').AutomationRun
type Service = import('../../src/platform').AutomationsService

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const BASE = Date.parse('2026-12-15T10:00:00Z')
const iso = (offset: number) => new Date(BASE + offset).toISOString()

const automations: Automation[] = Array.from({ length: 120 }, (_, index) => ({
  automationId: `uwf_${String(index).padStart(3, '0')}`,
  version: 2,
  specDigest: `sha256:${'a'.repeat(64)}`,
  updatedAt: iso(index * 60_000),
  ...(index % 3 !== 0
    ? {
        nextRunAt: iso((index + 1) * 3_600_000),
        approval: {
          version: 2,
          specDigest: `sha256:${'a'.repeat(64)}`,
          approvedAt: iso(index * 60_000),
        },
      }
    : {}),
  spec: {
    name: `Automation ${String(index).padStart(3, '0')}`,
    inputs: [],
    steps: [
      { id: 'work', title: 'Work', kind: 'agent', prompt: 'Do the work', maxAttempts: 1 },
      { id: 'ship', title: 'Ship it', kind: 'approval', maxAttempts: 1 },
    ],
    ...(index % 3 !== 0
      ? { schedule: { cron: '0 9 * * 1-5', timeZone: 'Europe/London', overlap: 'skip' as const } }
      : {}),
    maxConcurrentRuns: 1,
  },
}))

const makeRuns = (automationId: string): Run[] =>
  Array.from({ length: 24 }, (_, index) => {
    const running = index === 0
    return {
      runId: `${automationId}-run-${String(index).padStart(3, '0')}`,
      automationId,
      version: 2,
      trigger: index % 2 === 0 ? ('schedule' as const) : ('manual' as const),
      state: running ? ('running' as const) : ('succeeded' as const),
      createdAt: iso(index * 300_000),
      updatedAt: iso(index * 300_000 + 60_000),
      ...(running ? {} : { finishedAt: iso(index * 300_000 + 45_000) }),
      steps: [
        {
          stepId: 'work',
          kind: 'agent' as const,
          state: running ? ('running' as const) : ('succeeded' as const),
          attempts: 1,
          ...(running
            ? {}
            : {
                startedAt: iso(index * 300_000 + 1000),
                finishedAt: iso(index * 300_000 + 1500),
              }),
        },
        {
          stepId: 'ship',
          kind: 'approval' as const,
          state: running ? ('pending' as const) : ('succeeded' as const),
          attempts: 0,
          ...(running
            ? {}
            : {
                startedAt: iso(index * 300_000 + 2000),
                finishedAt: iso(index * 300_000 + 2500),
              }),
        },
      ],
    }
  })

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const zoneAutomation: Automation = {
  automationId: 'uwf_zone',
  version: 2,
  specDigest: `sha256:${'a'.repeat(64)}`,
  updatedAt: '2026-12-15T10:00:00Z',
  spec: {
    name: 'Zone check',
    inputs: [],
    steps: [{ id: 'work', title: 'Work', kind: 'agent', prompt: 'Check', maxAttempts: 1 }],
    maxConcurrentRuns: 1,
  },
}

const zoneRuns = (): Run[] => [
  {
    runId: 'zone-run-1',
    automationId: 'uwf_zone',
    version: 2,
    trigger: 'manual',
    state: 'running',
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:00Z',
  },
  {
    runId: 'zone-run-2',
    automationId: 'uwf_zone',
    version: 2,
    trigger: 'manual',
    state: 'succeeded',
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:00Z',
    finishedAt: '2026-12-15T10:00:00Z',
    steps: [
      {
        stepId: 'work',
        kind: 'agent',
        state: 'succeeded',
        attempts: 1,
        startedAt: '2026-12-15T10:00:00Z',
        finishedAt: '2026-12-15T10:00:00Z',
      },
    ],
  },
]

function mount(
  runsFor: (automationId: string) => Run[],
  calls: string[],
  list: readonly Automation[] = automations
) {
  const service: Service = {
    available: async () => true,
    list: async () => {
      calls.push('list')
      return structuredClone(list)
    },
    runs: async (_workspace, automationId) => {
      calls.push(`runs:${automationId}`)
      return structuredClone(runsFor(automationId))
    },
    stepWorker: async () => {
      calls.push('worker')
      return { enabled: true, worktreeId: 'wt_1' }
    },
    checkouts: async () => {
      calls.push('checkouts')
      return [{ worktreeId: 'wt_1', label: 'adea' }]
    },
  } as unknown as Service
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(() => <AutomationsPane service={service} workspaceId={WORKSPACE} />, container)
  return container
}

function captureIntervals() {
  const ticks: (() => void)[] = []
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((tick: () => void) => {
    ticks.push(tick)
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

test('an unchanged live poll leaves the rows, DOM, focus and history untouched', async () => {
  const calls: string[] = []
  const intervals = captureIntervals()
  try {
    const container = mount(
      (id) => (id === 'uwf_000' ? makeRuns(id) : id === 'uwf_001' ? makeRuns(id).slice(0, 3) : []),
      calls
    )
    await settle()
    const history = container.querySelector<HTMLButtonElement>(
      'button[aria-label="History: Automation 000"]'
    )!
    history.focus()
    history.click()
    await settle()

    const rows = [...container.querySelectorAll('[data-slot="automation-row"]')]
    const runs = [...container.querySelectorAll('[data-slot="automation-run"]')]
    const steps = [...container.querySelectorAll('[data-slot="automation-step-run"]')]
    const html = container.innerHTML
    const text = container.textContent
    expect(rows).toHaveLength(120)
    expect(runs).toHaveLength(24)
    expect(steps).toHaveLength(48)

    const tick = intervals.ticks.at(-1)!
    const mutations: MutationRecord[] = []
    const observer = new MutationObserver((records) => mutations.push(...records))
    observer.observe(container, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    })
    const pollsBefore = calls.filter((call) => call === 'runs:uwf_000').length
    tick()
    await settle()
    observer.disconnect()

    expect(calls.filter((call) => call === 'runs:uwf_000').length).toBeGreaterThan(pollsBefore)
    expect(calls).toContain('worker')
    expect(mutations).toHaveLength(0)
    expect(container.innerHTML).toBe(html)
    expect(container.textContent).toBe(text)
    expect([...container.querySelectorAll('[data-slot="automation-row"]')]).toEqual(rows)
    expect([...container.querySelectorAll('[data-slot="automation-run"]')]).toEqual(runs)
    expect([...container.querySelectorAll('[data-slot="automation-step-run"]')]).toEqual(steps)
    expect(document.activeElement).toBe(history)
    expect(container.querySelector('[data-slot="automation-run"]')?.textContent).toContain(
      'Running'
    )
    expect(runs[1]?.textContent).toContain('Succeeded')
  } finally {
    intervals.restore()
  }
})

test('a changed run updates its row in place and switching history keeps exact order', async () => {
  const calls: string[] = []
  const runsByAutomation = new Map<string, Run[]>([
    ['uwf_000', makeRuns('uwf_000')],
    ['uwf_001', makeRuns('uwf_001')],
  ])
  const intervals = captureIntervals()
  try {
    const container = mount((id) => runsByAutomation.get(id) ?? [], calls)
    await settle()
    const history0 = container.querySelector<HTMLButtonElement>(
      'button[aria-label="History: Automation 000"]'
    )!
    history0.click()
    await settle()
    const originalRuns = [...container.querySelectorAll('[data-slot="automation-run"]')]
    const originalIds = originalRuns.map((row) => row.getAttribute('data-run-id'))
    expect(originalIds).toHaveLength(24)

    const changed = runsByAutomation.get('uwf_000')!
    changed[1] = {
      ...changed[1]!,
      state: 'failed',
      failure: { stepId: 'ship', code: 'STEP_FAILED' },
      steps: changed[1]!.steps?.map((step) =>
        step.stepId === 'ship'
          ? { ...step, state: 'failed' as const, failureCode: 'STEP_FAILED' }
          : step
      ),
    }
    intervals.ticks.at(-1)!()
    await settle()
    const updatedRuns = [...container.querySelectorAll('[data-slot="automation-run"]')]
    expect(updatedRuns.map((row) => row.getAttribute('data-run-id'))).toEqual(originalIds)
    updatedRuns.forEach((row, index) => expect(row).toBe(originalRuns[index]))
    expect(updatedRuns[0]!.textContent).toContain('Running')
    expect(updatedRuns[1]!.textContent).toContain('Failed')
    expect(updatedRuns[1]!.textContent).toContain('Ship it: The step failed')
    expect(updatedRuns[2]!.textContent).toContain('Succeeded')
    expect(container.querySelectorAll('[data-slot="automation-row"]')).toHaveLength(120)

    // Switching history to another automation and back keeps each run in host order.
    const history1 = container.querySelector<HTMLButtonElement>(
      'button[aria-label="History: Automation 001"]'
    )!
    history1.click()
    await settle()
    const otherIds = [...container.querySelectorAll('[data-slot="automation-run"]')].map((row) =>
      row.getAttribute('data-run-id')
    )
    expect(otherIds).toEqual(
      makeRuns('uwf_001')
        .slice(0, 24)
        .map((run) => run.runId)
    )
    history0.click()
    await settle()
    const backIds = [...container.querySelectorAll('[data-slot="automation-run"]')].map((row) =>
      row.getAttribute('data-run-id')
    )
    expect(backIds).toEqual(originalIds)
    expect(container.querySelector('[data-slot="automation-run"]')?.textContent).toContain(
      'Running'
    )
  } finally {
    intervals.restore()
  }
})

test('a live history poll follows a timezone change and a remount starts in the new zone', async () => {
  const calls: string[] = []
  const previousZone = process.env.TZ
  process.env.TZ = 'UTC'
  const intervals = captureIntervals()
  try {
    const container = mount((id) => (id === 'uwf_zone' ? zoneRuns() : []), calls, [zoneAutomation])
    await settle()
    const history = container.querySelector<HTMLButtonElement>(
      'button[aria-label="History: Zone check"]'
    )!
    history.focus()
    history.click()
    await settle()
    const runRows = () => [...container.querySelectorAll('[data-slot="automation-run"]')]
    expect(runRows()).toHaveLength(2)
    expect(runRows()[0]!.textContent).toContain('10:00:00')
    expect(runRows()[1]!.textContent).toContain('10:00:00')

    process.env.TZ = 'America/New_York'
    intervals.ticks.at(-1)!()
    await settle()
    expect(runRows()[0]!.textContent).not.toContain('10:00:00')
    expect(runRows()[0]!.textContent).toContain('5:00:00')
    expect(runRows()[1]!.textContent).not.toContain('10:00:00')
    expect(runRows()[1]!.textContent).toContain('5:00:00')
    expect(document.activeElement).toBe(history)

    dispose?.()
    dispose = undefined
    container.remove()
    const remounted = mount((id) => (id === 'uwf_zone' ? zoneRuns() : []), calls, [zoneAutomation])
    await settle()
    remounted.querySelector<HTMLButtonElement>('button[aria-label="History: Zone check"]')!.click()
    await settle()
    const remountedRows = [...remounted.querySelectorAll('[data-slot="automation-run"]')]
    expect(remountedRows).toHaveLength(2)
    expect(remountedRows[0]!.textContent).toContain('5:00:00')
    expect(remountedRows[0]!.textContent).not.toContain('10:00:00')
    expect(remountedRows[1]!.textContent).toContain('5:00:00')
  } finally {
    intervals.restore()
    if (previousZone === undefined) delete process.env.TZ
    else process.env.TZ = previousZone
  }
})
