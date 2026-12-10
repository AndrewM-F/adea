// Dependency-light measurement samplers shared by the CLI and deterministic tests.
import { performance } from 'node:perf_hooks'

/** The part of a response the header sampler reads. */
export interface HeaderResponse {
  readonly ok: boolean
  readonly status: number
  arrayBuffer(): Promise<ArrayBuffer>
}

/** One request. It is injected so a test can time a response without a network. */
export type HeaderRequest = (
  url: string,
  options: { readonly redirect: 'manual' }
) => Promise<HeaderResponse>

/** A header sample: the response and the time until its headers arrived. */
export interface HeaderSample {
  response: HeaderResponse
  elapsedMs: number
}

export async function sampleResponseHeaders(
  url: string,
  {
    request = fetch,
    now = () => performance.now(),
  }: { request?: HeaderRequest; now?: () => number } = {}
): Promise<HeaderSample> {
  const start = now()
  const response = await request(url, { redirect: 'manual' })
  // fetch resolves at response headers. Drain the body outside the timing
  // interval so transfer/decode time cannot inflate the TTFB proxy.
  const elapsedMs = now() - start
  await response.arrayBuffer()
  return { response, elapsedMs }
}

/** One scripted interaction and whether it executed. */
export interface InteractionStep {
  readonly name?: string
  readonly completed: boolean
}

export type InteractionStatus = 'measured' | 'unavailable' | 'failed'

/** The interaction evidence one measurement claims, or why it claims none. */
export interface InteractionEvidence {
  interactionStatus: InteractionStatus
  interactionReason?: string
  interactionCount: number
  interactionWorstMs: number | null
  requiredInteractions: readonly InteractionStep[]
}

export function summarizeInteractionEvidence(
  steps: readonly InteractionStep[],
  events: readonly number[],
  eventTimingSupported: boolean
): InteractionEvidence {
  const unavailable = (
    reason: string,
    status: InteractionStatus = 'unavailable'
  ): InteractionEvidence => ({
    interactionStatus: status,
    interactionReason: reason,
    interactionCount: events.length,
    interactionWorstMs: null,
    requiredInteractions: steps,
  })
  if (steps.length !== 4 || steps.some((step) => !step.completed))
    return unavailable('required_interaction_failed')
  if (!eventTimingSupported) return unavailable('event_timing_unavailable')
  if (events.some((duration) => !Number.isFinite(duration) || duration < 0))
    return unavailable('invalid_interaction_observation', 'failed')
  if (events.length === 0) return unavailable('no_interaction_observations')
  return {
    interactionStatus: 'measured',
    interactionCount: events.length,
    interactionWorstMs: Math.round(Math.max(...events)),
    requiredInteractions: steps,
  }
}

/** The performance buffer the web app installs on its own window. */
interface PerfBuffer {
  lcp?: number
  cls?: number
  events?: number[]
  eventTimingSupported?: boolean
}

declare global {
  interface Window {
    __perfBuffer?: PerfBuffer
  }
}

/** What one scripted pass reads from the page. */
export interface PagePerformanceSample {
  lcpMs: number
  cls: number
  events: number[]
  eventTimingSupported: boolean
}

/** The part of the Playwright page the scripted pass drives. */
export interface ScriptedPage {
  getByRole(
    role: string,
    options: { readonly name: RegExp }
  ): { first(): { click(options: { readonly timeout: number }): Promise<unknown> } }
  readonly keyboard: { press(key: string): Promise<unknown> }
  waitForTimeout(milliseconds: number): Promise<unknown>
  evaluate(pageFunction: () => PagePerformanceSample): Promise<PagePerformanceSample>
}

export async function measureScriptedInteractions(
  page: ScriptedPage
): Promise<Omit<PagePerformanceSample, 'events' | 'eventTimingSupported'> & InteractionEvidence> {
  // Scripted interaction burst: the worst event-timing duration is an INP
  // proxy, not field INP.
  const interactionTargets: readonly (() => Promise<unknown>)[] = [
    () =>
      page
        .getByRole('button', { name: /search/i })
        .first()
        .click({ timeout: 5_000 }),
    () => page.keyboard.press('Escape'),
    () =>
      page
        .getByRole('button', { name: /user settings/i })
        .first()
        .click({ timeout: 5_000 }),
    () => page.keyboard.press('Escape'),
  ]
  const steps: InteractionStep[] = []
  const names = ['search', 'dismiss_search', 'user_settings', 'dismiss_settings']
  for (const [index, act] of interactionTargets.entries()) {
    try {
      await act()
      await page.waitForTimeout(250)
      steps.push({ name: names[index], completed: true })
    } catch {
      // Continue for diagnostic coverage, but never claim a latency sample
      // when any required target/interaction could not execute.
      steps.push({ name: names[index], completed: false })
    }
  }
  await page.waitForTimeout(1_000)
  const metrics = await page.evaluate(() => {
    // eslint-disable-next-line no-underscore-dangle
    const buffer = window.__perfBuffer
    const events = buffer?.events ?? []
    return {
      lcpMs: Math.round(buffer?.lcp ?? 0),
      cls: Number((buffer?.cls ?? 0).toFixed(4)),
      events,
      eventTimingSupported: buffer?.eventTimingSupported === true,
    }
  })
  return {
    lcpMs: metrics.lcpMs,
    cls: metrics.cls,
    ...summarizeInteractionEvidence(steps, metrics.events, metrics.eventTimingSupported),
  }
}
