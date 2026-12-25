// The Usage app as a person sees it (#251): a failed report shows the error state instead of
// breaking the view, a new period shows the scanning state instead of the previous report under
// the new label, and "Usage is unavailable" can be retried. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

// Notes are toasts; keep the ones on screen instead of mounting a toaster, so a test can read
// them and press their buttons. The mock keeps every real export, and the real module goes back
// once this file is done.
type ShownToast = { title: string; description?: string; action?: () => unknown }
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const liveToasts = new Map<number, ShownToast>()
let toastId = 0
const shown = (options: ShownToast) => {
  liveToasts.set(++toastId, options)
  return toastId
}
const titled = (title: string, options?: Omit<ShownToast, 'title'>) => shown({ ...options, title })
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: shown,
    error: titled,
    warning: titled,
    info: titled,
    success: titled,
    dismiss: (id: number) => void liveToasts.delete(id),
  },
}))
/** The text of every toast on screen. */
const toastText = () =>
  [...liveToasts.values()].map((entry) => `${entry.title} ${entry.description ?? ''}`).join('\n')

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { UsageApp } = await import('../src/usage-app/app')
const { UsageClientError } = await import('../src/usage-app/client')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const priced = {
  inputTokens: '10',
  outputTokens: '0',
  cacheCreationTokens: '0',
  cacheReadTokens: '0',
  totalTokens: '10',
  costMicros: '1000',
}
const storage = { getItem: () => null, setItem: () => undefined }
/** Saved preferences with a range of `days`. */
const rangeStorage = (days: number) => ({
  getItem: () => JSON.stringify({ rangeDays: days }),
  setItem: () => undefined,
})

type Body = { granularity: string; since?: string; until?: string; onlinePrices?: boolean }

const reportFor = (body: Body, counts = priced) => ({
  granularity: body.granularity,
  basis: 'local_transcript_estimate',
  engine: { name: 'ccusage', version: '20.0.48' },
  generatedAt: new Date().toISOString(),
  timezone: 'UTC',
  offlinePrices: body.onlinePrices !== true,
  ...(body.since ? { since: body.since } : {}),
  ...(body.until ? { until: body.until } : {}),
  agents: ['claude'],
  rows: [
    {
      period: '2026-11-10',
      ...counts,
      agents: [{ agent: 'claude', ...counts, models: [{ model: 'opus', ...counts }] }],
    },
  ],
  omittedRows: 0,
  totals: counts,
  unpricedModels: [],
})

const enabled = {
  enabled: true,
  engine: { name: 'ccusage', version: '20.0.48', state: 'ready' },
  sources: ['~/.claude/projects'],
}

function fakeRuntime(options: {
  failDaily?: boolean
  statusFailures?: number
  holdWeekly?: boolean
  holdStatus?: boolean
  unpriced?: readonly string[]
  disabled?: boolean
  /** Every row costs nothing: no known price. */
  noPrice?: boolean
}) {
  let statusFailures = options.statusFailures ?? 0
  const held: Array<() => void> = []
  const reports: Body[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: Body }) => {
      if (command.operation === 'dev.usage.report') reports.push(command.body)
      if (command.operation === 'dev.usage.status') {
        if (options.holdStatus) await new Promise<void>((resolve) => held.push(resolve))
        if (statusFailures-- > 0)
          return { ok: false, error: { code: 'unavailable', message: 'The runtime is busy.' } }
        return { ok: true, value: options.disabled ? { ...enabled, enabled: false } : enabled }
      }
      if (command.body.granularity === 'daily' && options.failDaily)
        return { ok: false, error: { code: 'unavailable', message: 'ccusage exited with 1' } }
      if (command.body.granularity === 'weekly' && options.holdWeekly)
        await new Promise<void>((resolve) => held.push(resolve))
      return {
        ok: true,
        value: {
          ...reportFor(command.body, options.noPrice ? { ...priced, costMicros: '0' } : priced),
          unpricedModels: command.body.onlinePrices ? [] : (options.unpriced ?? []),
        },
      }
    },
  } as unknown as DevRuntimeService
  return { runtime, reports, release: () => held.splice(0).forEach((resolve) => resolve()) }
}

