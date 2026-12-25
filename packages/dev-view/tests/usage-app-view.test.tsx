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

describe('Usage app view (#251)', () => {
  test('a failed daily report shows the error state with a retry', async () => {
    const view = mount(fakeRuntime({ failDaily: true }).runtime)
    await waitFor(() => view.text().includes("Usage couldn't run"), 'the error state')
    expect(view.text()).toContain('ccusage exited with 1')
    expect(view.button('Try again')).toBeDefined()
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
    const cells = [...document.querySelectorAll('figure table tr')].map((row) =>
      [...row.children].map((cell) => cell.textContent)
    )
    expect(cells[0]).toEqual(['Period', 'Claude Code', 'Total'])
    const [, value, total] = cells.find((row) => row[2] !== '$0.00' && row[0] !== 'Period') ?? []
    expect(value).toBe(total)
    const refresh = button('Refresh usage')!
    refresh.focus()
    refresh.click()
    await pause(0)
    expect(refresh.disabled).toBe(false)
    expect(document.activeElement === refresh).toBe(true)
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
