import { expect, test } from '@playwright/test'

import { serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

// A private window or blocked site data refuses storage: reading `window.localStorage` throws. The
// app stopped at "ADEA couldn't open".
test('the app and its views open when the browser refuses storage', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await page.addInitScript(() => {
    for (const name of ['localStorage', 'sessionStorage'])
      Object.defineProperty(window, name, {
        configurable: true,
        get() {
          throw new DOMException('The operation is insecure.', 'SecurityError')
        },
      })
  })
  await serveEmptyWorkspaceApi(page)
  for (const address of ['/', '/?app=agent', '/?app=dev', '/?app=kanban', '/#settings/account']) {
    await page.goto('about:blank')
    await page.goto(address)
    await page
      .getByRole('button', { name: 'Continue in session-only mode' })
      .click({ timeout: 60_000 })
    await expect(page.getByRole('button', { name: /^Switch workspace, current:/ })).toBeVisible()
    await expect(page.getByText(/couldn't open|Unable to open/)).toHaveCount(0)
  }
  expect(errors).toEqual([])
})