const turnOffButton = () =>
  [...document.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes('Turn off Usage')
  )

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Usage never showed ${what}`)
    await pause(10)
  }
}

function mount(runtime: DevRuntimeService, saved: typeof storage = storage) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <UsageApp runtime={runtime} storage={saved} />, container))
  const text = () => container.textContent ?? ''
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent?.includes(label) || candidate.getAttribute('aria-label') === label
    )
  const pickRange = (days: number) => {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Date range"]')!
    select.value = String(days)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return { text, button, pickRange }
}

/** Presses `label` among the buttons of the toast whose title has `title`. */
function pressToastButton(title: string, label: string) {
  const entry = [...liveToasts.values()].find((candidate) => candidate.title.includes(title))
  if (!entry?.action) throw new Error(`no toast with buttons titled ${title}`)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const dispose = render(() => entry.action!() as never, host)
  const target = [...host.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes(label)
  )
  if (!target) throw new Error(`no ${label} button`)
  target.click()
  dispose()
  host.remove()
}

/** A host whose reply to each request `answer` writes over the usual report. */
function answering(
  answer: (body: Body & { refresh?: boolean }) => Record<string, unknown> | Error
) {
  const reports: (Body & { refresh?: boolean })[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: Body & { refresh?: boolean } }) => {
      if (command.operation !== 'dev.usage.report') return { ok: true, value: enabled }
      reports.push(command.body)
      const answered = answer(command.body)
      if (answered instanceof Error) {
        const code = answered instanceof UsageClientError ? answered.code : 'unavailable'
        return { ok: false, error: { code, message: answered.message } }
      }
      return { ok: true, value: { ...reportFor(command.body), ...answered } }
    },
  } as unknown as DevRuntimeService
  return { runtime, reports }
}
function mountAt(runtime: DevRuntimeService, now: () => Date) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(() => <UsageApp runtime={runtime} storage={storage} now={now} />, container)
  )
  const press = (label: string) =>
    [...container.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.includes(label))!
      .click()
  return { container, press, text: () => container.textContent ?? '' }
}
const row = (period: string, agents: Record<string, { tokens: number; cost: number }>) => {
  const parts = Object.entries(agents).map(([agent, { tokens, cost }]) => {
    const use = {
      ...priced,
      inputTokens: String(tokens),
      totalTokens: String(tokens),
      costMicros: String(cost),
    }
    return { agent, ...use, models: [{ model: `${agent}-model`, ...use }] }
  })
  const add = (key: 'totalTokens' | 'costMicros') =>
    String(parts.reduce((sum, part) => sum + Number(part[key]), 0))
  const total = { ...priced, totalTokens: add('totalTokens'), costMicros: add('costMicros') }
  return { period, ...total, inputTokens: total.totalTokens, agents: parts }
}

describe('Usage app view (#251)', () => {
  test('a failed daily report shows the error state with a retry', async () => {
    const view = mount(fakeRuntime({ failDaily: true }).runtime)
    await waitFor(() => view.text().includes("Usage couldn't run"), 'the error state')
    expect(view.text()).toContain('ccusage exited with 1')
    expect(view.button('Try again')).toBeDefined()
  })

  test('a refresh that fails keeps the report and says so', async () => {
    const options = { failDaily: false }
    const view = mount(fakeRuntime(options).runtime)
    await waitFor(() => view.text().includes('By agent'), 'the report')
    options.failDaily = true
    view.button('Refresh')?.click()
    await waitFor(() => toastText().includes("Usage couldn't be updated"), 'why')
    expect(view.text()).toContain('By agent')
    expect(view.text()).not.toContain("Usage couldn't run")
    // A range nothing was read for has no report to keep.
    view.pickRange(30)
    await waitFor(() => view.text().includes("Usage couldn't run"), 'the error state')
  })

  test('a new period shows the scanning state, not the previous report', async () => {
    const { runtime, release } = fakeRuntime({ holdWeekly: true })
    const view = mount(runtime)
    await waitFor(() => view.text().includes('By agent'), 'the daily report')
    view.button('Week')?.click()
    await waitFor(() => view.text().includes('Reading transcripts from your agents'), 'scanning')
    expect(view.text()).not.toContain('By agent')
    release()
    await waitFor(() => view.text().includes('By agent'), 'the weekly report')
  })

  // Switching period used to re-read the daily report and wait on the host for the new one: each
  // report is read once per refresh round, and the other periods load behind the daily one.
  test('switching period reads nothing new and shows the period at once', async () => {
    const { runtime, reports } = fakeRuntime({})
    const view = mount(runtime, rangeStorage(90))
    await waitFor(() => view.text().includes('By agent'), 'the daily report')
    await waitFor(() => reports.length === 3, 'the other periods behind it')
    expect(reports.map((body) => body.granularity).toSorted()).toEqual([
      'daily',
      'monthly',
      'weekly',
    ])
    view.button('Week')?.click()
    await waitFor(() => view.text().includes('By agent'), 'the weekly report')
    view.button('Month')?.click()
    view.button('Day')?.click()
    await pause(50)
    expect(reports).toHaveLength(3)
  })

  // Dec 4 feedback: the grouping tabs follow the range, so 7 days offers no Week or Month.
  test('the grouping tabs follow the range, and a grouping it drops falls back to Day', async () => {
    const { runtime, reports } = fakeRuntime({})
    const view = mount(runtime, rangeStorage(90))
    await waitFor(() => view.text().includes('By agent'), 'the daily report')
    view.button('Month')?.click()
    await waitFor(() => reports.some((body) => body.granularity === 'monthly'), 'the month')

    view.pickRange(7)
    await waitFor(() => view.button('Week') === undefined, 'no Week tab')
    expect(view.button('Month')).toBeUndefined()
    expect(view.button('Day')?.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => view.text().includes('By agent'), 'the daily report for 7 days')
    // Only the daily report is read for 7 days: no week or month behind it.
    const sevenDays = reports.filter((body) => body.since === reports.at(-1)!.since)
    expect(sevenDays.map((body) => body.granularity)).toEqual(['daily'])

    view.pickRange(30)
    await waitFor(() => view.button('Week') !== undefined, 'the Week tab')
    expect(view.button('Month')).toBeUndefined()
  })

  test('"Usage is unavailable" can be retried', async () => {
    const view = mount(fakeRuntime({ statusFailures: 1 }).runtime)
    await waitFor(() => view.text().includes('Usage is unavailable'), 'the unavailable state')
    view.button('Try again')?.click()
    await waitFor(() => view.text().includes('By agent'), 'the report after a retry')
    expect(view.text()).not.toContain('Usage is unavailable')
  })

  // The app sits under the workspace's per-view Loading boundary. A Refresh, or a new period,
  // re-reads the reports; each read suspended that boundary, so the whole app was swapped for the
  // workspace loading state and back (and the period's own scanning state never showed).
  test('a refresh or a new period never suspends the view', async () => {
    const { runtime, release } = fakeRuntime({ holdWeekly: true })
    let fallbacks = 0
    const Fallback = () => {
      fallbacks += 1
      return <p>Loading</p>
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <Loading fallback={<Fallback />}>
            <UsageApp runtime={runtime} storage={storage} />
          </Loading>
        ),
        container
      )
    )
    const text = () => container.textContent ?? ''
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((candidate) =>
        candidate.textContent?.includes(label)
      )
    await waitFor(() => text().includes('By agent'), 'the daily report')
    const shownBefore = fallbacks
    const app = container.firstElementChild
    button('Refresh')?.click()
    await waitFor(
      () => !container.querySelector('[data-slot="spinner"][aria-label="Reading transcripts"]'),
      'the refreshed report'
    )
    expect(text()).toContain('By agent')
    button('Week')?.click()
    await waitFor(() => text().includes('Reading transcripts from your agents'), 'scanning')
    release()
    await waitFor(() => text().includes('By agent'), 'the weekly report')
    expect(fallbacks).toBe(shownBefore)
    expect(container.firstElementChild).toBe(app)
  })

  test('a 5-hour window that ended after the scan is not shown as active', async () => {
    const block = {
      id: 'b',
      startTime: '2026-11-10T08:00:00.000Z',
      endTime: '2026-11-10T13:00:00.000Z',
      active: true,
      gap: false,
      totalTokens: '10',
      costMicros: '1000',
      models: ['opus'],
      projection: { costMicros: '2000', totalTokens: '20', remainingMinutes: 240 },
    }
    const { runtime } = answering((body) =>
      body.granularity === 'blocks' ? { rows: [], blocks: [block] } : {}
    )
    let clock = new Date('2026-11-10T12:30:00.000Z')
    const { press, text } = mountAt(runtime, () => clock)
    await waitFor(() => text().includes('By agent'), 'the report')
    press('5-hour blocks')
    await waitFor(() => text().includes('Claude 5-hour window'), 'the active window')
    expect(text()).toContain('30 min left')
    clock = new Date('2026-11-10T13:05:00.000Z')
    jest.advanceTimersByTime(60_000)
    await waitFor(() => !text().includes('Claude 5-hour window'), 'the window to end')
    expect(text()).toContain('Claude Code 5-hour blocks')
  })

  test('opens when the browser refuses storage', async () => {
    const own = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('Access is denied for this document.', 'SecurityError')
      },
    })
    try {
      const { runtime } = fakeRuntime({})
      const container = document.createElement('div')
      document.body.appendChild(container)
      disposers.push(render(() => <UsageApp runtime={runtime} />, container))
      await waitFor(() => (container.textContent ?? '').includes('By agent'), 'the report')
    } finally {
      if (own) Object.defineProperty(globalThis, 'localStorage', own)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })

  test('the loading bar alone holds the page until Usage knows its state', async () => {
    const { runtime, release } = fakeRuntime({ holdStatus: true })
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <UsageApp runtime={runtime} storage={storage} />, container))
    await waitFor(
      () => !!container.querySelector('[role="progressbar"][aria-label="Loading usage"]'),
      'the loading bar'
    )
    expect(container.querySelector('main')!.getAttribute('aria-busy')).toBe('true')
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
    release()
    await waitFor(() => (container.textContent ?? '').includes('By agent'), 'the report')
    expect(container.querySelector('[data-slot="loading-bar"]')).toBeNull()
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
  })

  test('Sources switches take an agent off the chart and remember it', async () => {
    const saved = new Map<string, string>()
    const memory = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <UsageApp runtime={fakeRuntime({}).runtime} storage={memory} />, container)
    )
    await waitFor(() => (container.textContent ?? '').includes('By agent'), 'the report')
    const legend = () => container.querySelector('.dev-usage__legend')!.textContent
    // The list holds the range's agents: one last used earlier has transcripts but is not listed.
    expect(container.querySelector('.dev-usage__side')!.textContent).toContain(
      "Agents with no use in this range aren't listed."
    )
    expect(legend()).toContain('Claude Code')
    const toggle = container.querySelector<HTMLInputElement>(
      'input[aria-label="Show Claude Code on the chart"]'
    )!
    expect(toggle).toBeTruthy()
    toggle.click()
    await waitFor(() => !legend()?.includes('Claude Code'), 'Claude Code off the chart')
    expect(JSON.parse(saved.get('adea.usage.preferences.v1')!).hiddenAgents).toEqual(['claude'])
  })

  test('unpriced models offer online prices, and the warning clears once they price them', async () => {
    const view = mount(fakeRuntime({ unpriced: ['mimo-v2-flash'] }).runtime)
    await waitFor(() => toastText().includes('1 model has no bundled price'), 'the warning')
    expect(toastText()).toContain("Its tokens count; its cost doesn't.")
    expect(view.text()).not.toContain('no bundled price')
    pressToastButton('no bundled price', 'Look up prices')
    await waitFor(() => !toastText().includes('no bundled price'), 'the warning to clear')
    expect(toastText()).not.toContain('no public price')
  })

  test('the unpriced note can be turned off and stays off', async () => {
    const saved = new Map<string, string>()
    const memory = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    }
    const mountWith = () => {
      const container = document.createElement('div')
      document.body.appendChild(container)
      disposers.push(
        render(
          () => (
            <UsageApp
              runtime={fakeRuntime({ unpriced: ['mimo-v2-flash'] }).runtime}
              storage={memory}
            />
          ),
          container
        )
      )
      return container
    }
    const first = mountWith()
    await waitFor(() => toastText().includes('1 model has no bundled price'), 'note')
    pressToastButton('no bundled price', 'Don’t show again')
    await waitFor(() => !toastText().includes('no bundled price'), 'note closed')
    expect(JSON.parse(saved.get('adea.usage.preferences.v1')!).unpricedNoteDismissed).toBe(true)
    // The Cost tile still counts them.
    expect(first.textContent).toContain('1 unpriced model not counted')

    for (const dispose of disposers.splice(0)) dispose()
    document.body.innerHTML = ''
    const again = mountWith()
    await waitFor(() => (again.textContent ?? '').includes('By agent'), 'the report')
    expect(toastText()).not.toContain('no bundled price')
  })

  test('the turn-on card says the data stays on this device, and the loading notice does not', async () => {
    const view = mount(fakeRuntime({ disabled: true }).runtime)
    await waitFor(() => view.text().includes('Turn on Usage?'), 'the consent card')
    expect(view.text()).toContain('Usage stays on this device. ADEA never collects or sends it.')

    for (const dispose of disposers.splice(0)) dispose()
    document.body.innerHTML = ''
    const loading = mount(fakeRuntime({ holdWeekly: true }).runtime)
    await waitFor(() => loading.text().includes('By agent'), 'the daily report')
    loading.button('Week')?.click()
    await waitFor(() => loading.text().includes('Reading transcripts from your agents'), 'loading')
    expect(loading.text()).not.toContain('never collects')
  })

  test('the chart has its numbers as a table, and a refresh keeps the focus', async () => {
    const { button } = mount(fakeRuntime({}).runtime)
    await waitFor(() => document.querySelector('figure table') !== null, 'the chart table')
    const cells = [...document.querySelectorAll('figure table tr')].map((line) =>
      [...line.children].map((cell) => cell.textContent)
    )
    expect(cells[0]).toEqual(['Period', 'Claude Code', 'Total'])
    const [, value, total] = cells.find((line) => line[2] !== '$0.00' && line[0] !== 'Period') ?? []
    expect(value).toBe(total)
    const refresh = button('Refresh usage')!
    refresh.focus()
    refresh.click()
    await pause(0)
    expect(refresh.disabled).toBe(false)
    expect(document.activeElement === refresh).toBe(true)
  })

  test('the arrow keys read the chart one period at a time', async () => {
    const { runtime } = answering(() => ({
      rows: [
        row('2026-11-09', { claude: { tokens: 1, cost: 2_000_000 } }),
        row('2026-11-10', { claude: { tokens: 1, cost: 3_000_000 } }),
      ],
    }))
    const { container, text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes('By agent'), 'the report')
    const cursor = container.querySelector<HTMLInputElement>('figure input[type="range"]')!
    const readout = () => container.querySelector('.dev-usage__readout')?.textContent
    // What an arrow key does to a range in the browser.
    const step = async (by: number) => {
      cursor.value = String(Number(cursor.value) + by)
      cursor.dispatchEvent(new InputEvent('input', { bubbles: true }))
      await pause(0)
    }
    expect(readout()).toBeUndefined()
    cursor.focus()
    await pause(0)
    // It starts on the newest period, and shows the same words to the eye and to a screen reader.
    expect(cursor.value).toBe(cursor.max)
    expect(readout()).toEndWith(': $3.00')
    expect(cursor.getAttribute('aria-valuetext')).toBe(readout()!)
    await step(-1)
    expect(readout()).toEndWith(': $2.00')
    expect(cursor.getAttribute('aria-valuetext')).toBe(readout()!)
    cursor.blur()
    await pause(0)
    expect(readout()).toBeUndefined()
  })

  // Each value was rounded to whole millions: a day of 300,000 tokens was drawn as "0M".
  test('the token chart labels a day under a million tokens with its count', async () => {
    const { runtime } = answering(() => ({
      rows: [row('2026-11-10', { claude: { tokens: 300_000, cost: 1_000_000 } })],
    }))
    const { container, press, text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes('By agent'), 'the report')
    press('Tokens')
    await waitFor(() => text().includes('Tokens by agent'), 'the token chart')
    expect(container.querySelector('.dev-usage__bars title')!.textContent).toEndWith(': 300K')
    const ticks = [...container.querySelectorAll('.dev-usage__bars text')].map(
      (tick) => tick.textContent
    )
    expect(ticks.slice(0, 4)).toEqual(['0', '100K', '200K', '300K'])
  })

  test('an agent has one colour on the chart, in Sources and in the table', async () => {
    const agents = {
      claude: { tokens: 1_000_000, cost: 9_000_000 },
      codex: { tokens: 5_000_000, cost: 1_000_000 },
    }
    const { runtime } = answering(() => ({
      agents: Object.keys(agents),
      rows: [row('2026-11-10', agents)],
    }))
    const { container, press, text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes('By agent'), 'the report')
    const colours = (selector: string) =>
      Object.fromEntries(
        [...container.querySelectorAll(selector)].map((entry) => [
          entry.textContent!.trim(),
          entry.querySelector('.dev-usage__dot rect')!.getAttribute('fill'),
        ])
      )
    for (const measure of ['Cost', 'Tokens']) {
      press(measure)
      await pause(20)
      const chart = colours('.dev-usage__legend-item')
      expect(Object.keys(chart).toSorted()).toEqual(['Claude Code', 'Codex'])
      expect(colours('.dev-usage__source-name')).toEqual(chart)
      expect(colours('.dev-usage__agent')).toEqual(chart)
    }
  })

  // Someone whose last session is older than the range was told they had no transcripts at all.
  test('a range with no use says so, and not that there are no transcripts', async () => {
    const { runtime } = answering(() => ({ agents: [], rows: [] }))
    const { text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes('No usage in the last 14 days'), 'the empty state')
    expect(text()).not.toContain('transcripts on this Mac')
  })

  test('an active 5-hour window without a price says so instead of $0.00', async () => {
    const at = new Date('2026-11-10T12:00:00.000Z')
    const block = {
      id: 'b',
      startTime: '2026-11-10T08:00:00.000Z',
      endTime: '2026-11-10T13:00:00.000Z',
      active: true,
      gap: false,
      totalTokens: '10',
      costMicros: '0',
      models: ['new-model'],
    }
    const { runtime } = answering((body) => ({
      generatedAt: at.toISOString(),
      ...(body.granularity === 'blocks' ? { rows: [], blocks: [block] } : {}),
    }))
    const { container, press, text } = mountAt(runtime, () => at)
    await waitFor(() => text().includes('By agent'), 'the report')
    press('5-hour blocks')
    await waitFor(() => text().includes('Claude 5-hour window'), 'the active window')
    expect(container.querySelector('.dev-usage__big')!.textContent).toBe('No price')
  })

  // Every scan reads all transcripts, whatever range is on screen.
  test('a scan that timed out does not advise a shorter range', async () => {
    const { runtime } = answering(() => new UsageClientError('timeout', 'too slow'))
    const { text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes("Usage couldn't run"), 'the error state')
    expect(text()).toContain('Timed out. Try again.')
  })

  // The host keeps 5-hour blocks in a scan of their own: a fresh daily report said nothing about it.
  test('old 5-hour blocks are read again behind the ones shown', async () => {
    const at = new Date(2026, 10, 10, 12)
    let scanned = new Date(at.getTime() - 26 * 3_600_000)
    const { runtime, reports } = answering((body) => {
      if (body.granularity !== 'blocks') return { generatedAt: at.toISOString() }
      if (body.refresh) scanned = at
      return { generatedAt: scanned.toISOString(), rows: [], blocks: [] }
    })
    const { press, text } = mountAt(runtime, () => at)
    await waitFor(() => text().includes('By agent'), 'the daily report')
    press('5-hour blocks')
    await waitFor(() => text().includes('Claude Code 5-hour blocks'), 'the blocks')
    await waitFor(() => text().includes('Updated just now'), 'fresh blocks')
    await pause(100)
    const blocks = reports.filter((body) => body.granularity === 'blocks')
    expect(blocks.map((body) => body.refresh)).toEqual([false, true])
  })

  test('left open, "Updated" ages and midnight starts the new day', async () => {
    let clock = new Date(2026, 10, 10, 23, 50)
    const { runtime, reports } = answering((body) => ({
      generatedAt: clock.toISOString(),
      rows: [row(body.until!, { claude: { tokens: 10, cost: 1_000_000 } })],
    }))
    const { text } = mountAt(runtime, () => clock)
    await waitFor(() => text().includes('Updated just now'), 'the report')
    clock = new Date(2026, 10, 10, 23, 54)
    await pause(60_000)
    expect(text()).toContain('Updated 4 min ago')
    clock = new Date(2026, 10, 11, 0, 1)
    await pause(60_000)
    await waitFor(() => text().includes('Updated just now'), "the new day's report")
    expect(reports.at(-1)!.until).toBe('2026-11-11')
  })

  test('a model without a price says so instead of costing $0.00', async () => {
    const { runtime } = answering((body) => ({
      agents: ['claude'],
      rows: [
        {
          ...row('2026-11-10', { claude: { tokens: 10, cost: 0 } }),
          ...(body.granularity === 'session' ? { lastActivity: '2026-11-10T10:00:00.000Z' } : {}),
        },
      ],
      unpricedModels: ['claude-model'],
    }))
    const { container, press, text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes('By agent'), 'the report')
    container.querySelector<HTMLButtonElement>('[aria-label="Show Claude Code models"]')!.click()
    await waitFor(() => text().includes('claude-model'), 'the model')
    // The chart carries its own numbers for screen readers.
    const cells = () =>
      [...container.querySelectorAll('table')].find((table) => !table.closest('figure'))!
        .textContent!
    expect(cells().match(/No price/g)).toHaveLength(2)
    expect(cells()).not.toContain('$0.00')
    press('Session')
    await waitFor(() => text().includes('Last active'), 'the sessions')
    expect(cells()).toContain('No price')
    expect(cells()).not.toContain('$0.00')
  })

  // The rescan behind an old report failed, and the report on screen gave way to an error page.
  test('a rescan that fails keeps the report and says so once', async () => {
    const at = new Date(2026, 10, 10, 12)
    const { runtime, reports } = answering((body) =>
      body.refresh
        ? new Error('ccusage exited with 1')
        : { generatedAt: new Date(at.getTime() - 3 * 3_600_000).toISOString() }
    )
    liveToasts.clear()
    const before = toastId
    const { press, text } = mountAt(runtime, () => at)
    const told = "Usage couldn't be updated"
    await waitFor(() => toastText().includes(told), 'the failure')
    await pause(200)
    expect(text()).toContain('By agent')
    expect(text()).toContain('Updated 3 h ago')
    expect(text()).not.toContain("Usage couldn't run")
    expect(toastText()).toContain('ccusage exited with 1')
    // Another period still answers from the saved scan, with no second rescan or toast.
    press('Week')
    await waitFor(() => reports.at(-1)!.granularity === 'weekly', 'the week')
    await waitFor(() => text().includes('By agent'), 'the weekly report')
    await pause(200)
    expect(text()).not.toContain("Usage couldn't run")
    expect(toastId - before).toBe(1)
    // Refresh keeps the report on screen too, and says so when it fails again.
    press('Refresh usage')
    await pause(200)
    expect(text()).toContain('By agent')
    expect(toastId - before).toBe(2)
  })

  // The app left the sidebar as if it had worked, while the host kept Usage on.
  test('a turn-off that fails keeps the app and says so', async () => {
    const { runtime } = fakeRuntime({})
    const execute = runtime.execute.bind(runtime)
    let failing = true
    const flaky = {
      ...runtime,
      execute: async (command: Parameters<typeof execute>[0]) =>
        command.operation !== 'dev.usage.setEnabled'
          ? execute(command)
          : failing
            ? { ok: false, error: { code: 'unavailable', message: 'The runtime is busy.' } }
            : { ok: true, value: { ...enabled, enabled: false } },
    } as unknown as DevRuntimeService
    let left = 0
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => <UsageApp runtime={flaky} storage={storage} onTurnedOff={() => (left += 1)} />,
        container
      )
    )
    await waitFor(() => (container.textContent ?? '').includes('By agent'), 'the report')
    const turnOff = async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Usage settings"]')!.click()
      await waitFor(() => turnOffButton() !== undefined, 'the settings')
      turnOffButton()!.click()
      await pause(100)
    }
    await turnOff()
    expect(toastText()).toContain("Usage couldn't be turned off The runtime is busy.")
    expect(left).toBe(0)
    expect(container.textContent).toContain('By agent')
    failing = false
    await turnOff()
    expect(left).toBe(1)
  })

  // Values were in mouse-only bar titles: no key or screen reader reached them.
  test('the chart shows its values as a table, newest first', async () => {
    const { runtime } = answering(() => ({
      agents: ['claude', 'codex'],
      rows: [
        row('2026-11-08', {
          claude: { tokens: 10, cost: 2_000_000 },
          codex: { tokens: 10, cost: 1_000_000 },
        }),
        row('2026-11-10', { claude: { tokens: 10, cost: 4_000_000 } }),
      ],
    }))
    const { container, text } = mountAt(runtime, () => new Date(2026, 10, 10, 12))
    await waitFor(() => text().includes('By agent'), 'the report')
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Show values"]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    toggle.click()
    const table = () =>
      [...container.querySelectorAll('.dev-usage__chart table')].find(
        (entry) => !entry.closest('figure')
      ) ?? null
    await waitFor(() => table() !== null, 'the values')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const cells = [...table()!.querySelectorAll('tr')].map((line) =>
      [...line.querySelectorAll('th, td')].map((cell) => cell.textContent)
    )
    expect(cells).toEqual([
      ['Period', 'Claude Code', 'Codex', 'Total'],
      ['Nov 10', '$4.00', '$0.00', '$4.00'],
      ['Nov 9', '$0.00', '$0.00', '$0.00'],
      ['Nov 8', '$2.00', '$1.00', '$3.00'],
    ])
    toggle.click()
    await waitFor(() => table() === null, 'the bars')
    expect(container.querySelector('.dev-usage__bars')).not.toBeNull()
  })
})

test('sessions with no known price say so, as the agents table does', async () => {
  const { runtime } = fakeRuntime({ noPrice: true })
  const { text, button } = mount(runtime)
  await waitFor(() => text().includes('No price'), 'the agents table')
  button('Session')!.click()
  await waitFor(() => text().includes('Last active'), 'the sessions table')
  const cells = [...document.querySelectorAll('td')].map((cell) => cell.textContent)
  expect(cells).toContain('No price')
  expect(cells).not.toContain('$0.00')
})
