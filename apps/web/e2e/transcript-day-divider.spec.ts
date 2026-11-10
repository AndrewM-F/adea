import { expect } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

test.use({ timezoneId: 'UTC', locale: 'en-US' })

test('transcript day dividers distinguish years in the rendered conversation', async ({ page }) => {
  await page.route('**/__transcript-days?*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto('/__transcript-days?transcript-days=1')
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/group-addressing-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
  await expect(page.getByText('Earlier year message')).toBeVisible()
  await expect(page.getByText('New year message')).toBeVisible()
  await expect(page.getByText('Same day message')).toBeVisible()
  await expect(page.getByText('Next day message')).toBeVisible()
  const days = page.getByRole('separator').filter({ hasText: 'January' })
  await expect(days).toHaveCount(2)
  await expect(days.nth(0)).toHaveText('January 2, 2026')
  await expect(days.nth(1)).toHaveText('January 3, 2026')
  const existingMessage = page.getByText('New year message')
  await existingMessage.evaluate((node) => node.setAttribute('data-preserved-probe', 'yes'))
  const composer = page.getByRole('textbox')
  await composer.fill('A newly appended message')
  await composer.press('Enter')
  const appended = page.getByText('A newly appended message')
  await expect(appended).toBeVisible()
  const timestamp = await appended
    .locator('xpath=ancestor::*[@data-message-id]')
    .locator('time')
    .getAttribute('datetime')
  expect(timestamp).toBeTruthy()
  const appendedDay = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(timestamp!))
  await expect(page.getByRole('separator').filter({ hasText: appendedDay }).last()).toBeVisible()
  await expect(existingMessage).toHaveAttribute('data-preserved-probe', 'yes')
  await expect(days.nth(0)).toHaveText('January 2, 2026')
  await expect(days.nth(1)).toHaveText('January 3, 2026')
})
