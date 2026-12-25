import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'

import { expect, test } from './helpers/app-harness-test'
import type { Page } from '@playwright/test'
import { resolve } from 'node:path'

async function openRail(page: Page) {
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
  return page.getByRole('navigation', { name: 'ADEA navigation' })
}

test('a short window or a large zoom leaves every rail button within reach', async ({ page }) => {
  // 1280 by 1024 at 400% zoom.
  await page.setViewportSize({ width: 320, height: 256 })
  const rail = await openRail(page)
  for (const name of ['Search workspace', 'Virtual view', 'Dev view', 'App Library', 'Plugins']) {
    const button = rail.getByRole('button', { name })
    await button.focus()
    await expect(button).toBeInViewport({ ratio: 0.99 })
    // The button itself is what a press there would reach.
    await button.click({ trial: true, timeout: 2_000 })
  }
})

test('the rail product mark opens Home and the global shortcut dispatches once', async ({
  page,
}) => {
  const rail = await openRail(page)

  // Workspaces are switched from the top bar's switcher: the rail header is
  // the Adea mark only, with no switcher button or menu. A click on the mark
  // opens Home; it stays out of the tab order (the Home row is the keyboard way).
  const mark = rail.locator('[data-slot="shell-rail-mark"]')
  await expect(mark).toBeVisible()
  await expect(mark.locator('[tabindex]:not([tabindex="-1"])')).toHaveCount(0)
  await expect(rail.getByRole('button', { name: /Switch workspace/ })).toHaveCount(0)
  await mark.locator('[data-slot="rail-home-mark"]').click()
  await expect(page.getByRole('status', { name: 'Home requests' })).toHaveText('1')
  // The mark keeps the rail row rhythm: it is exactly one rail item tall.
  const rhythm = await mark.evaluate((element) => {
    const firstItem = document.querySelector<HTMLElement>('[aria-label="Search workspace"]')!
    return {
      mark: element.getBoundingClientRect().height,
      item: firstItem.getBoundingClientRect().height,
    }
  })
  expect(Math.abs(rhythm.mark - rhythm.item)).toBeLessThanOrEqual(1)
  // Its hover fill is as wide as every rail row's: the button spans the rows' column.
  const widths = await mark.evaluate((element) => ({
    mark: element
      .querySelector<HTMLElement>('[data-slot="rail-home-mark"]')!
      .getBoundingClientRect().width,
    item: document
      .querySelector<HTMLElement>('[aria-label="Search workspace"]')!
      .getBoundingClientRect().width,
  }))
  expect(Math.abs(widths.mark - widths.item)).toBeLessThanOrEqual(1)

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
