import { expect, test } from './support/fixtures'
import type { Page } from '@playwright/test'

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
    '/__lead-roles': 'e2e/helpers/lead-role-choices-harness-app.tsx',
    '/__lead-client-swap': 'e2e/helpers/lead-role-client-swap-harness-app.tsx',
  })
  url = `${harness.origin}/__lead-roles`
})
test.afterAll(async () => {
  await harness?.close()
})

type PickerLabel = 'Lead model'

/**
 * The composer-bar control for a role. The lead model is the shared ModelSelector, a group named
 * for the role whose trigger reads "Model: <current pick>".
 * Delegated agents use the workspace's model for them, so the composer has no picker for it.
 */
const picker = (page: Page, label: PickerLabel) =>
  page.getByRole('group', { name: label, exact: true }).getByRole('button')

/** One row in an open picker, by its name, in its searchable model list. */
const option = (page: Page, name: string) =>
  page
    .locator('[role="option"], [role="menuitemradio"]')
    .filter({ has: page.getByText(name, { exact: true }) })

async function pick(page: Page, label: PickerLabel, name: string) {
  await picker(page, label).click()
  await option(page, name).click()
  await expect(option(page, name)).toHaveCount(0)
}

// Scripted HTTP tests real chooser/composer/client transport, independently of CP execution.
test('a lead choice reaches canonical admission and lost-ACK retry keeps the same ref', async ({
  page,
}) => {
  await page.goto(url)
  await pick(page, 'Lead model', 'model-a')
  // One model selector only: delegated agents follow the workspace's default.
  await expect(page.getByRole('group', { name: 'Model for delegated agents' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved choices')).toHaveText(
    JSON.stringify({ lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 } })
  )
  await expect(page.getByLabel('Message posts')).toHaveText('1')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('1')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Message posts')).toHaveText('2')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('1')
  await expect(page.getByRole('textbox')).toHaveValue('Unsent lead question')
})
test('revoked choice blocks before message admission and retains the independent draft', async ({
  page,
}) => {
  await page.goto(url)
  await pick(page, 'Lead model', 'model-a')
  await page.getByRole('button', { name: 'Revoke selected models', exact: true }).click()
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Not sent. Your draft is kept.', { exact: true })
  ).toBeVisible()
  await expect(page.getByLabel('Message posts')).toHaveText('0')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('0')
  await expect(page.getByRole('textbox')).toHaveValue('Unsent lead question')
})

test('audience invalidation resets choices without losing draft', async ({ page }) => {
  await page.goto(url)
  await pick(page, 'Lead model', 'model-b')
  await page.getByRole('button', { name: 'Invalidate audience', exact: true }).click()
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Model: Default')
  await expect(page.getByRole('textbox')).toHaveValue('Unsent lead question')
})

test('explicit lead choice shows account, auth and recorded payer before the start request', async ({
  page,
}) => {
  await page.goto(url)
  await pick(page, 'Lead model', 'model-a')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved choices')).toContainText(`msel_${'a'.repeat(32)}`)
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  const disclosure = page.getByLabel('Current model and payer')
  await expect(disclosure).toContainText('model-a')
  await expect(disclosure).toContainText('Recorded workspace payer · API key')
  await expect(disclosure).toHaveAttribute(
    'title',
    'scripted · account account-a · paid with your API key · payer Recorded workspace payer (payer:workspace)'
  )
  await expect(page.getByLabel('Lead starts')).toHaveText('0')
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Confirm payer', exact: true }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByLabel('Lead starts')).toHaveText('1')
  await expect(page.getByLabel('Started selection ref')).toHaveText(`msel_${'a'.repeat(32)}`)
})

