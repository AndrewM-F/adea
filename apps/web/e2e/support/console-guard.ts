// Fails a test on browser-side errors it did not expect.
//
// A full-app journey can pass every assertion while the page throws in the background: an
// unhandled rejection in a lazy chunk, a failed fetch the UI swallows, a framework warning about
// leaked work. The guard records those and the fixture fails the test with the list.
//
// Expected failures are declared per test, as narrowly as possible:
//
//   consoleGuard.expect({ status: 406, url: /\/provider-keys$/, why: 'no machine relay in e2e' })
import type { Page, Response } from '@playwright/test'

export type ExpectedProblem = Readonly<{
  /** Why this failure is expected here. Required, so every allowance explains itself. */
  why: string
  /**
   * A load that fails because the test takes the browser offline (`context.setOffline(true)`).
   * Each engine logs its own text for it (OFFLINE_LOAD_FAILURE), and only that text is allowed.
   */
  offline?: true
  /** An HTTP status that may fail, optionally only for matching URLs. */
  status?: number
  method?: string
  url?: RegExp
  /** A console or page error message that may appear. */
  message?: RegExp
}>

type Problem = Readonly<{
  kind: 'pageerror' | 'console' | 'response'
  text: string
  /** Recorded while the main frame was navigating away from a document of this origin. */
  unloading?: string
}>

/** The engines the lanes run: Chromium (playwright.config.ts) and WebKit (playwright.webkit.config.ts). */
type Engine = 'chromium' | 'webkit'

/**
 * The console error each engine logs for a load that fails while the context is offline. Chromium
 * names the network error; WebKit, under Playwright's offline emulation, reports a generic internal
 * error for the same load.
 */
const OFFLINE_LOAD_FAILURE: Record<Engine, RegExp> = {
  chromium: /^Failed to load resource: net::ERR_INTERNET_DISCONNECTED$/,
  webkit: /^Failed to load resource: WebKit encountered an internal error$/,
}

/**
 * A ResizeObserver whose callback resizes what it observes leaves notifications for the next frame,
 * and every engine reports that on `window` as an error event ("ResizeObserver loop completed with
 * undelivered notifications."). It is not an exception: no script threw, and nothing is lost. Chromium
 * never passes it to Playwright as a page error, so the Chromium lane has never counted it; WebKit
 * does (with an empty error name), so it is set aside by its exact text to keep one contract in both
 * engines. Any other error, thrown from a ResizeObserver callback or anywhere else, still fails.
 */
export function isResizeObserverLoopReport(error: { message: string }): boolean {
  return error.message === 'ResizeObserver loop completed with undelivered notifications.'
}

/**
 * What WebKit reports, and Chromium does not, when the test navigates the page away (a reload, a
 * goto) while the outgoing document still has work in flight. Chromium drops that document's
 * fetches and lazy chunk loads silently; WebKit cancels them, settles their promises ("TypeError:
 * Load failed", "TypeError: Importing a module script failed."), and refuses any fetch the document
 * starts while it is being torn down with an "access control checks" error, which Playwright reports
 * as a page error. These are allowed only between the main frame's navigation request and the
 * commit of the new document, and the refused fetch only for the
 * outgoing document's own origin: a real cross-origin (CORS) refusal fails the test at any time, and
 * so does anything else the outgoing document reports.
 */
function isWebkitUnloadNoise(problem: Problem): boolean {
  if (!problem.unloading || problem.kind !== 'pageerror') return false
  if (
    problem.text === 'Unhandled Promise Rejection: TypeError: Load failed' ||
    problem.text === 'Unhandled Promise Rejection: TypeError: Importing a module script failed.'
  )
    return true
  // Playwright splits WebKit's console text at the URL's colon, so `http://host/path` arrives as
  // `http: /host/path` (name `Fetch API cannot load http`, message `/host/path ...`).
  const refused =
    /^Fetch API cannot load (https?): \/{0,2}([^\s/][^\s]*) due to access control checks\.$/.exec(
      problem.text
    )
  if (!refused) return false
  try {
    return new URL(`${refused[1]}://${refused[2]}`).origin === problem.unloading
  } catch {
    return false
  }
}

/**
 * Warnings that are failures. Solid logs this one when a computation is created with no owner,
 * most often a conditional JSX prop read from an event handler; each one is never disposed, so a
 * handler that runs per keystroke leaks per keystroke. Read the value through a plain accessor or
 * a memo made in the component instead.
 */
const FAILING_WARNINGS = [/computations created outside a `createRoot`/]

/**
 * Failures the e2e environment always produces, never the product's fault. Keep this list short:
 * anything specific to one view belongs in that test's `consoleGuard.expect`.
 */
