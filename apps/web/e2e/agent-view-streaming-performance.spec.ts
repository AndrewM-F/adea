// #536: the Agent view transcript's streaming render budgets, measured in the browser.
//
// scripts/performance/chat-performance-budgets.mjs times the transcript pipeline's JavaScript. This spec
// times what a person waits for: from a streamed event's arrival to the next frame painted with
// it, through the real ChatView, the real accumulator (one reply streamed far past the
// 1,000-event window, the `retention-stream` fixture) and the browser's layout and paint.
//
//   - initial graph: the window filled with 1,000 events in one update, to its first paint.
//   - streaming render interaction: 200 single deltas into a full window, each to its paint.
//
// The numbers and their budgets land in artifacts/performance/agent-view-streaming.json.
// They are timings: a dev server serves unbundled development Solid, so a production build is
// faster than this, and a loaded machine is slower. The budgets are the long-task budget for a
// streamed delta and 250 ms (five long tasks) for the full window's first paint.
//
// A wall-clock budget only means something on a machine that is not stalled. The same run measures
// this page's own frame-to-frame latency with no work dispatched, and the delta budget is allowed
// that floor on top: on an idle runner it is 1-3 ms, and on a contended one it is tens. Charging the
// app for the runner's scheduling delay reported load as a regression (p95 55.5 ms and 51.6 ms on
// retries while the runner's CPU quota was throttling it). The floor is recorded with the numbers,
// so a regression still shows as a delta well past the budget plus a small floor.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { expect, test, type Page } from './support/fixtures'

import { serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

const ARTIFACT = resolve('artifacts/performance/agent-view-streaming.json')
const STREAM_DELTA_PAINT_P95_BUDGET_MS = 50
const STREAM_DELTA_PAINT_MAX_BUDGET_MS = 200
const INITIAL_WINDOW_PAINT_BUDGET_MS = 250
const STREAMED_DELTAS = 200
const FRAME_FLOOR_SAMPLES = 60

/** Dispatches `count` events and resolves with the milliseconds until the frame after it paints. */
async function appendToPaint(page: Page, count: number): Promise<number> {
  return page.evaluate(
    (events) =>
      new Promise<number>((done) => {
        const started = performance.now()
        window.dispatchEvent(new CustomEvent('chat-visual:append', { detail: { count: events } }))
        // The first frame runs the update; the second starts after it was painted.
        requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now() - started)))
      }),
    count
  )
}

/** The frame-pair latency this machine allows with no work dispatched: the floor under every budget. */
async function frameFloor(page: Page, samples: number): Promise<number[]> {
  return page.evaluate(
    (count) =>
      new Promise<number[]>((done) => {
        const measured: number[] = []
        const round = (remaining: number) => {
          if (remaining === 0) return done(measured)
          const started = performance.now()
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              measured.push(performance.now() - started)
              round(remaining - 1)
            })
          )
        }
        round(count)
      }),
    samples
  )
}

function percentile(values: readonly number[], fraction: number): number {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

test('a streamed delta into a full window paints within the long-task budget', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000)
  await page.setViewportSize({ width: 1280, height: 860 })
  await serveEmptyWorkspaceApi(page)
  await page.goto('/?view=agent&chatE2e=visual&chatState=retention-stream')
  await expect(page.locator('[data-chat-visual-state]')).toHaveAttribute(
    'data-chat-visual-state',
    'retention-stream',
    { timeout: 60_000 }
  )
  await expect(page.getByRole('region', { name: /^Conversation / })).toBeVisible()
  await page.evaluate(() => {
    const scope = window as unknown as { longTasks: number[] }
    scope.longTasks = []
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) scope.longTasks.push(entry.duration)
    }).observe({ type: 'longtask', buffered: false })
  })

  // Warm the code paths, then measure the floor this machine allows before charging it anything.
  await appendToPaint(page, 20)
  const frameFloorMs = percentile(await frameFloor(page, FRAME_FLOOR_SAMPLES), 0.95)
  const initialWindowMs = await appendToPaint(page, 1_000)
  const log = page.getByRole('log', { name: 'Conversation transcript' })
  await expect(log).toBeVisible()

  const deltas: number[] = []
  for (let index = 0; index < STREAMED_DELTAS; index += 1) deltas.push(await appendToPaint(page, 1))
  const longTasks = await page.evaluate(
    () => (window as unknown as { longTasks: number[] }).longTasks
  )
  // The reply is still one block, drawn once: the stream did not rebuild it.
  await expect(page.getByRole('article', { name: 'Assistant' })).toHaveCount(1)

  const result = {
    schemaVersion: 1,
    lane: 'agent-view-streaming-performance',
    issue: '#536',
    baseUrl: baseURL,
    measuredAt: new Date().toISOString(),
    surface: 'ChatView retention-stream fixture (real accumulator, 1,000-event window)',
    initialWindowPaintMs: Number(initialWindowMs.toFixed(1)),
    initialWindowPaintBudgetMs: INITIAL_WINDOW_PAINT_BUDGET_MS,
    streamedDeltas: deltas.length,
    deltaPaintP50Ms: Number(percentile(deltas, 0.5).toFixed(1)),
    deltaPaintP95Ms: Number(percentile(deltas, 0.95).toFixed(1)),
    deltaPaintMaxMs: Number(Math.max(...deltas).toFixed(1)),
    deltaPaintP95BudgetMs: STREAM_DELTA_PAINT_P95_BUDGET_MS,
    frameFloorP95Ms: Number(frameFloorMs.toFixed(1)),
    deltaPaintMaxBudgetMs: STREAM_DELTA_PAINT_MAX_BUDGET_MS,
    longTasks: longTasks.length,
    longestTaskMs: Number(Math.max(0, ...longTasks).toFixed(1)),
    caveat:
      'Served by the development server (unbundled, development Solid). The packaged build is the release number; record it with the installed run.',
  }
  mkdirSync(dirname(ARTIFACT), { recursive: true })
  writeFileSync(ARTIFACT, `${JSON.stringify(result, null, 2)}\n`)

  expect(initialWindowMs, 'first paint of a full window').toBeLessThanOrEqual(
    INITIAL_WINDOW_PAINT_BUDGET_MS
  )
  // The budget plus this machine's own frame floor: the app's increment is what is being judged.
  expect(
    result.deltaPaintP95Ms,
    "streamed delta to paint, p95, above the budget and this machine's frame floor"
  ).toBeLessThanOrEqual(STREAM_DELTA_PAINT_P95_BUDGET_MS + frameFloorMs)
  expect(
    result.deltaPaintMaxMs,
    "slowest streamed delta to paint, above the budget and this machine's frame floor"
  ).toBeLessThanOrEqual(STREAM_DELTA_PAINT_MAX_BUDGET_MS + frameFloorMs)
})
