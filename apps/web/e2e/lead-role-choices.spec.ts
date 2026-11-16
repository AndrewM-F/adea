import { expect, test, type Page } from '@playwright/test'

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

type PickerLabel = 'Lead model' | 'Model for delegated agents' | 'Who pays'

/** The composer-bar dropdown for a role; its name is "<label>: <current pick>". */
const picker = (page: Page, label: PickerLabel) =>
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant, anchored; not attacker input
  page.getByRole('button', { name: new RegExp(`^${label}: `) })

/** One model row in an open picker menu, by its model name. */
const option = (page: Page, model: string) =>
  page.getByRole('menuitemradio').filter({ has: page.getByText(model, { exact: true }) })

async function pick(page: Page, label: PickerLabel, model: string) {
  await picker(page, label).click()
  await option(page, model).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
}

// Scripted HTTP tests real chooser/composer/client transport, independently of CP execution.
test('distinct role choices reach canonical admission and lost-ACK retry keeps the same refs', async ({
  page,
}) => {
  await page.goto(url)
  await pick(page, 'Lead model', 'model-a')
  await pick(page, 'Model for delegated agents', 'model-b')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved choices')).toHaveText(
    JSON.stringify({
      lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 },
      child: { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 1 },
    })
  )
  await expect(page.getByLabel('Message posts')).toHaveText('1')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('2')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Message posts')).toHaveText('2')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('2')
  await expect(page.getByRole('textbox')).toHaveValue('Unsent lead question')
})
test('revoked choice blocks before message admission and retains the independent draft', async ({
  page,
}) => {
  await page.goto(url)
  await pick(page, 'Lead model', 'model-a')
  await page.getByRole('button', { name: 'Revoke selected models', exact: true }).click()
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Not sent. Your draft is kept.')).toBeVisible()
  await expect(page.getByLabel('Message posts')).toHaveText('0')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('0')
  await expect(page.getByRole('textbox')).toHaveValue('Unsent lead question')
})

test('child-only override stays separate and audience invalidation resets choices without losing draft', async ({
  page,
}) => {
  await page.goto(url)
  await pick(page, 'Model for delegated agents', 'model-b')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved choices')).toHaveText(
    JSON.stringify({ child: { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 1 } })
  )
  await expect(page.getByLabel('Selection resolutions')).toHaveText('1')
  await page.getByRole('button', { name: 'Invalidate audience', exact: true }).click()
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Lead model: Lead: default')
  await expect(picker(page, 'Model for delegated agents')).toHaveAccessibleName(
    'Model for delegated agents: Agents: default'
  )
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
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Lead model: model-old')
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
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Lead model: Lead: default')
  await pick(page, 'Lead model', 'model-a')
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Lead model: model-a')
  await pick(page, 'Lead model', 'Workspace default')
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Lead model: Lead: default')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved choices')).toHaveText('null')
  await expect(page.getByLabel('Selection resolutions')).toHaveText('0')
})

test('the lead menu orders models by Cost, Balanced or Latency and says why', async ({ page }) => {
  await page.goto(`${url}?priced`)
  const order = () =>
    page
      .getByRole('menuitemradio')
      .filter({ hasText: /^model-/ })
      .evaluateAll((rows) => rows.map((row) => row.querySelector('.font-medium')?.textContent))
  const orderBy = (label: string) =>
    page.getByRole('menuitemradio').filter({ has: page.getByText(label, { exact: true }) })
  await picker(page, 'Lead model').focus()
  await page.keyboard.press('ArrowDown')
  // Wait for the menu's deferred autofocus before issuing navigation keys.
  await expect(option(page, 'Workspace default')).toBeFocused()
  // Compact rows expose price and speed on keyboard focus, without pointer hover.
  await expect(orderBy('Balanced')).toHaveAttribute('aria-checked', 'true')
  await expect.poll(order).toEqual(['model-b', 'model-a'])
  await page.keyboard.press('Home')
  await expect(option(page, 'Workspace default')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(option(page, 'model-b')).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveText(
    '$0.25 per 1M tokens · about 600 ms (measured here)'
  )
  await expect(option(page, 'model-b')).toHaveAccessibleDescription(
    '$0.25 per 1M tokens · about 600 ms (measured here)'
  )
  await page.keyboard.press('ArrowDown')
  await expect(option(page, 'model-a')).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveText(
    '$3.50 per 1M tokens · about 4.0 s (estimated)'
  )
  for (const label of ['Cost', 'Latency']) {
    await orderBy(label).click()
    await picker(page, 'Lead model').click()
    await expect(orderBy(label)).toHaveAttribute('aria-checked', 'true')
    await expect.poll(order).toEqual(['model-b', 'model-a'])
  }
  await page.keyboard.press('Escape')
  await expect(picker(page, 'Lead model')).toBeFocused()
  // Ordering never picks for the person: nothing is requested until one is chosen.
  await expect(picker(page, 'Lead model')).toHaveAccessibleName('Lead model: Lead: default')
})

test('who pays lists the payers the machine offers, and the pick goes with the message', async ({
  page,
}) => {
  await page.goto(`${url}?payers`)
  await expect(picker(page, 'Who pays')).toHaveAccessibleName('Who pays: Any payer')
  await picker(page, 'Who pays').click()
  await expect(
    page.getByRole('menuitemradio').filter({ hasText: /^(Any payer|Your API key|Adea credits)/ })
  ).toHaveCount(3)
  await expect(option(page, 'Your API key')).toContainText('scripted · account-a')
  await expect(option(page, 'Adea credits')).toContainText('scripted · account-b')
  await option(page, 'Your API key').click()
  await expect(picker(page, 'Who pays')).toHaveAccessibleName('Who pays: Your API key')
  // A lead model paid another way is flagged before anything is sent: Adea would refuse it.
  await pick(page, 'Lead model', 'model-b')
  await picker(page, 'Who pays').click()
  await expect(page.locator('[data-payer-conflict]')).toHaveText(
    'model-b is paid with adea credits, so Adea will refuse to prepare this turn. Pick a model paid with your api key.'
  )
  await page.keyboard.press('Escape')
  await pick(page, 'Lead model', 'model-a')
  await picker(page, 'Who pays').click()
  await expect(page.locator('[data-payer-conflict]')).toHaveCount(0)
  await page.keyboard.press('Escape')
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

test('choosing any payer again sends none', async ({ page }) => {
  await page.goto(`${url}?payers`)
  await pick(page, 'Who pays', 'Adea credits')
  await pick(page, 'Who pays', 'Any payer')
  await expect(picker(page, 'Who pays')).toHaveAccessibleName('Who pays: Any payer')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByLabel('Saved payer')).toHaveText('null')
})
