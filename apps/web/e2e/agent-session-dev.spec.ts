import { expect } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

// #1173: a session Octy runs for the workspace (a lead turn or a child job) has no project, so
// Dev opens it in a read-only view keyed by runtimeSessionId. The view reads the session and its
// transcript and nothing else.

type Harness = {
  report(): { operations: string[]; refused: string[] }
  failNext(): void
}

test('Dev shows an Octy session read-only from its runtimeSessionId', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  // A blank page on the app's origin for the bundled harness (app-harness-test) to mount into.
  const path = '/__agent-session-dev'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"><title>Octy session Dev test</title></head><body><div id="app"></div></body></html>',
    })
  )
  await page.goto(path)
  await page.evaluate(
    async (url) => {
      await import(/* @vite-ignore */ url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/agent-session-dev-harness-app.tsx')
  )
  const report = () =>
    page.evaluate(() =>
      (window as unknown as { agentSessionHarness: Harness }).agentSessionHarness.report()
    )

  await page.getByRole('button', { name: 'Open Octy session in Dev' }).click({ timeout: 30_000 })
  const view = page.getByRole('main', { name: 'Octy session' })
  await expect(view).toHaveAttribute('data-runtime-session-id', 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV')
  await expect(view.getByRole('heading', { name: 'Reviewer' })).toBeVisible()
  await expect(view).toContainText('completed')
  await expect(view).toContainText('Review the release notes', { timeout: 30_000 })
  await expect(view).toContainText('The release notes are ready for review.')
  // Read-only: no way to send, cancel, attach a terminal or answer from here.
  await expect(view.getByRole('button', { name: /send|cancel|terminal|stop/i })).toHaveCount(0)
  await expect(view.getByRole('textbox')).toHaveCount(0)

  // A failed read says so and can be tried again.
  await view.getByRole('button', { name: 'Back to Dev' }).click()
  await page.evaluate(() =>
    (window as unknown as { agentSessionHarness: Harness }).agentSessionHarness.failNext()
  )
  await page.getByRole('button', { name: 'Open Octy session in Dev' }).click()
  // Nothing else to show, so the failure takes the view's room in place.
  await expect(view.getByText('This session could not be read right now.')).toBeVisible()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(view.getByRole('heading', { name: 'Reviewer' })).toBeVisible()
  await expect(view.getByText('This session could not be read right now.')).toHaveCount(0)

  const { operations, refused } = await report()
  expect(refused).toEqual([])
  expect(new Set(operations)).toEqual(new Set(['dev.session.list', 'dev.session.history']))
  expect(errors).toEqual([])
})
