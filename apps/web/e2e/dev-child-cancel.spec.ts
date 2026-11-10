import { expect } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

// #1177: the Dev view session offers Cancel job on each of the lead's children, the same command
// as the Agent view's child-job rows. Only the asked child is sent, a job in flight or already
// asked to stop offers no second request, an ended job says there is nothing to cancel, and the
// lead's own stop stays a separate control. In-page fakes only. No database.

test('Dev view cancels one child job by its own control and never asks twice', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const path = '/__dev-child-cancel'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/dev-child-cancel-harness-app.tsx')
  await page.evaluate(async (moduleUrl) => {
    await import(/* @vite-ignore */ moduleUrl)
  }, '/@fs' + entry)

  const children = page.getByRole('region', { name: 'Child delegations' })
  await expect(children).toContainText('researcher', { timeout: 30_000 })
  const researcher = children.getByRole('button', { name: 'Cancel job: researcher' })
  const reviewer = children.getByRole('button', { name: 'Cancel job: reviewer' })
  await expect(researcher).toBeEnabled()
  await expect(reviewer).toBeDisabled()
  await expect(children).toContainText('This job is completed; there is nothing to cancel.')

  // The Job cancel row points at the child rows instead of naming a missing contract.
  await expect(
    page.getByText('Cancel a job from its own row under Child delegations.')
  ).toBeVisible()
  await expect(page.getByText('durable job cancellation requires')).toHaveCount(0)

  await researcher.click()
  await expect(researcher).toBeDisabled()
  await expect(children).toContainText('A cancellation request for this job is in flight.')
  await researcher.click({ force: true })
  await page.evaluate(() => window.devChildCancel.answer())

  await expect(children).toContainText(
    'Cancellation of researcher is requested. It stays pending until the runtime confirms it.'
  )
  await expect(researcher).toBeDisabled()
  await expect(children).toContainText(
    'Cancellation is already requested. It stays pending until the runtime confirms it.'
  )
  expect(await page.evaluate(() => window.devChildCancel.calls())).toEqual([
    'dlg_01ARZ3NDEKTSV4RRFFQ69G5FA1',
  ])
  expect(errors).toEqual([])
})
