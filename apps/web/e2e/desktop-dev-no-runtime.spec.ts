import { expect, test } from '@playwright/test'

import { expectInsideWindow, MAC_WINDOWS } from './helpers/window-fit'

// A fresh desktop app opens Dev before its runtime has reported in, and nothing here needs an
// account. Every panel a person can open in that state must say so in plain words, never a
// capability id or an authentication code, and the resources sheet must stay inside the window.
for (const window of MAC_WINDOWS) {
  test.describe(`at a ${window.name} Mac window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })

    test('Dev panels explain a runtime that is not running in plain words', async ({ page }) => {
      await page.goto('/?view=agent')
      await expect(page.getByRole('button', { name: 'Search workspace', exact: true })).toBeEnabled(
        {
          timeout: 60_000,
        }
      )
      await page.getByRole('button', { name: 'Dev view', exact: true }).click()

      // Adding a project needs the runtime; the disabled button says so instead of sitting dead.
      const addProject = page.getByRole('button', { name: 'Add project', exact: true })
      await expect(addProject).toHaveAttribute('aria-disabled', 'true')
      await addProject.hover()
      await expect(page.getByRole('tooltip')).toHaveText(
        'Add project is available once this device’s runtime is running.'
      )

      await page.getByRole('button', { name: 'Archived sessions', exact: true }).click()
      await expect(page.getByRole('status').filter({ hasText: 'Archived sessions' })).toContainText(
        'once this device’s runtime is running'
      )

      await page.getByRole('button', { name: 'Expand left utility sidebar' }).click()
      await expect(
        page.locator('.dev-pane-state__line', {
          hasText: 'is available once this device’s runtime is running',
        })
      ).toBeVisible()

      await page.getByRole('button', { name: 'Runtime resources', exact: true }).click()
      const sheet = page.getByRole('dialog', { name: 'Runtime resources' })
      await expectInsideWindow(page, sheet, 8)

      const text = await page.locator('body').innerText()
      expect(text).not.toMatch(/channel_unauthenticated|\bdev\.[a-z]+\.[a-z]+\b|provider slice/)
    })
  })
}
