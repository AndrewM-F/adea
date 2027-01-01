// Performance bounds for Home's widget kit on a large fixture: deterministic operand/scan/format
// counts, and warm median/p95 timings across mount, unchanged refresh, update and selection.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { HomeApproval, HomeRow, HomeUsage } from '../../src/home-widget-kit'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { RowList, Rows, ToneBar, UsageGauge, toneSummary } =
  await import('../../src/home-widget-kit')

const TASK_COUNT = 480
const PR_COUNT = 360
const APPROVAL_COUNT = 320
const USAGE_COUNT = 60
const VISIBLE = 4

type FixtureData = {
  tasks: readonly HomeRow[]
  pullRequests: readonly HomeRow[]
  approvals: readonly HomeApproval[]
  usage: readonly HomeUsage[]
}

type Counters = {
  indexReads: number
  lengthReads: number
  iteratorReads: number
  stringifyCalls: number
  rowStringifyCalls: number
  stringifyChars: number
  splitCalls: number
  statusSplits: number
  labelSplits: number
  filterCalls: number
  flatMapCalls: number
  fromCalls: number
}

const emptyCounters = (): Counters => ({
  indexReads: 0,
  lengthReads: 0,
  iteratorReads: 0,
  stringifyCalls: 0,
  rowStringifyCalls: 0,
  stringifyChars: 0,
  splitCalls: 0,
  statusSplits: 0,
  labelSplits: 0,
  filterCalls: 0,
  flatMapCalls: 0,
  fromCalls: 0,
})

const resetCounters = (counters: Counters) => {
  for (const key of Object.keys(counters) as (keyof Counters)[]) counters[key] = 0
}

const trackedList = <T,>(items: T[], counters: Counters): readonly T[] =>
  new Proxy(items, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) counters.iteratorReads += 1
      else if (property === 'length') counters.lengthReads += 1
      else if (typeof property === 'string' && /^(0|[1-9]\d*)$/.test(property))
        counters.indexReads += 1
      return Reflect.get(target, property, receiver)
    },
  })

const makeRows = (prefix: string, count: number): HomeRow[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    title: `${prefix === 'task' ? 'Task' : 'PR'} ${index} for project ${index % 17}`,
    detail: `project-${index % 17} · branch-${index % 23}`,
    status:
      index % 5 === 0
        ? 'Checks passed · Running'
        : index % 5 === 1
          ? 'Checks passed · Checks failing'
          : index % 5 === 2
            ? 'Checks passed · Waiting for review'
            : index % 5 === 3
              ? 'Checks passed · Checks passed'
              : undefined,
    tone:
      index % 7 === 0
        ? undefined
        : (['success', 'accent', 'info', 'warning', 'danger', 'neutral'] as const)[index % 6],
    live: index % 4 === 0,
    reference: `!${1000 + index}`,
    meta: `${1 + (index % 59)}m`,
    review: index % 6 === 0,
  }))

const makeApprovals = (count: number): HomeApproval[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `approval-${index}`,
    who: index % 3 === 0 ? 'Octy' : index % 3 === 1 ? 'Claude' : 'Codex',
    title: `Approve the ${index % 11 === 0 ? 'production' : 'staging'} deployment ${index}`,
    detail: `Workspace project-${index % 17} · run ${index}`,
    need: index % 2 === 0 ? 'Approval' : 'Reply',
    since: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(),
    harnessId: index % 2 === 0 ? 'claude-code' : 'pi',
    ...(index % 5 === 0 ? { lead: true as const } : {}),
    choices:
      index % 3 === 0
        ? [
            { id: 'approve', label: 'Approve', primary: true },
            { id: 'deny', label: 'Deny' },
          ]
        : index % 3 === 1
          ? [
              { id: 'allow-once', label: 'Allow once', primary: true },
              { id: 'allow-session', label: 'Allow for this session' },
              { id: 'deny', label: 'Deny' },
            ]
          : [],
  }))

const makeUsage = (count: number): HomeUsage[] =>
  Array.from({ length: count }, (_, index) => {
    const product = ['Claude Max', 'ChatGPT Plus', 'Gemini Pro', 'OpenCode Go', 'Kilo Code'][
      index % 5
    ]!
    const windowName = ['5-hour', 'weekly', 'monthly', 'hourly'][index % 4]!
    const hasPercent = index % 3 !== 2
    return {
      id: `usage-${index}`,
      label:
        `${product} · ${windowName} ${index % 3 === 0 ? 'shared' : index % 3 === 1 ? 'team' : ''}`.trim(),
      kind: index % 2 === 0 ? ('subscription' as const) : ('api_credits' as const),
      family: `family-${index % 5}`,
      ...(hasPercent
        ? { percentLeft: 10 + ((index * 17) % 85) }
        : { balanceLabel: `$${12 + (index % 87)}.${String(index % 100).padStart(2, '0')}` }),
      resets: new Date(Date.UTC(2026, 0, 1) + index * 3_600_000).toISOString(),
    }
  })

