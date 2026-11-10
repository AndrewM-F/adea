import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'
import { expect } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

test('the rail carries a static product mark and the global shortcut dispatches once', async ({
  page,
}) => {
  const path = '/__global-workspace-rail'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/global-workspace-rail-harness-app.tsx')
  await page.evaluate(async (url) => {
    await import(url)
  }, '/@fs' + entry)

  // Workspaces are switched from the top bar's switcher: the rail header is
  // the Adea mark only, with no switcher button or menu.
  const rail = page.getByRole('navigation', { name: 'Adea navigation' })
  const mark = rail.locator('[data-slot="shell-rail-mark"]')
  await expect(mark).toBeVisible()
  await expect(mark.locator('button, [role="button"], [tabindex]')).toHaveCount(0)
  await expect(rail.getByRole('button', { name: /Switch workspace/ })).toHaveCount(0)
  // The mark keeps the rail row rhythm: it is exactly one rail item tall.
  const rhythm = await mark.evaluate((element) => {
    const firstItem = document.querySelector<HTMLElement>('[aria-label="Search workspace"]')!
    return {
      mark: element.getBoundingClientRect().height,
      item: firstItem.getBoundingClientRect().height,
    }
  })
  expect(Math.abs(rhythm.mark - rhythm.item)).toBeLessThanOrEqual(1)

  for (const [index, view] of ['Virtual view', 'Agent view', 'Dev view', 'App Library'].entries()) {
    await page.getByRole('button', { name: `Use ${view}` }).click()
    await page.keyboard.press('Control+k')
    await expect(page.getByRole('status', { name: 'Global search requests' })).toHaveText(
      String(index + 1)
    )
    await expect(page.getByRole('status', { name: 'Chat search requests' })).toHaveText('0')
    await page.keyboard.press('Escape')
  }
})

// This suite exercises explicitly enabled optional views in an existing profile.
test.beforeEach(async ({ page }) => {
  await retainOptionalWorkspaceViews(page)
})