const ENVIRONMENT: readonly ExpectedProblem[] = [
  {
    why: 'Chromium logs every non-2xx resource load; the response itself is checked separately',
    message: /^Failed to load resource: the server responded with a status of \d{3}/,
  },
  {
    why: 'the e2e build has no machine relay, so provider keys answer 406 (not acceptable here)',
    status: 406,
    url: /\/api\/workspaces\/[^/]+\/provider-keys$/,
  },
  {
    why: 'the e2e build has no plugin catalog service; Plugins shows "Plugin catalog unavailable"',
    status: 503,
    url: /\/api\/marketplace\/catalog$/,
  },
  {
    why: "specs on the dev server load Vite's HMR client, whose socket a sandboxed Chromium may refuse; it is tooling, not the app",
    message:
      /^WebSocket connection to 'ws:\/\/[^']+\/\?token=[^']+' failed|^\[vite\] failed to connect to websocket|^Failed to send error to Vite server/,
  },
]

export class ConsoleGuard {
  private readonly problems: Problem[] = []
  private readonly expected: ExpectedProblem[] = [...ENVIRONMENT]
  private readonly engine: Engine
  /** The origin of the document the main frame is navigating away from, while it does. */
  private unloading: string | undefined
  /**
   * Settles once the page's leak-frame hook is installed. The fixture waits for it before the test
   * starts, so a test that ends at once (a skip) never leaves the install in flight.
   */
  readonly ready: Promise<void>

  constructor(page: Page) {
    this.engine =
      page.context().browser()?.browserType().name() === 'webkit' ? 'webkit' : 'chromium'
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        const url = page.url()
        this.unloading = url.startsWith('http') ? new URL(url).origin : undefined
      }
    })
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.unloading = undefined
    })
    page.on('requestfailed', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        this.unloading = undefined
    })
    page.on('pageerror', (error) => {
      if (isResizeObserverLoopReport(error)) return
      this.record({ kind: 'pageerror', text: `${error.name}: ${error.message}` })
    })
    // A leak warning names no place in the code, so the page adds where it was raised: the
    // frames that created the computation, enough to find the event handler responsible.
    this.ready = page.addInitScript(() => {
      const warn = console.warn.bind(console)
      console.warn = (...args: unknown[]) => {
        const leak = typeof args[0] === 'string' && args[0].includes('computations created outside')
        if (!leak) return warn(...args)
        const frames = (new Error().stack ?? '').split('\n').slice(2, 14).join('\n')
        return warn(...args, `\n${frames}`)
      }
    })
    page.on('console', (message) => {
      const text = message.text()
      if (
        message.type() === 'error' ||
        (message.type() === 'warning' && FAILING_WARNINGS.some((warning) => warning.test(text)))
      )
        this.record({ kind: 'console', text })
    })
    page.on('response', (response) => this.onResponse(response))
  }

  /** Declares a failure this test provokes on purpose. */
  expect(problem: ExpectedProblem): void {
    if (!problem.why.trim()) throw new Error('consoleGuard.expect needs a reason')
    this.expected.push(problem)
  }

  /** The problems recorded so far that no expectation covers. */
  unexpected(): readonly Problem[] {
    return this.problems.filter((problem) => !this.isExpected(problem))
  }

  report(): string {
    return this.problems.map((p) => `${p.kind}: ${p.text}`).join('\n') || '(none)'
  }

  assertClean(): void {
    const unexpected = this.unexpected()
    if (unexpected.length)
      throw new Error(
        `The page reported ${unexpected.length} unexpected problem(s):\n` +
          unexpected.map((p) => `  ${p.kind}: ${p.text}`).join('\n') +
          '\nFix the cause, or declare it with consoleGuard.expect({ why, ... }) if it is the behaviour under test.'
      )
  }

  private onResponse(response: Response): void {
    const status = response.status()
    if (status < 400) return
    const url = response.url()
    // Only the app's own origin counts; third-party assets are not the product's responses.
    if (!url.startsWith(new URL(response.frame().page().url() || url).origin)) return
    this.record({ kind: 'response', text: `${status} ${response.request().method()} ${url}` })
  }

  private record(problem: Problem): void {
    this.problems.push(this.unloading ? { ...problem, unloading: this.unloading } : problem)
  }

  private isExpected(problem: Problem): boolean {
    if (this.engine === 'webkit' && isWebkitUnloadNoise(problem)) return true
    return this.expected.some((rule) => {
      if (rule.offline)
        return problem.kind === 'console' && OFFLINE_LOAD_FAILURE[this.engine].test(problem.text)
      if (problem.kind === 'response') {
        const [statusText, method, url] = problem.text.split(' ')
        if (rule.status === undefined || rule.status !== Number(statusText)) return false
        if (rule.method !== undefined && rule.method !== method) return false
        return rule.url ? rule.url.test(url ?? '') : true
      }
      return rule.message ? rule.message.test(problem.text) : false
    })
  }
}
