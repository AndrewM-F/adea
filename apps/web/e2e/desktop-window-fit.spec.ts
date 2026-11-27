import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

import {
  expectInsideWindow,
  expectNoPageOverflow,
  expectPressable,
  expectReachableByScrolling,
  MAC_WINDOWS,
} from './helpers/window-fit'
import { test } from './helpers/app-harness-test'

test.use({ headless: true })

/*
 * Flow tests for the Dev sidebar's dialogs at the window sizes the desktop app
 * opens at. Each dialog is opened over content as long as a real project makes
 * it, and must stay inside the window with every control a person needs on
 * screen or one scroll away.
 */

const mount = async (page: Page) => {
  await page.route('**/__window-fit', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto('/__window-fit')
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/dev-nav-dialogs-fit-harness-app.tsx')
  )
  await expect(page.getByTestId('ready')).toHaveText('ready')
}

for (const windowSize of MAC_WINDOWS) {
  test.describe(`at a ${windowSize.name} Mac window`, () => {
    test.use({ viewport: { width: windowSize.width, height: windowSize.height } })
    test.beforeEach(async ({ page }) => mount(page))

    test('a destructive confirmation with a long cleanup plan scrolls and keeps its buttons in reach', async ({
      page,
    }) => {
      await page.getByRole('button', { name: 'Delete worktree', exact: true }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Delete this worktree?' })
      await expectInsideWindow(page, dialog)
      await expectNoPageOverflow(page)
      // The last planned step is reachable by scrolling the dialog.
      await expectReachableByScrolling(
        page,
        dialog.getByRole('list', { name: 'Planned steps' }).getByRole('listitem').last()
      )
      await expectReachableByScrolling(page, dialog.getByRole('button', { name: 'Cancel' }))
      const confirm = dialog.getByRole('button', { name: 'Delete worktree', exact: true })
      await expectReachableByScrolling(page, confirm)
      await confirm.click()
      await expect(page.getByTestId('actions')).toHaveText('["confirmed"]')
      await expect(dialog).toHaveCount(0)
    })

    test('project settings fits the window and reaches Save, Share and Delete', async ({
      page,
    }) => {
      await page.getByRole('button', { name: 'Project settings', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Fixture project settings' })
      await expectInsideWindow(page, dialog)
      await expectNoPageOverflow(page)
      await expectReachableByScrolling(
        page,
        dialog.getByRole('combobox', { name: 'Project directory' })
      )
      await expectReachableByScrolling(page, dialog.getByRole('button', { name: 'Save changes' }))
      await expectReachableByScrolling(page, dialog.getByRole('button', { name: /Delete project/ }))
      await dialog.getByRole('button', { name: /Share/ }).scrollIntoViewIfNeeded()
      await expectPressable(page, dialog.getByRole('button', { name: /Share/ }))
    })

    test('a dialog nobody sized still stays inside the window and scrolls', async ({ page }) => {
      await page.getByRole('button', { name: 'Unsized dialog', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Unsized dialog' })
      await expectInsideWindow(page, dialog)
      await expectReachableByScrolling(page, dialog.getByRole('button', { name: 'Done' }))
    })

    test('a short naming dialog stays centred and fully visible', async ({ page }) => {
      await page.getByRole('button', { name: 'Rename', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Rename project' })
      await expectInsideWindow(page, dialog)
      await expectPressable(page, dialog.getByRole('button', { name: 'Rename', exact: true }))
    })
  })
}