test('client replacement refetches choices and a late old-client response cannot admit a message', async ({
  page,
}) => {
  await page.goto(url.replace('/__lead-roles', '/__lead-client-swap'))
  await expect(page.getByText('Existing history')).toBeVisible()
  await expect(page.getByLabel('Old lists')).not.toHaveText('0')
  await pick(page, 'Lead model', 'model-old')
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Model: model-old')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Old resolves')).toHaveText('1')
  await expect(page.locator('[data-message-id="optimistic-message"]')).toBeVisible()
  await page.getByRole('button', { name: 'Replace signed client', exact: true }).click()
  await expect(page.getByLabel('Active client')).toHaveText('replacement')
  await expect(page.locator('[data-message-id="optimistic-message"]')).toHaveCount(0)
  await expect(page.getByLabel('Replacement lists')).not.toHaveText('0')
  // The old client's pick is dropped with it.
  await expect(picker(page, 'Lead model')).not.toHaveAccessibleName(/model-old/)
  await picker(page, 'Lead model').click()
  await expect(option(page, 'model-replacement')).toBeVisible()
  await expect(option(page, 'model-old')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Release old response', exact: true }).click()
  await expect(page.getByLabel('Message post clients')).toHaveText('')
  await expect(page.getByRole('textbox')).toHaveValue('Retained draft')
  await pick(page, 'Lead model', 'model-replacement')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Replacement resolves')).toHaveText('1')
  await expect(page.getByLabel('Message post clients')).toHaveText('replacement')
})

test('the workspace default sends no model picks and choosing it drops an earlier pick', async ({
  page,
}) => {
  await page.goto(url)
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Model: Default')
  await pick(page, 'Lead model', 'model-a')
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Model: model-a')
  await pick(page, 'Lead model', 'Default')
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Model: Default')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved choices')).toHaveText('null')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('0')
})

test("the lead model list is searchable, ranked, and says each model's price and speed", async ({
  page,
}) => {
  await page.goto(`${url}?priced`)
  await picker(page, 'Lead model').click()
  const search = page.getByPlaceholder('Search models')
  await expect(search).toBeFocused()
  const rows = page.getByRole('option').filter({ hasText: /^model-/ })
  // Ranked by the stored order preference (Balanced unless changed).
  await expect(rows.first()).toContainText('model-b')
  await expect(option(page, 'model-b')).toContainText(
    '$0.25 per 1M tokens · about 600 ms (measured here)'
  )
  await expect(option(page, 'model-a')).toContainText(
    '$3.50 per 1M tokens · about 4.0 s (estimated)'
  )
  await search.fill('no such model')
  await expect(rows).toHaveCount(0)
  await expect(page.getByText('No model matches.')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker(page, 'Lead model')).toBeFocused()
  // Searching never picks for the person: nothing is requested until one is chosen.
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Model: Default')
})

test('the machine’s default payer goes with the message, and is still reviewed before the lead starts', async ({
  page,
}) => {
  // Who pays is set once in Settings › Machines › Octy; the composer offers no pill for it.
  await page.addInitScript(() => localStorage.setItem('adea.octy-payer.fixture', 'byo_api'))
  await page.goto(`${url}?payers`)
  await expect(page.getByRole('button', { name: /^Who pays: / })).toHaveCount(0)
  await pick(page, 'Lead model', 'model-a')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved payer')).toHaveText(
    JSON.stringify({ fundingSource: 'byo_api' })
  )
  // The payer is still reviewed and confirmed exactly before the lead starts.
  await page.getByRole('button', { name: 'Review model and payer', exact: true }).click()
  await expect(page.getByLabel('Current model and payer')).toContainText(
    'Recorded workspace payer · API key'
  )
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Confirm payer', exact: true }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByLabel('Lead starts')).toHaveText('1')
})

test('with no default payer the message asks for none', async ({ page }) => {
  await page.goto(`${url}?payers`)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved payer')).toHaveText('null')
})

test('a model that can think harder offers Reasoning, and the chosen level goes with the lead pick', async ({
  page,
}) => {
  await page.goto(`${url}?effort`)
  const reasoning = page.getByRole('button', { name: /^Reasoning: / })
  // A model with no levels has no Reasoning pill.
  await pick(page, 'Lead model', 'model-b')
  await expect(reasoning).toHaveCount(0)
  // A model with levels pre-selects a real one (Pi's default), never a "default" row.
  await pick(page, 'Lead model', 'model-a')
  await expect(reasoning).toHaveAccessibleName('Reasoning: Medium')
  await reasoning.click()
  await expect(page.getByRole('menuitemradio')).toHaveText(['Off', 'Low', 'Medium', 'High'])
  await page.getByRole('menuitemradio', { name: 'High' }).click()
  await expect(reasoning).toHaveAccessibleName('Reasoning: High')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Resolved efforts')).toHaveText('lead:high')
})
