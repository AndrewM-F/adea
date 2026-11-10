// The Usage app as a person sees it (#251): a failed report shows the error state instead of
// breaking the view, a new period shows the scanning state instead of the previous report under
// the new label, and "Usage is unavailable" can be retried. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { UsageApp } = await import('../src/usage-app/app')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const counts = {
  inputTokens: '10',
  outputTokens: '0',
  cacheCreationTokens: '0',
  cacheReadTokens: '0',
  totalTokens: '10',
  costMicros: '1000',
}
const storage = { getItem: () => null, setItem: () => undefined }

type Body = { granularity: string; since?: string; until?: string; onlinePrices?: boolean }

const reportFor = (body: Body) => ({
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
}) {
  let statusFailures = options.statusFailures ?? 0
  const held: Array<() => void> = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: Body }) => {
      if (command.operation === 'dev.usage.status') {
        if (statusFailures-- > 0)
          return { ok: false, error: { code: 'unavailable', message: 'The runtime is busy.' } }
        return { ok: true, value: enabled }
      }
      if (command.body.granularity === 'daily' && options.failDaily)
        return { ok: false, error: { code: 'unavailable', message: 'ccusage exited with 1' } }
      if (command.body.granularity === 'weekly' && options.holdWeekly)
        await new Promise<void>((resolve) => held.push(resolve))
      return { ok: true, value: reportFor(command.body) }
    },
  } as unknown as DevRuntimeService
  return { runtime, release: () => held.splice(0).forEach((resolve) => resolve()) }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Usage never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function mount(runtime: DevRuntimeService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <UsageApp runtime={runtime} storage={storage} />, container))
  const text = () => container.textContent ?? ''
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent?.includes(label) || candidate.getAttribute('aria-label') === label
    )
  return { text, button }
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

  test('"Usage is unavailable" can be retried', async () => {
    const view = mount(fakeRuntime({ statusFailures: 1 }).runtime)
    await waitFor(() => view.text().includes('Usage is unavailable'), 'the unavailable state')
    view.button('Try again')?.click()
    await waitFor(() => view.text().includes('By agent'), 'the report after a retry')
    expect(view.text()).not.toContain('Usage is unavailable')
  })
})