const makeFixture = (): FixtureData => ({
  tasks: makeRows('task', TASK_COUNT),
  pullRequests: makeRows('pr', PR_COUNT),
  approvals: makeApprovals(APPROVAL_COUNT),
  usage: makeUsage(USAGE_COUNT),
})

const cloneRows = (rows: readonly HomeRow[]): HomeRow[] => rows.map((row) => ({ ...row }))
const cloneApprovals = (rows: readonly HomeApproval[]): HomeApproval[] =>
  rows.map((row) => ({ ...row, choices: row.choices.map((choice) => ({ ...choice })) }))
const cloneUsage = (rows: readonly HomeUsage[]): HomeUsage[] => rows.map((row) => ({ ...row }))

const cloneFixture = (fixture: FixtureData): FixtureData => ({
  tasks: cloneRows(fixture.tasks),
  pullRequests: cloneRows(fixture.pullRequests),
  approvals: cloneApprovals(fixture.approvals),
  usage: cloneUsage(fixture.usage),
})

const updatedFixture = (fixture: FixtureData, tick: number): FixtureData => {
  const next = cloneFixture(fixture)
  const tasks = [...next.tasks]
  const firstTask = tasks[0]!
  tasks[0] = {
    ...firstTask,
    title: `Task 0 updated ${tick}`,
    status: tick % 2 === 0 ? 'Checks passed · Running' : 'Checks passed · Checks failing',
    meta: `${tick + 3}m`,
  }
  const pullRequests = [...next.pullRequests]
  const firstPr = pullRequests[0]!
  pullRequests[0] = { ...firstPr, title: `PR 0 updated ${tick}`, review: tick % 2 === 0 }
  const approvals = [...next.approvals]
  const firstApproval = approvals[0]!
  approvals[0] = {
    ...firstApproval,
    title: `Approval updated ${tick}`,
    choices: firstApproval.choices.map((choice, index) =>
      index === 0 ? { ...choice, label: choice.label } : choice
    ),
  }
  const usage = [...next.usage]
  const firstUsage = usage[0]!
  usage[0] = {
    ...firstUsage,
    percentLeft: (firstUsage.percentLeft ?? 0) === 42 ? 61 : 42,
  }
  return { tasks, pullRequests, approvals, usage }
}

type Harness = ReturnType<typeof makeHarness>

