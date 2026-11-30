import { chromium, firefox, webkit, type FullConfig } from '@playwright/test'

import { assertE2eDatabaseReady } from './database-preflight'

/**
 * Global setup: load the app shells once before the first test.
 *
 * A fresh dev server transforms each module on first request and may
 * re-optimize dependencies. The first page a shard opens took 6.6 s to show
 * the signed-in shell locally, against 1.8 s once warm. On a loaded CI runner
 * that cold load ran past the first test's 20 s wait, so whichever spec a shard
 * happened to start with failed its first attempt. This walk pays that cost
 * once, outside any test's budget. A failed warm-up is only logged: the tests
 * themselves still report a real outage. A missing database role or database is
 * the exception: it fails the run here, in seconds, instead.
 */
export default async function warmDevServer(config: FullConfig): Promise<void> {
  if (process.env.PERF_BASE_URL) return
  // Against the e2e build (E2E_SERVER=build) only the dev-server project's server needs warming.
  const project =
    config.projects.find((candidate) => candidate.name === 'dev-server') ?? config.projects[0]
  const baseURL = project?.use.baseURL
  if (!baseURL) return
  assertE2eDatabaseReady(config.webServer?.env?.DATABASE_URL ?? process.env.DATABASE_URL)
  const started = Date.now()
  // Launch the browser the tests will: the headless shell lacks some of Chrome's
  // browser-client binders, and warming it can terminate the renderer mid-walk. The WebKit run
  // (playwright.webkit.config.ts) warms with WebKit, so it needs no Chromium at all.
  const engine = { chromium, firefox, webkit }[project?.use.browserName ?? 'chromium']
  const browser = await engine.launch(project?.use.channel ? { channel: project.use.channel } : {})
  try {
    const page = await browser.newPage({ baseURL })
    await page.goto('/')
    await page.getByRole('main').first().waitFor({ timeout: 180_000 })
    await page.goto('/?view=dev&devE2e=preserved')
    await page
      .getByRole('region', { name: 'Developer workspace panes' })
      .waitFor({ timeout: 180_000 })
    console.log(`Dev server warmed in ${Date.now() - started} ms`)
  } catch (error) {
    console.warn(`Dev server warm-up did not finish: ${String(error)}`)
  } finally {
    await browser.close()
  }
}
