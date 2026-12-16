import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

// A blank page on the app's origin for the harness to mount into: the harness module is the
// bundled build (app-harness-test), so the page needs no dev server.
async function openHarnessPage(page: Page) {
  const path = '/__remote-child-dev'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"><title>Remote child Dev test</title></head><body><div id="app"></div></body></html>',
    })
  )
  await page.goto(path)
}

test('Dev reauthorizes a remote child on reopen and fails closed after revocation', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await openHarnessPage(page)
  await page.evaluate(
    async (url) => {
      await import(/* @vite-ignore */ url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/remote-child-dev-harness-app.tsx')
  )
  const calls = () =>
    page.evaluate(() =>
      (window as unknown as { remoteChildHarness: { calls(): number } }).remoteChildHarness.calls()
    )
  await page.getByRole('button', { name: 'Open child in Dev' }).click()
  await expect(page.getByRole('heading', { name: 'Remote child session' })).toBeVisible()
  await expect(page.getByText('Session remote-session')).toBeVisible()
  await expect(page.getByRole('button', { name: /terminal|cancel|send/i })).toHaveCount(0)
  await expect.poll(calls).toBe(1)
  await page.getByRole('button', { name: 'Back to Dev' }).click()
  await page.getByRole('button', { name: 'Open child in Dev' }).click()
  await expect.poll(calls).toBe(2)
  await expect(page.getByText('Session remote-session')).toBeVisible()
  await page.getByRole('button', { name: 'Back to Dev' }).click()
  await page.evaluate(() =>
    (window as unknown as { remoteChildHarness: { defer(): void } }).remoteChildHarness.defer()
  )
  await page.getByRole('button', { name: 'Open child in Dev' }).click()
  await expect(page.getByRole('status', { name: 'Checking access', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back to Dev' }).click()
  await page.evaluate(() =>
    (window as unknown as { remoteChildHarness: { release(): void } }).remoteChildHarness.release()
  )
  await expect(page.getByText('Session remote-session')).toHaveCount(0)
  await page.getByRole('button', { name: 'Open child in Dev' }).click()
  await expect.poll(calls).toBe(4)
  await expect(page.getByText('Session remote-session')).toBeVisible()
  await page.evaluate(() =>
    (window as unknown as { remoteChildHarness: { revoke(): void } }).remoteChildHarness.revoke()
  )
  await page.getByRole('button', { name: 'Recheck access' }).click()
  await expect(
    page.getByText('This child session is unavailable or access has changed.')
  ).toBeVisible()
  await expect(page.getByText('Session remote-session')).toHaveCount(0)
  await expect.poll(calls).toBe(5)
  expect(errors).toEqual([])
})

test('child open affordance requires a verified owner observation', async ({ page }) => {
  await openHarnessPage(page)
  await page.evaluate(
    async (url) => {
      await import(/* @vite-ignore */ url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/remote-child-affordance-harness-app.tsx')
  )
  await page.getByRole('button', { name: 'Old SDK' }).click()
  await expect(page.getByText('Read-only session unavailable')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open read-only session' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Verified owner' }).click()
  await page.getByRole('button', { name: 'Open read-only session' }).click()
  await expect(page.getByTestId('opened')).toHaveText('dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV')
  await page.getByRole('button', { name: 'Old SDK' }).click()
  await expect(page.getByRole('button', { name: 'Open read-only session' })).toHaveCount(0)
})
