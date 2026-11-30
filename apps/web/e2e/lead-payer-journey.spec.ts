import { expect, test } from './support/fixtures'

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
  await expect(disclosure).toContainText('chosen-model')
  await expect(disclosure).toContainText('Recorded workspace payer · API key')
  // The full binding stays on the card for review: provider, account apart from the payer, owner.
  await expect(disclosure).toHaveAttribute(
    'title',
    /scripted-provider · account provider-account:separate-from-payer · paid with your API key · payer Recorded workspace payer \(payer:recorded-owner\)/
  )
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Confirm payer', exact: true }).click()
}

test('exact payer must be reviewed before explicit start; cancellation acknowledgement is not termination', async ({
  page,
}) => {
  await review(page)
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByLabel('Start requests')).toHaveText('1')
  await page.getByRole('button', { name: 'Request cancellation', exact: true }).click()
  await expect(page.getByLabel('Cancel requests')).toHaveText('1')
  await expect(page.getByText('Cancelling', { exact: true })).toBeVisible()
  await expect(page.getByText('Charges confirmed once it stops', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Timeline changes')).toHaveText('0')
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('changed payer revision after review blocks start without silently admitting a new attempt', async ({
  page,
}) => {
  await review(page)
  await page.getByRole('button', { name: 'Change recorded payer revision' }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByText('Payer changed. Start a new turn.', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('audience invalidation while funding is awaited cannot dispatch from an old confirmation', async ({
  page,
}) => {
  await review(page)
  await page.getByRole('button', { name: 'Hold funding response' }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await page.getByRole('button', { name: 'Invalidate audience' }).click()
  await page.getByRole('button', { name: 'Release funding response' }).click()
  await expect(page.getByLabel('Settled funding responses')).toHaveText('3')
  await expect(page.getByRole('button', { name: 'Confirm payer', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled()
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByLabel('Timeline changes')).toHaveText('0')
})

test('a refused readiness check names its remedy, starts nothing and keeps the independent draft', async ({
  page,
}) => {
  await page.goto(`${url}?refusePrepare=QUOTA_EXHAUSTED`)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  const notice = page.getByText(
    'Nothing ran. Review provider quota or choose another connection.',
    {
      exact: true,
    }
  )
  await expect(notice).toBeVisible()
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0)
  // The status read that follows does not repeat the refusal, and the view still reports it.
  await page.getByRole('button', { name: 'Refresh status', exact: true }).click()
  await expect(notice).toBeVisible()
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('a blocked payer read names its remedy and cannot start', async ({ page }) => {
  await page.goto(`${url}?fundingBlocked=CREDENTIAL_EXPIRED`)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  await expect(
    page.getByText(
      'Payer blocked. Choose a connection with a valid credential in workspace settings.',
      { exact: true }
    )
  ).toBeVisible()
  await expect(page.getByLabel('Current model and payer')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})

test('a preparation on another payer than the one picked is refused: no payer to confirm, nothing started', async ({
  page,
}) => {
  await page.goto(`${url}?refusePayer`)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  const notice = page.getByText(
    'The payer you picked can’t pay for this turn. Nothing ran. Send again with another payer or model.',
    { exact: true }
  )
  await expect(notice).toBeVisible()
  await expect(page.getByLabel('Prepare requests')).toHaveText('1')
  await expect(page.getByLabel('Current model and payer')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Confirm payer', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Start requests')).toHaveText('0')
  await page.getByRole('button', { name: 'Refresh status', exact: true }).click()
  await expect(notice).toBeVisible()
  await expect(page.getByLabel('Independent draft')).toHaveValue('Unsent independent draft')
})
