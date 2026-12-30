// Display clocks and stats timers are for someone looking at the page: a hidden page keeps no
// timer and does no work, showing catches up once and resumes the visible cadence, and a visible
// page with no input keeps its cadence. Unmounting clears the timer and visibility listener.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { UsageApp } = await import('../src/usage-app/app')
const { AgentToolbar } = await import('../src/terminal/adea-view')
const { BrowserViewport } = await import('../src/browser/browser-viewport')
const { setAgentToolbarItem, toolbarPreferences, updateToolbarPreferences } =
  await import('../src/terminal/toolbar-preferences')
const { advanceInSteps, countIntervals, trackVisibilityListeners } =
  await import('./timer-wake-count')
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

let pageHidden = false
let dispose: (() => void) | undefined
let intervals: ReturnType<typeof countIntervals> | undefined
let listeners: ReturnType<typeof trackVisibilityListeners> | undefined
let restoreToolbar: (() => void) | undefined

beforeEach(() => {
  pageHidden = false
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => pageHidden,
  })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (pageHidden ? 'hidden' : 'visible'),
  })
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  restoreToolbar?.()
  restoreToolbar = undefined
  listeners?.restore()
  listeners = undefined
  intervals?.restore()
  intervals = undefined
  delete (document as { hidden?: unknown }).hidden
  delete (document as { visibilityState?: unknown }).visibilityState
  jest.useRealTimers()
})

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
  flush()
  await jest.advanceTimersByTimeAsync(0)
  flush()
}

function setPageHidden(hidden: boolean) {
  pageHidden = hidden
  document.dispatchEvent(new Event('visibilitychange'))
  flush()
}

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
const enabled = {
  enabled: true,
  engine: { name: 'ccusage', version: '20.0.48', state: 'ready' },
  sources: ['~/.claude/projects'],
}
const usageStorage = { getItem: () => null, setItem: () => undefined }

function usageRuntime() {
  return {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: {
      operation: string
      body: {
        granularity?: string
        since?: string
        until?: string
        onlinePrices?: boolean
      }
    }) => {
      if (command.operation === 'dev.usage.status') return { ok: true, value: enabled }
      if (command.operation !== 'dev.usage.report') return { ok: true, value: {} }
      return {
        ok: true,
        value: {
          granularity: command.body.granularity,
          basis: 'local_transcript_estimate',
          engine: { name: 'ccusage', version: '20.0.48' },
          generatedAt: new Date().toISOString(),
          timezone: 'UTC',
          offlinePrices: command.body.onlinePrices !== true,
          ...(command.body.since ? { since: command.body.since } : {}),
          ...(command.body.until ? { until: command.body.until } : {}),
          agents: ['claude'],
          rows: [
            {
              period: new Date().toISOString().slice(0, 10),
              ...priced,
              agents: [{ agent: 'claude', ...priced, models: [{ model: 'opus', ...priced }] }],
            },
          ],
          omittedRows: 0,
          totals: priced,
          unpricedModels: [],
        },
      }
    },
  } as unknown as DevRuntimeService
}

function mountUsage(now: () => Date) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => <UsageApp runtime={usageRuntime()} storage={usageStorage} now={now} />,
    host
  )
  return host
}

describe('Usage display timer', () => {
  test('hidden keeps no timer or reads, showing catches up once, resumes cadence and unmount clears', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(Date.UTC(2026, 10, 10, 12, 0, 0))
    pageHidden = true
    intervals = countIntervals()
    listeners = trackVisibilityListeners()
    let reads = 0
    const host = mountUsage(() => {
      reads += 1
      return new Date()
    })
    await settle()
    await until(() => host.textContent?.includes('Updated') === true, 'the usage report')
    expect(host.textContent).toContain('Updated just now')
    expect(intervals.liveFor(30_000)).toBe(0)

    intervals.resetWakes()
    reads = 0
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(30_000)).toBe(0)
    expect(reads).toBe(0)
    expect(host.textContent).toContain('Updated just now')

    setPageHidden(false)
    await settle()
    expect(reads).toBeGreaterThan(0)
    expect(host.textContent).toContain('Updated 1 min ago')
    expect(intervals.liveFor(30_000)).toBe(1)

    intervals.resetWakes()
    reads = 0
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(30_000)).toBe(2)
    expect(reads).toBe(4)

    expect(listeners.active()).toBeGreaterThan(0)
    dispose?.()
    dispose = undefined
    flush()
    expect(intervals.liveFor(30_000)).toBe(0)
    expect(listeners.active()).toBe(0)
    const stopped = reads
    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(30_000)).toBe(0)
    expect(reads).toBe(stopped)
  })

  test('visible passive idle keeps the 30s cadence', async () => {
    const idleNow = Date.now() + 11 * 60_000
    jest.useFakeTimers()
    jest.setSystemTime(idleNow)
    intervals = countIntervals()
    let reads = 0
    const host = mountUsage(() => {
      reads += 1
      return new Date()
    })
    await settle()
    await until(() => host.textContent?.includes('Updated') === true, 'the usage report')
    intervals.resetWakes()
    reads = 0
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(30_000)).toBe(2)
    expect(reads).toBe(4)
  })
})

