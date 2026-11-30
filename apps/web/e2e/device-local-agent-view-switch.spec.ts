import { expect } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'
import { isResizeObserverLoopReport } from './support/console-guard'

// adea #270. A signed-out desktop opens its device-local Home. Agent view opened from Dev view
// after the seeded bootstrap went stale (30 s) re-read the workspace bootstrap from the cloud,
// which refuses the guest (403 workspace_unavailable), and the workspace showed "Something
// interrupted the workspace". The production WorkspaceNavigation must answer that read itself.

const path = '/__device-local-agent-view-switch-harness'

test('a guest on the device-local Home switches Dev view → Agent view with no hosted bootstrap', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => {
    // See isResizeObserverLoopReport: a report every engine raises and only WebKit passes on.
    if (!isResizeObserverLoopReport(error)) pageErrors.push(error.stack || error.message)
  })
  await page.clock.install()
  await page.addInitScript(() => {
    const host = window as unknown as {
      __harnessInitialEntry?: string
      workspaceNavigationDeviceLocal?: boolean
    }
    host.__harnessInitialEntry = '/?view=dev&scene=home'
    host.workspaceNavigationDeviceLocal = true
  })
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))
  const report = () => page.evaluate(() => window.workspaceNavigationPresentationHarness.report())

  await expect.poll(async () => (await report()).utility.view).toBe('dev')
  // Time in Dev view: the seeded bootstrap is stale when Agent view mounts its queries.
  await page.clock.fastForward(60_000)
  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showAgent())

  await expect.poll(async () => (await report()).utility.view).toBe('workspace')
  await expect(page.getByRole('complementary', { name: 'Threads' })).toBeVisible()
  await expect(page.getByText('Something interrupted the workspace')).toHaveCount(0)
  await expect(page.getByText('You do not have permission to use this workspace.')).toHaveCount(0)
  expect((await report()).hostedBootstrapRequests).toBe(0)
  expect(pageErrors).toEqual([])
})
