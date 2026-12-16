// Direct first-run onboarding through Dev view's production DevFirstRun.
// Lead configuration never gates direct sessions: the lead route is broken in
// this harness and must never be called from the direct path.
import { expect, type Page } from '@playwright/test'

import {
  DESKTOP_FIRST_RUN_ENTRY_HARNESS_PATH,
  desktopFirstRunEntryHarnessHtml,
  desktopFirstRunEntryHarnessModuleSource,
} from './helpers/desktop-first-run-entry-harness'
import { test } from './helpers/app-harness-test'

// The picker installs by the device's platform: a Mac here. Playwright's Desktop Chrome reports
// Windows, where a harness with only a shell installer links out instead (Get).
const MAC_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
test.use({ userAgent: MAC_USER_AGENT })

async function mount(page: Page, pi: 'ready' | 'absent') {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript((value) => {
    ;(window as unknown as { adeaFirstRunPi: string }).adeaFirstRunPi = value
  }, pi)
  await page.route('**' + DESKTOP_FIRST_RUN_ENTRY_HARNESS_PATH, (route) =>
    route.fulfill({ contentType: 'text/html', body: desktopFirstRunEntryHarnessHtml() })
  )
  await page.goto(DESKTOP_FIRST_RUN_ENTRY_HARNESS_PATH)
  await page.addScriptTag({ type: 'module', content: desktopFirstRunEntryHarnessModuleSource() })
  return errors
}

test('direct first-run composer opens while the lead route is broken and never calls it', async ({
  page,
}) => {
  const errors = await mount(page, 'ready')
  await expect(page.getByRole('heading', { name: 'What should we work on?' })).toBeVisible({
    timeout: 30_000,
  })
  await page.getByLabel('Your first message').fill('a direct session')
  await expect(page.getByRole('button', { name: 'Start conversation' })).toBeEnabled()
  expect(await page.evaluate(() => window.directFirstRunHarness.report())).toMatchObject({
    leadCalls: 0,
  })
  expect(errors).toEqual([])
})

test('a device with no harness opens the install picker and never reads lead state', async ({
  page,
}) => {
  const errors = await mount(page, 'absent')
  await expect(
    page.getByRole('heading', { name: 'Install a harness to start' }).first()
  ).toBeVisible({
    timeout: 30_000,
  })
  // The picker opens by itself: Claude Code, Codex, Antigravity and Pi up front, the rest behind Discover more.
  const picker = page.getByRole('dialog')
  for (const name of ['Claude Code', 'Codex', 'Antigravity', 'Pi'])
    await expect(picker.getByRole('button', { name: `Install ${name}` })).toBeVisible()
  await picker.getByRole('button', { name: 'Discover more' }).click()
  await expect(picker.getByRole('button', { name: 'Install OpenCode' })).toBeVisible()
  // It encourages, never forces: Not now closes it and Choose a harness opens it again.
  await picker.getByRole('button', { name: 'Not now' }).click()
  await expect(page.getByRole('button', { name: 'Choose a harness' })).toBeVisible()
  expect(await page.evaluate(() => window.directFirstRunHarness.report())).toMatchObject({
    leadCalls: 0,
  })
  expect(errors).toEqual([])
})