function configureTerminalClocks() {
  const saved = toolbarPreferences()
  updateToolbarPreferences((current) => {
    const withItems = setAgentToolbarItem(
      setAgentToolbarItem(current, 'elapsed', true),
      'time24',
      true
    )
    return {
      ...withItems,
      agentToolbarTop: withItems.agentToolbarTop.filter((item) => item !== 'time24'),
    }
  })
  restoreToolbar = () => updateToolbarPreferences(() => ({ ...saved }))
}

function mountToolbar(startedAt: number) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <AgentToolbar
        onCompose={() => {}}
        onInterrupt={() => {}}
        onInsert={() => {}}
        startedAt={startedAt}
      />
    ),
    host
  )
  return host
}

const elapsedText = (host: HTMLElement) =>
  host.querySelector('[data-chip="elapsed"]')?.textContent ?? ''
const clockText = (host: HTMLElement) =>
  host.querySelector('[data-chip="time24"]')?.textContent ?? ''

describe('terminal display clocks', () => {
  test('hidden keeps no timer or renders, showing catches up once, resumes cadence and unmount clears', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(Date.UTC(2026, 10, 10, 12, 0, 0))
    pageHidden = true
    configureTerminalClocks()
    intervals = countIntervals()
    listeners = trackVisibilityListeners()
    const host = mountToolbar(Date.now())
    await settle()
    expect(intervals.liveFor(1_000)).toBe(0)
    expect(intervals.liveFor(15_000)).toBe(0)
    expect(elapsedText(host)).toContain('0s')
    expect(clockText(host)).toContain('12:00')

    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(1_000)).toBe(0)
    expect(intervals.wakesFor(15_000)).toBe(0)
    expect(elapsedText(host)).toContain('0s')
    expect(clockText(host)).toContain('12:00')

    setPageHidden(false)
    await settle()
    expect(intervals.liveFor(1_000)).toBe(1)
    expect(intervals.liveFor(15_000)).toBe(1)
    expect(elapsedText(host)).toContain('1m 0s')
    expect(clockText(host)).toContain('12:01')

    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(1_000)).toBe(60)
    expect(intervals.wakesFor(15_000)).toBe(4)

    expect(listeners.active()).toBeGreaterThan(0)
    dispose?.()
    dispose = undefined
    flush()
    expect(intervals.liveFor(1_000)).toBe(0)
    expect(intervals.liveFor(15_000)).toBe(0)
    expect(listeners.active()).toBe(0)
    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(1_000)).toBe(0)
    expect(intervals.wakesFor(15_000)).toBe(0)
  })

  test('visible passive idle keeps both cadences', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(Date.UTC(9999, 0, 1))
    configureTerminalClocks()
    intervals = countIntervals()
    const host = mountToolbar(Date.now())
    await settle()
    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(1_000)).toBe(60)
    expect(intervals.wakesFor(15_000)).toBe(4)
    expect(elapsedText(host)).toContain('1m 0s')
    expect(clockText(host)).toContain('00:01')
  })
})

const viewportStreams = {
  connect: () => ({ open: true, send: () => undefined, close: () => undefined }),
}
const attachViewport = async () => ({ grantId: 'grant-1', maxFrameBytes: 1024 })

function mountViewport() {
  let stats = 0
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <BrowserViewport
        lane={{ id: 'lane-1', generation: 1 } as never}
        streams={viewportStreams as never}
        attach={attachViewport as never}
        onStats={() => {
          stats += 1
        }}
      />
    ),
    host
  )
  return { stats: () => stats }
}

describe('browser viewport stream stats timer', () => {
  test('hidden keeps no timer or stats reads, showing catches up once, resumes cadence and unmount clears', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(Date.UTC(2026, 10, 10, 12, 0, 0))
    pageHidden = true
    intervals = countIntervals()
    listeners = trackVisibilityListeners()
    const view = mountViewport()
    await settle()
    expect(intervals.liveFor(500)).toBe(0)

    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(500)).toBe(0)
    expect(view.stats()).toBe(0)

    setPageHidden(false)
    await settle()
    expect(view.stats()).toBe(1)
    expect(intervals.liveFor(500)).toBe(1)

    const before = view.stats()
    intervals.resetWakes()
    await advanceInSteps(1_000)
    expect(intervals.wakesFor(500)).toBe(2)
    expect(view.stats() - before).toBe(2)

    expect(listeners.active()).toBeGreaterThan(0)
    dispose?.()
    dispose = undefined
    flush()
    expect(intervals.liveFor(500)).toBe(0)
    expect(listeners.active()).toBe(0)
    const stopped = view.stats()
    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(500)).toBe(0)
    expect(view.stats()).toBe(stopped)
  })

  test('visible passive idle keeps the 500ms cadence', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(Date.UTC(9999, 0, 1))
    intervals = countIntervals()
    const view = mountViewport()
    await settle()
    const before = view.stats()
    intervals.resetWakes()
    await advanceInSteps(60_000)
    expect(intervals.wakesFor(500)).toBe(120)
    expect(view.stats() - before).toBe(120)
  })
})
