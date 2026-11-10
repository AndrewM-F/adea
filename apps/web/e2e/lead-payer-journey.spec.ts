import { expect, test } from '@playwright/test'

import {
  startBundledHarnessServer,
  type BundledHarnessServer,
} from './helpers/bundled-harness-server'

let harness: BundledHarnessServer | undefined
let url = ''
// One development build of the harness, served as files: a fresh browser context per test then
// loads a few bundled modules instead of the dev server's unbundled module graph.
test.beforeAll(async () => {
  harness = await startBundledHarnessServer({
    '/__lead-payer': 'e2e/helpers/lead-payer-journey-harness-app.tsx',
  })
  url = `${harness.origin}/__lead-payer`
})
test.afterAll(async () => {
  await harness?.close()
})

// These mounted tests use scripted API responses, independently of the blocked CP selection seam.
async function review(page: import('@playwright/test').Page) {
  await page.goto(url)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  const disclosure = page.getByLabel('Current model and payer')
  await expect(disclosure).toContainText('Provider: scripted-provider · Model: chosen-model')
  await expect(disclosure).toContainText('Account: provider-account:separate-from-payer')
  await expect(disclosure).toContainText('Authentication: api_key')
  await expect(disclosure).toContainText('Funding: byo_api · Payer: Recorded workspace payer')
  await expect(disclosure).toContainText('workspace_account, payer:recorded-owner')
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByRole('button', { name: 'Start lead turn', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Confirm this model and payer', exact: true }).click()
}

test('exact payer must be reviewed before explicit start; cancellation acknowledgement is not termination', async ({
  page,
}) => {
  await review(page)
  await page.getByRole('button', { name: 'Start lead turn', exact: true }).click()
  await expect(page.getByLabel('Start requests')).toHaveText('1')
  await page.getByRole('button', { name: 'Request cancellation', exact: true }).click()
  await expect(page.getByLabel('Cancel requests')).toHaveText('1')
  await expect(page.getByText('Cancellation requested', { exact: true })).toBeVisible()
  await expect(
    page.getByText('The outcome and any provider charge remain unconfirmed', { exact: false })
  ).toBeVisible()
  await expect(page.getByLabel('Timeline changes')).toHaveText('0')
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('changed payer revision after review blocks start without silently admitting a new attempt', async ({
  page,
}) => {
  await review(page)
  await page.getByRole('button', { name: 'Change recorded payer revision' }).click()
  await page.getByRole('button', { name: 'Start lead turn', exact: true }).click()
  await expect(
    page.getByText('A new canonical admission is required; retry controls are not yet available.', {
      exact: false,
    })
  ).toBeVisible()
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('audience invalidation while funding is awaited cannot dispatch from an old confirmation', async ({
  page,
}) => {
  await review(page)
  await page.getByRole('button', { name: 'Hold funding response' }).click()
  await page.getByRole('button', { name: 'Start lead turn', exact: true }).click()
  await page.getByRole('button', { name: 'Invalidate audience' }).click()
  await page.getByRole('button', { name: 'Release funding response' }).click()
  await expect(page.getByLabel('Settled funding responses')).toHaveText('3')
  await expect(
    page.getByRole('button', { name: 'Confirm this model and payer', exact: true })
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start lead turn', exact: true })).toBeDisabled()
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByLabel('Timeline changes')).toHaveText('0')
})

test('a refused readiness check names its remedy, starts nothing and keeps the independent draft', async ({
  page,
}) => {
  await page.goto(`${url}?refusePrepare=QUOTA_EXHAUSTED`)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  const notice = page.getByText('Nothing ran and no other model was substituted.', { exact: false })
  await expect(notice).toContainText('Review provider quota or choose another connection.')
  await expect(notice).toContainText('Your saved message, draft and lead customization')
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByRole('button', { name: 'Start lead turn', exact: true })).toHaveCount(0)
  // The status read that follows does not repeat the refusal, and the view still reports it.
  await page.getByRole('button', { name: 'Refresh lead status', exact: true }).click()
  await expect(notice).toBeVisible()
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('a blocked payer read names its remedy and cannot start', async ({ page }) => {
  await page.goto(`${url}?fundingBlocked=CREDENTIAL_EXPIRED`)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  await expect(
    page.getByText('Current payer authorization is blocked.', { exact: false })
  ).toContainText('Choose a connection with a valid credential in workspace settings.')
  await expect(page.getByLabel('Current model and payer')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Start lead turn', exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})
