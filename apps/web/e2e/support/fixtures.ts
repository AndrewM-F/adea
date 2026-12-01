// The shared Playwright fixtures for Adea's browser suite.
//
// Import `test` and `expect` from here instead of '@playwright/test' in a full-app spec:
//
//   import { expect, test } from './support/fixtures'
//   test('opens Settings', async ({ app }) => { await app.open(); ... })
//
// Every test that uses these fixtures gets:
// - `app`: the page objects for the real shell (support/pages), bound to the test's page;
// - `backend`: the app's own HTTP API in the same browser session (support/backend.ts);
// - a console guard that fails the test on an uncaught page error, a console error or an
//   unexpected failed request (support/console-guard.ts). A test that provokes a failure on
//   purpose declares it with `consoleGuard.expect(...)`.
//
// Each test runs in a fresh browser context, so the app mints a new temporary session and the
// test owns its own Home workspace. Nothing is shared between tests and they run in any order.
import { test as base, expect } from '@playwright/test'

import { AdeaApp } from './pages/app'
import { Backend } from './backend'
import { ConsoleGuard } from './console-guard'

type Fixtures = {
  app: AdeaApp
  backend: Backend
  consoleGuard: ConsoleGuard
}

export const test = base.extend<Fixtures>({
  consoleGuard: [
    async ({ page }, use, testInfo) => {
      const guard = new ConsoleGuard(page)
      await guard.ready
      await use(guard)
      // A failing test already reports its own cause; the guard adds its findings only to a
      // test that would otherwise pass, so a real failure is never masked by follow-on noise.
      if (testInfo.status === testInfo.expectedStatus) guard.assertClean()
      else await testInfo.attach('console', { body: guard.report(), contentType: 'text/plain' })
    },
    { auto: true },
  ],
  backend: async ({ page }, use) => {
    await use(new Backend(page.context().request))
  },
  app: async ({ page, backend }, use) => {
    await use(new AdeaApp(page, backend))
  },
})

export { expect }
export type { Locator, Page } from '@playwright/test'

/**
 * The application's own alert, not the UI SDK's always-present announcer.
 *
 * @ui-sdk renders `<div role="alert" data-ui-sdk-announcer="assertive">` at the app root, so a
 * document-wide `page.getByRole('alert')` resolves to two elements and Playwright's strict mode
 * refuses it. This matches the alerts a test means: the ones the app shows.
 */
export const appAlert = (page: Page) => page.locator('[role="alert"]:not([data-ui-sdk-announcer])')
