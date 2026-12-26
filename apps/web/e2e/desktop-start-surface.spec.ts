import { expect, type Locator } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

async function mount(page: import('@playwright/test').Page, search = '') {
  const path = '/__desktop-start-surface'
  await page.route('**' + path + '*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head><style>html,body,#harness-root{margin:0;height:100%;}</style></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path + search)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/desktop-start-surface-harness-app.tsx')
  await page.evaluate(async (moduleUrl) => {
    await import(/* @vite-ignore */ moduleUrl)
  }, '/@fs' + entry)
  await expect(
    page.getByRole('heading', { name: 'Your workspace, ready when you are.' })
  ).toBeVisible()
}

/** The rendered paint of one action button, plus the document's resolved
 * `--primary` token for the filled-rung comparison. */
async function paintOf(button: Locator, page: import('@playwright/test').Page) {
  const paint = await button.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      background: style.backgroundColor,
      borderStyle: style.borderBottomStyle,
      borderColor: style.borderBottomColor,
    }
  })
  const primaryPaint = await page.evaluate(() => {
    const probe = document.createElement('div')
    probe.style.backgroundColor = 'var(--primary)'
    document.body.append(probe)
    const value = getComputedStyle(probe).backgroundColor
    probe.remove()
    return value
  })
  return { ...paint, primaryPaint }
}

test('the offline start surface offers retry without prompting for sign-in', async ({ page }) => {
  await mount(page)

  // A failed bootstrap offers recovery without sending the user to account login.
  const actions = page.locator('.auth-actions')
  const tryAgain = actions.getByRole('button', { name: 'Try again' })
  await expect(tryAgain).toBeVisible()
  await expect(actions.getByRole('button', { name: 'Sign in' })).toHaveCount(0)

  const retryPaint = await paintOf(tryAgain, page)

  // The retry action is the filled primary rung.
  expect(retryPaint.background).toBe(retryPaint.primaryPaint)
})

test('Settings stays in reach when no workspace could open', async ({ page }) => {
  await mount(page)
  const actions = page.locator('.auth-actions')
  const settings = actions.getByRole('button', { name: 'Settings', exact: true })
  await expect(settings).toBeVisible()
  // Try again stays the one filled action; Settings is the quieter outline beside it.
  const settingsPaint = await paintOf(settings, page)
  expect(settingsPaint.background).not.toBe(settingsPaint.primaryPaint)
  expect(settingsPaint.borderStyle).toBe('solid')
  await expect(actions.getByRole('button')).toHaveText(['Try again', 'Settings'])

  // Keyboard alone: Tab from Try again reaches Settings, Enter opens the dialog.
  await actions.getByRole('button', { name: 'Try again' }).focus()
  await page.keyboard.press('Tab')
  await expect(settings).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(dialog).toBeVisible()

  // Only the sections that need no workspace, opening on Keyboard shortcuts.
  const nav = dialog.getByRole('tablist', { name: 'Settings sections' })
  for (const label of ['Keyboard shortcuts', 'Sync', 'Permissions'])
    await expect(nav.getByRole('tab', { name: label })).toBeVisible()
  for (const label of ['Account & app', 'Workspaces', 'Agents', 'Archived sessions'])
    await expect(nav.getByRole('tab', { name: label })).toHaveCount(0)
  await expect(nav.getByRole('tab', { name: 'Keyboard shortcuts' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(dialog.getByRole('searchbox', { name: 'Search shortcuts' })).toBeVisible()

  // Each section shows the panel the full dialog shows.
  await nav.getByRole('tab', { name: 'Sync', exact: true }).click()
  await expect(dialog.getByText('Every file in ~/Adea/Artifacts.')).toBeVisible()
  await nav.getByRole('tab', { name: 'Permissions' }).click()
  await expect(dialog.getByText(/Cannot check/).first()).toBeVisible()

  // Escape closes it and gives focus back to Settings.
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(settings).toBeFocused()
})

test('Settings leaves Permissions out when the host has no permissions service', async ({
  page,
}) => {
  await mount(page, '?permissions=0')
  await page.locator('.auth-actions').getByRole('button', { name: 'Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const nav = dialog.getByRole('tablist', { name: 'Settings sections' })
  await expect(nav.getByRole('tab', { name: 'Sync', exact: true })).toBeVisible()
  await expect(nav.getByRole('tab', { name: 'Permissions' })).toHaveCount(0)
})
