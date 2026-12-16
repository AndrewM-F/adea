import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

import {
  DESKTOP_FIRST_RUN_ENTRY_HARNESS_PATH,
  desktopFirstRunEntryHarnessHtml,
  desktopFirstRunEntryHarnessModuleSource,
} from './helpers/desktop-first-run-entry-harness'
import {
  expectInsideWindow,
  expectNoPageOverflow,
  expectPressable,
  MAC_WINDOWS,
} from './helpers/window-fit'
import { test } from './helpers/app-harness-test'

test.use({ headless: true })

/*
 * Flow tests for the screens a first launch walks through, at the window sizes
 * the desktop app opens at: the controls a person must press to get going are
 * on screen and unobstructed, and nothing scrolls sideways.
 */

async function mountFirstRun(page: Page, pi: 'ready' | 'absent') {
  await page.addInitScript((value) => {
    ;(window as unknown as { adeaFirstRunPi: string }).adeaFirstRunPi = value
  }, pi)
  await page.route('**' + DESKTOP_FIRST_RUN_ENTRY_HARNESS_PATH, (route) =>
    route.fulfill({ contentType: 'text/html', body: desktopFirstRunEntryHarnessHtml() })
  )
  await page.goto(DESKTOP_FIRST_RUN_ENTRY_HARNESS_PATH)
  await page.addScriptTag({ type: 'module', content: desktopFirstRunEntryHarnessModuleSource() })
}

async function mountStartSurface(page: Page) {
  const path = '/__desktop-start-surface'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head><style>html,body,#harness-root{margin:0;height:100%;}</style></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  await page.evaluate(
    async (moduleUrl) => {
      await import(/* @vite-ignore */ moduleUrl)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/desktop-start-surface-harness-app.tsx')
  )
}

for (const windowSize of MAC_WINDOWS) {
  test.describe(`at a ${windowSize.name} Mac window`, () => {
    test.use({ viewport: { width: windowSize.width, height: windowSize.height } })

    test('the first conversation can be written and started', async ({ page }) => {
      await mountFirstRun(page, 'ready')
      await expect(page.getByRole('heading', { name: 'What should we work on?' })).toBeVisible({
        timeout: 30_000,
      })
      const message = page.getByLabel('Your first message')
      await expectPressable(page, message)
      await message.fill('a direct session')
      await expectPressable(page, page.getByRole('button', { name: 'Start conversation' }))
      await expectNoPageOverflow(page)
    })

    test('the harness install picker keeps its actions on screen', async ({ page }) => {
      await mountFirstRun(page, 'absent')
      const picker = page.getByRole('dialog')
      await expect(picker.getByRole('button', { name: 'Install Pi' })).toBeVisible({
        timeout: 30_000,
      })
      await expectPressable(page, picker.getByRole('button', { name: 'Install Claude Code' }))
      await expectPressable(page, picker.getByRole('button', { name: 'Not now' }))
      await expectNoPageOverflow(page)
    })

    test('the offline start surface keeps Try again on screen without a sign-in prompt', async ({
      page,
    }) => {
      await mountStartSurface(page)
      const tryAgain = page.getByRole('button', { name: 'Try again' })
      await expectPressable(page, tryAgain)
      await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0)
      await expectNoPageOverflow(page)
    })

    for (const view of ['agent', 'dev', 'virtual']) {
      test(`the ${view} view fills the window without scrolling sideways`, async ({ page }) => {
        await page.goto(`/?view=${view}`)
        await expect(page.getByRole('main')).toBeVisible()
        await expectNoPageOverflow(page)
        // The shell chrome (rail, top bar) never extends past the window edge.
        await expectInsideWindow(page, page.getByRole('main'))
      })
    }
  })
}
