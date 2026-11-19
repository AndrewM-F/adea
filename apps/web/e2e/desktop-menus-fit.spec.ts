import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

import { workspaceSwitcher } from './helpers/workspace-switcher'
import {
  expectInsideWindow,
  expectNoPageOverflow,
  expectPressable,
  MAC_WINDOWS,
} from './helpers/window-fit'
import { test } from './helpers/app-harness-test'

test.use({ headless: true })

/*
 * Flow tests for menus and popovers at the window sizes the desktop app opens
 * at, plus a short window (a Mac with the Dock and a tall toolbar leaves little
 * height). A floating layer must flip or shrink to stay inside the window, and
 * every item in it must be pressable.
 */

const WINDOWS = [...MAC_WINDOWS, { name: 'short', width: 1280, height: 440 }] as const

async function openNavHarness(page: Page) {
  const path = '/__workspace-nav'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-nav-harness-app.tsx')
  )
  await expect(page.getByRole('tree', { name: /projects$/ })).toBeVisible()
}

for (const windowSize of WINDOWS) {
  test.describe(`at a ${windowSize.name} window`, () => {
    test.use({ viewport: { width: windowSize.width, height: windowSize.height } })

    test('a worktree row menu opens inside the window with every item pressable', async ({
      page,
    }) => {
      await openNavHarness(page)
      const row = page.getByRole('treeitem', { name: /sidebar-ux-redesign/ })
      await row.scrollIntoViewIfNeeded()
      await row.hover()
      await page.getByRole('button', { name: 'Worktree options for sidebar-ux-redesign' }).click()
      const menu = page.getByRole('menu')
      await expectInsideWindow(page, menu)
      for (const item of await page.getByRole('menuitem').all()) await expectPressable(page, item)
      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
      await expectNoPageOverflow(page)
    })

    test('the live appearance popover stays inside the window with Save and Cancel pressable', async ({
      page,
    }) => {
      await page.goto('/?view=agent&scene=home')
      await expect(page.getByRole('main')).toBeVisible()
      const popup = page.getByRole('dialog', { name: 'Appearance', exact: true })
      await expect(async () => {
        if (await popup.isVisible().catch(() => false)) return
        await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
        await expect(popup).toBeVisible()
      }).toPass({ timeout: 60_000 })
      await expectInsideWindow(page, popup)
      await expectPressable(page, popup.getByRole('button', { name: 'Cancel', exact: true }))
      await expectPressable(page, popup.getByRole('button', { name: 'Save', exact: true }))
    })

    test('the workspace switcher menu opens inside the window', async ({ page }) => {
      await page.goto('/?view=agent&scene=home')
      await expect(page.getByRole('main')).toBeVisible()
      const switcher = workspaceSwitcher(page).first()
      await switcher.click()
      const menu = page.getByRole('menu').first()
      await expectInsideWindow(page, menu)
      for (const item of await menu.getByRole('menuitem').all()) await expectPressable(page, item)
    })
  })
}