const makeHarness = (
  initial: FixtureData,
  track?: (items: readonly unknown[], slot: string) => readonly unknown[]
) => {
  const listed = <T,>(items: readonly T[], slot: string): readonly T[] =>
    track ? (track(items, slot) as readonly T[]) : items
  const [tasks, setTasks] = createSignal(listed(initial.tasks, 'tasks'))
  const [pullRequests, setPullRequests] = createSignal(
    listed(initial.pullRequests, 'pull-requests')
  )
  const [approvals, setApprovals] = createSignal(listed(initial.approvals, 'approvals'))
  const [usage, setUsage] = createSignal(listed(initial.usage, 'usage'))
  const [selected, setSelected] = createSignal('')
  const opened: string[] = []

  const Widgets = () => (
    <div data-home-fixture>
      <section data-widget="tasks">
        <ToneBar rows={tasks()} label={toneSummary(tasks())} />
        <div data-selected={selected()}>
          <Rows
            rows={tasks()}
            visible={VISIBLE}
            empty="No open tasks"
            onOpen={(id) => {
              setSelected(id)
              opened.push(id)
            }}
          />
        </div>
      </section>
      <section data-widget="pull-requests">
        <ToneBar rows={pullRequests()} label={toneSummary(pullRequests())} />
        <Rows
          rows={pullRequests()}
          visible={VISIBLE}
          empty="No open pull requests"
          onOpen={(id) => {
            setSelected(id)
            opened.push(id)
          }}
        />
      </section>
      <section data-widget="needs-you">
        <RowList items={approvals()} visible={VISIBLE} rowKey={(approval) => approval.id}>
          {(approval) => (
            <div data-approval-row data-id={approval().id}>
              <span>{approval().who}</span>
              <span>{approval().title}</span>
              <span>{approval().detail}</span>
              <span>
                {approval()
                  .choices.map((choice) => choice.label)
                  .join(' / ')}
              </span>
            </div>
          )}
        </RowList>
      </section>
      <section data-widget="usage">
        <RowList items={usage()} visible={VISIBLE} rowKey={(item) => item.id}>
          {(item) => (
            <div data-usage-row data-id={item().id}>
              <UsageGauge usage={item()} onOpen={() => opened.push(item().id)} />
            </div>
          )}
        </RowList>
      </section>
    </div>
  )

  return {
    Widgets,
    opened,
    selected,
    setTasks: (rows: readonly HomeRow[]) => setTasks(listed(rows, 'tasks')),
    setPullRequests: (rows: readonly HomeRow[]) => setPullRequests(listed(rows, 'pull-requests')),
    setApprovals: (rows: readonly HomeApproval[]) => setApprovals(listed(rows, 'approvals')),
    setUsage: (rows: readonly HomeUsage[]) => setUsage(listed(rows, 'usage')),
  }
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const mountHarness = (harness: Harness) => {
  dispose = render(() => <harness.Widgets />, document.body)
  flush()
}

const rowOf = (selector: string) => document.querySelector<HTMLElement>(selector)!
const buttonOf = (selector: string) => rowOf(selector).querySelector<HTMLButtonElement>('button')!

const percentile = (values: readonly number[], fraction: number) => {
  const sorted = values.toSorted((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]!
}

const stats = (samples: readonly number[]) => ({
  median: Number(percentile(samples, 0.5).toFixed(3)),
  p95: Number(percentile(samples, 0.95).toFixed(3)),
  samples: samples.length,
})

const instrument = <T,>(counters: Counters, run: () => T): T => {
  resetCounters(counters)
  const originalStringify = JSON.stringify
  const originalSplit = String.prototype.split
  const originalFilter = Array.prototype.filter
  const originalFlatMap = Array.prototype.flatMap
  const originalFrom = Array.from
  JSON.stringify = function (this: unknown, ...args: unknown[]) {
    counters.stringifyCalls += 1
    const result = Reflect.apply(originalStringify, this, args) as string | undefined
    if (typeof result === 'string') {
      counters.stringifyChars += result.length
      if (/^\{"id":"(?:task|pr|approval|usage)-/.test(result)) counters.rowStringifyCalls += 1
    }
    return result
  } as typeof JSON.stringify
  // oxlint-disable-next-line no-extend-native -- hermetic probe counts label/status format work
  String.prototype.split = function (this: string, ...args: unknown[]) {
    counters.splitCalls += 1
    const separator = args[0]
    if (separator === ' · ') counters.statusSplits += 1
    if (separator === '·') counters.labelSplits += 1
    return Reflect.apply(originalSplit, this, args) as string[]
  } as typeof String.prototype.split
  // oxlint-disable-next-line no-extend-native -- hermetic probe counts filter scans
  Array.prototype.filter = function (this: unknown[], ...args: unknown[]) {
    counters.filterCalls += 1
    return Reflect.apply(originalFilter, this, args)
  } as typeof Array.prototype.filter
  // oxlint-disable-next-line no-extend-native -- hermetic probe counts ToneBar flatMap allocations
  Array.prototype.flatMap = function (this: unknown[], ...args: unknown[]) {
    counters.flatMapCalls += 1
    return Reflect.apply(originalFlatMap, this, args)
  } as typeof Array.prototype.flatMap
  Array.from = function (...args: unknown[]) {
    counters.fromCalls += 1
    return Reflect.apply(originalFrom, Array, args)
  } as typeof Array.from
  try {
    return run()
  } finally {
    JSON.stringify = originalStringify
    // oxlint-disable-next-line no-extend-native -- restore the split probe
    String.prototype.split = originalSplit
    // oxlint-disable-next-line no-extend-native -- restore the filter probe
    Array.prototype.filter = originalFilter
    // oxlint-disable-next-line no-extend-native -- restore the flatMap probe
    Array.prototype.flatMap = originalFlatMap
    Array.from = originalFrom
  }
}

test('warm median/p95 for mount, unchanged refresh, update and selection', () => {
  const sampleCount = Number(process.env.HOME_WIDGET_PERF_SAMPLES ?? 9)
  const fixture = makeFixture()

  const mountSamples: number[] = []
  for (let sample = 0; sample <= sampleCount; sample += 1) {
    document.body.innerHTML = ''
    const harness = makeHarness(cloneFixture(fixture))
    const began = performance.now()
    mountHarness(harness)
    const elapsed = performance.now() - began
    expect(document.querySelectorAll('[data-home-row]').length).toBe(4 * 24)
    expect(document.querySelectorAll('[data-approval-row]').length).toBe(24)
    expect(document.querySelectorAll('[data-usage-row]').length).toBe(24)
    if (sample > 0) mountSamples.push(elapsed)
    dispose?.()
    dispose = undefined
  }

  const harness = makeHarness(cloneFixture(fixture))
  mountHarness(harness)
  const firstTaskRow = rowOf('[data-widget="tasks"] [data-home-row]')
  const firstTaskButton = buttonOf('[data-widget="tasks"] [data-home-row]')
  const firstApprovalRow = rowOf('[data-approval-row]')
  const firstUsageRow = rowOf('[data-usage-row]')

  // Warm the unchanged-refresh path once before measuring.
  {
    const fresh = cloneFixture(fixture)
    harness.setTasks(fresh.tasks)
    harness.setPullRequests(fresh.pullRequests)
    harness.setApprovals(fresh.approvals)
    harness.setUsage(fresh.usage)
    flush()
  }
  const refreshSamples: number[] = []
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const fresh = cloneFixture(fixture)
    const began = performance.now()
    harness.setTasks(fresh.tasks)
    harness.setPullRequests(fresh.pullRequests)
    harness.setApprovals(fresh.approvals)
    harness.setUsage(fresh.usage)
    flush()
    refreshSamples.push(performance.now() - began)
    expect(rowOf('[data-widget="tasks"] [data-home-row]')).toBe(firstTaskRow)
    expect(rowOf('[data-approval-row]')).toBe(firstApprovalRow)
    expect(rowOf('[data-usage-row]')).toBe(firstUsageRow)
    expect(document.body.textContent).toContain('Task 0 for project 0')
  }

  // Warm the update path once, then measure alternating updates that keep every other row equal.
  {
    const changed = updatedFixture(fixture, 0)
    harness.setTasks(changed.tasks)
    harness.setPullRequests(changed.pullRequests)
    harness.setApprovals(changed.approvals)
    harness.setUsage(changed.usage)
    flush()
  }
  const updateSamples: number[] = []
  for (let sample = 1; sample <= sampleCount; sample += 1) {
    const changed = updatedFixture(fixture, sample)
    const began = performance.now()
    harness.setTasks(changed.tasks)
    harness.setPullRequests(changed.pullRequests)
    harness.setApprovals(changed.approvals)
    harness.setUsage(changed.usage)
    flush()
    updateSamples.push(performance.now() - began)
    expect(rowOf('[data-widget="tasks"] [data-home-row]')).toBe(firstTaskRow)
    expect(document.body.textContent).toContain(`Task 0 updated ${sample}`)
    expect(document.body.textContent).toContain(`Approval updated ${sample}`)
  }

  firstTaskButton.focus()
  expect(document.activeElement).toBe(firstTaskButton)
  const selectionSamples: number[] = []
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const began = performance.now()
    firstTaskButton.focus()
    firstTaskButton.click()
    flush()
    selectionSamples.push(performance.now() - began)
    expect(document.activeElement).toBe(firstTaskButton)
    expect(harness.opened.at(-1)).toBe('task-0')
    expect(harness.selected()).toBe('task-0')
  }

  const summary = {
    samples: sampleCount,
    mount: stats(mountSamples),
    unchangedRefresh: stats(refreshSamples),
    update: stats(updateSamples),
    selection: stats(selectionSamples),
  }
  if (process.env.HOME_WIDGET_PERF) console.log(JSON.stringify({ timings: summary }))
  expect(summary.mount.median).toBeGreaterThan(0)
  expect(summary.unchangedRefresh.median).toBeGreaterThan(0)
  expect(summary.update.median).toBeGreaterThan(0)
  expect(summary.selection.median).toBeGreaterThan(0)
  expect(summary.mount.p95).toBeLessThan(2_000)
  expect(summary.unchangedRefresh.p95).toBeLessThan(2_000)
  expect(summary.update.p95).toBeLessThan(2_000)
  expect(summary.selection.p95).toBeLessThan(2_000)
})

test('deterministic operand, scan and format counts stay bounded across the stages', () => {
  const fixture = makeFixture()
  const counters = emptyCounters()
  const track = (items: readonly unknown[]) => trackedList([...items], counters)
  const harness = makeHarness(cloneFixture(fixture), track)
  const stages: Record<string, Counters> = {}
  const record = (name: string, run: () => void) => {
    instrument(counters, () => {
      run()
      flush()
    })
    stages[name] = { ...counters }
  }

  let firstTaskRow: HTMLElement | undefined
  let firstTaskButton: HTMLButtonElement | undefined
  record('mount', () => {
    dispose = render(() => <harness.Widgets />, document.body)
    firstTaskRow = rowOf('[data-widget="tasks"] [data-home-row]')
    firstTaskButton = buttonOf('[data-widget="tasks"] [data-home-row]')
  })
  expect(document.querySelectorAll('[data-home-row]').length).toBe(4 * 24)
  expect(document.querySelectorAll('[data-approval-row]').length).toBe(24)
  expect(document.querySelectorAll('[data-usage-row]').length).toBe(24)

  record('unchangedRefresh', () => {
    const fresh = cloneFixture(fixture)
    harness.setTasks(fresh.tasks)
    harness.setPullRequests(fresh.pullRequests)
    harness.setApprovals(fresh.approvals)
    harness.setUsage(fresh.usage)
  })
  expect(rowOf('[data-widget="tasks"] [data-home-row]')).toBe(firstTaskRow)
  expect(buttonOf('[data-widget="tasks"] [data-home-row]')).toBe(firstTaskButton)

  record('update', () => {
    const changed = updatedFixture(fixture, 1)
    harness.setTasks(changed.tasks)
    harness.setPullRequests(changed.pullRequests)
    harness.setApprovals(changed.approvals)
    harness.setUsage(changed.usage)
  })
  expect(rowOf('[data-widget="tasks"] [data-home-row]')).toBe(firstTaskRow)
  expect(document.body.textContent).toContain('Task 0 updated 1')
  expect(document.body.textContent).toContain('Approval updated 1')

  record('selection', () => {
    firstTaskButton!.focus()
    firstTaskButton!.click()
  })
  expect(document.activeElement).toBe(firstTaskButton)
  expect(harness.selected()).toBe('task-0')

  if (process.env.HOME_WIDGET_PERF) console.log(JSON.stringify({ counts: stages }))
  const { mount, unchangedRefresh, update, selection } = stages
  // Mount scans each large list once per widget summary/bar and inspects only the capped rows;
  // a gauge formats its short label once, not once per JSX binding.
  expect(mount!.indexReads).toBeLessThanOrEqual(1_800)
  expect(mount!.lengthReads).toBeLessThanOrEqual(16)
  expect(mount!.iteratorReads).toBe(0)
  expect(mount!.rowStringifyCalls).toBe(0)
  expect(mount!.statusSplits).toBe(0)
  expect(mount!.labelSplits).toBe(24)
  expect(mount!.filterCalls).toBeLessThanOrEqual(100)
  expect(mount!.flatMapCalls).toBe(0)
  expect(mount!.fromCalls).toBe(0)

  // An unchanged refresh reads the arrays' operands but allocates no projections, JSON strings or
  // label formats, and keeps every row node.
  expect(unchangedRefresh!.indexReads).toBeLessThanOrEqual(1_800)
  expect(unchangedRefresh!.lengthReads).toBeLessThanOrEqual(16)
  expect(unchangedRefresh!.iteratorReads).toBe(0)
  expect(unchangedRefresh!.stringifyCalls).toBe(0)
  expect(unchangedRefresh!.rowStringifyCalls).toBe(0)
  expect(unchangedRefresh!.stringifyChars).toBe(0)
  expect(unchangedRefresh!.splitCalls).toBe(0)
  expect(unchangedRefresh!.statusSplits).toBe(0)
  expect(unchangedRefresh!.labelSplits).toBe(0)
  expect(unchangedRefresh!.filterCalls).toBe(0)
  expect(unchangedRefresh!.flatMapCalls).toBe(0)
  expect(unchangedRefresh!.fromCalls).toBe(0)

  // A one-row update neither re-serializes rows nor re-parses unchanged statuses/labels or rebuilds
  // ToneBar's segment lists.
  expect(update!.indexReads).toBeLessThanOrEqual(1_800)
  expect(update!.lengthReads).toBeLessThanOrEqual(16)
  expect(update!.rowStringifyCalls).toBe(0)
  expect(update!.statusSplits).toBe(0)
  expect(update!.labelSplits).toBe(0)
  expect(update!.filterCalls).toBeLessThanOrEqual(4)
  expect(update!.flatMapCalls).toBe(0)
  expect(update!.fromCalls).toBe(0)

  // Selecting a row reads no list items or formats.
  expect(selection!.indexReads).toBe(0)
  expect(selection!.lengthReads).toBe(0)
  expect(selection!.iteratorReads).toBe(0)
  expect(selection!.rowStringifyCalls).toBe(0)
  expect(selection!.statusSplits).toBe(0)
  expect(selection!.labelSplits).toBe(0)
})
