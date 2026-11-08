import { expect, test, type Locator, type Page } from '@playwright/test'

import {
  AGENT_VIEW_LOCAL_API_KEY,
  agentViewLocalBundle,
  openAgentViewLocal,
  startAgentViewSidecar,
  type Sidecar,
} from './helpers/agent-view-local-harness'

/** The control is on screen, not clipped by the window, and nothing sits on top of it. */
async function expectReachable(locator: Locator) {
  await locator.scrollIntoViewIfNeeded()
  await expect(locator).toBeVisible()
  const reachable = await locator.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    const hit = document.elementFromPoint(x, y)
    return {
      inWindow:
        box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
      unobstructed:
        hit !== null && (element === hit || element.contains(hit) || hit.contains(element)),
    }
  })
  expect(reachable).toMatchObject({ inWindow: true, unobstructed: true })
}

// The flows need a Pi host that serves model connections, which the control-plane release bundle
// pinned for the desktop app (pi-host-pin.json) may predate (its model calls answer
// MODEL_CONNECTIONS_NOT_CONFIGURED). Build the host from control-plane main:
//
//   cd control-plane && bun install --frozen-lockfile && bun run build \
//     && bun apps/local-control-plane/scripts/build-pi-host-bundle.mts /tmp/pi-host-main
//   ADEA_PI_HOST_BUNDLE=/tmp/pi-host-main/pi-host.js npx playwright test apps/web/e2e/agent-view-local.spec.ts
test.skip(!agentViewLocalBundle, 'ADEA_PI_HOST_BUNDLE names the pi-host bundle the flows run on')
test.describe.configure({ mode: 'serial' })

let sidecar: Sidecar | undefined
test.beforeAll(async () => {
  sidecar = await startAgentViewSidecar()
})
test.afterAll(() => sidecar?.stop())

test('no account: add a provider key, register it and choose the models', async ({ page }) => {
  const errors = await openAgentViewLocal(page)
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Connections', exact: true }).click()
  const panel = dialog.getByRole('tabpanel', { name: 'Connections', exact: true })
  await expect(panel.getByRole('heading', { name: 'Provider keys' })).toBeVisible()
  // Nothing in this flow asks for an account.
  await expect(dialog).not.toContainText(/sign in again|signed out|session expired/i)

  await panel.getByRole('button', { name: 'Add provider key…' }).click()
  await panel.getByRole('textbox', { name: 'Provider', exact: true }).fill('openai')
  const secret = panel.getByLabel('Secret', { exact: true })
  await expect(secret).toHaveAttribute('type', 'password')
  await secret.fill(AGENT_VIEW_LOCAL_API_KEY)
  await panel.getByRole('button', { name: 'Add key' }).click()
  await expect(panel.getByRole('status').filter({ hasText: 'openai key added.' })).toBeVisible()
  await expect(panel.getByText(/connector:openai · revision 1/u)).toBeVisible()

  await expect(panel.getByText('Review openai for model use')).toBeVisible()
  await panel.getByRole('button', { name: 'Register model connection' }).click()
  await expect(panel.getByText('Model connection registered.', { exact: false })).toBeVisible()
  await expect(panel.getByText('gpt-5', { exact: true })).toBeVisible()

  for (const role of ['Workspace Lead', 'Workspace Threads', 'Direct Sessions']) {
    const trigger = panel.getByRole('button', { name: new RegExp(`^${role}\\b`, 'u') })
    await expectReachable(trigger)
    await trigger.click()
    await page.getByRole('option', { name: 'openai · gpt-5', exact: true }).click()
    await expect(trigger).toContainText('gpt-5')
    await expect(page.getByRole('listbox')).toHaveCount(0)
  }
  // The secret left once and is never shown again.
  expect(await page.content()).not.toContain(AGENT_VIEW_LOCAL_API_KEY)
  expect(errors).toEqual([])
})

/**
 * Opens the Octy direct conversation as a person does: from the Agents roster the first time,
 * and from the Conversations list once it exists.
 */
async function openOctyConversation(page: Page, existing = true) {
  if (existing) {
    await page
      .getByRole('navigation', { name: 'Conversations' })
      .getByRole('button', { name: 'Octy', exact: true })
      .click()
  } else {
    await page.getByText('Start with an Agent').first().click()
    await page.getByRole('button', { name: 'Open conversation' }).click()
  }
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible()
}

/** Saves a message, reviews the model and payer, and starts the lead turn. */
async function sendAndStart(page: Page, text: string) {
  const composer = page.getByRole('textbox', { name: 'Message' })
  await expectReachable(composer)
  await composer.fill(text)
  await page.keyboard.press('Enter')
  await expect(page.getByText(text, { exact: true })).toBeVisible()
  const review = page.getByRole('button', { name: 'Review model and payer' })
  await expectReachable(review)
  await review.click()
  await expect(page.getByText('Provider: openai · Model: gpt-5')).toBeVisible()
  await page.getByRole('button', { name: 'Confirm this model and payer' }).click()
  const start = page.getByRole('button', { name: 'Start lead turn' })
  await expectReachable(start)
  await start.click()
}

test('no account: start a conversation and read the lead answer', async ({ page }) => {
  const errors = await openAgentViewLocal(page)
  await openOctyConversation(page, false)
  await sendAndStart(page, 'hello octy')
  await expect(page.getByText('Local durable answer from the device Pi host.')).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.locator('body')).not.toContainText(/sign in again|signed out|session expired/i)
  expect(errors).toEqual([])
})

test('no account: answer a question the lead asks and the turn finishes', async ({ page }) => {
  const errors = await openAgentViewLocal(page)
  await openOctyConversation(page)
  await sendAndStart(page, 'please ask me which island')
  const threads = page.getByRole('complementary', { name: 'Threads' })
  await expect(threads.getByText('Which island?')).toBeVisible({ timeout: 60_000 })
  const vieques = threads.getByText('Vieques', { exact: true })
  await expectReachable(vieques)
  await vieques.click()
  const submit = threads.getByRole('button', { name: 'Submit answer' })
  await expectReachable(submit)
  await submit.click()
  await expect(submit).toBeHidden({ timeout: 60_000 })
  await expect(
    threads.getByRole('region', { name: 'Lead thread' }).getByText('completed')
  ).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.getByText('Local durable answer from the device Pi host.')).toHaveCount(3)
  await expect(page.locator('body')).not.toContainText(/sign in again|signed out|session expired/i)
  expect(errors).toEqual([])
})

test('no account: search finds the conversation by name and its messages by text', async ({
  page,
}) => {
  const errors = await openAgentViewLocal(page)
  await openOctyConversation(page)
  // Let the conversation's history open on this machine before it is searched.
  await expect(page.getByText('please ask me which island').first()).toBeVisible()
  await page.getByRole('button', { name: 'Search workspace' }).click()
  const dialog = page.getByRole('dialog', { name: 'Search workspace' })
  const box = dialog.getByRole('combobox')
  await expectReachable(box)
  await box.fill('octy')
  await expect(dialog.getByRole('option', { name: /Octy/ }).first()).toBeVisible()
  await box.fill('island')
  const message = dialog.getByRole('option', { name: /please ask me which island/ })
  await expectReachable(message)
  await expect(dialog).toContainText('Messages are searched on this device')
  await message.click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible()
  expect(errors).toEqual([])
})

test('no account: delegate to a child and read its conclusion in the conversation', async ({
  page,
}) => {
  const errors = await openAgentViewLocal(page)
  await openOctyConversation(page)
  await sendAndStart(page, 'please delegate the ferry research')
  const threads = page.getByRole('complementary', { name: 'Threads' })
  await expect(
    threads.getByRole('region', { name: 'Lead thread' }).getByText('completed', { exact: true })
  ).toBeVisible({ timeout: 90_000 })
  // The child ran on this machine and its conclusion is delivered to the conversation.
  await expect(page.getByText('Local child conclusion: ferries run twice a day.')).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.locator('body')).not.toContainText(/sign in again|signed out|session expired/i)
  expect(errors).toEqual([])
})

test('no account: New conversation starts a conversation with the lead on this machine (M27)', async ({
  page,
}) => {
  const errors = await openAgentViewLocal(page)
  await page
    .getByRole('region', { name: 'Conversations' })
    .getByRole('button', { name: 'New conversation' })
    .click()
  const dialog = page.getByRole('dialog', { name: 'New conversation' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: 'Conversation name' }).fill('Weekend plan')
  const create = dialog.getByRole('button', { name: 'Create conversation' })
  await expectReachable(create)
  await create.click()
  // Created on this machine: the dialog closes instead of saying the workspace is unavailable.
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible()
  await expect(
    page
      .getByRole('navigation', { name: 'Conversations' })
      .getByRole('button', { name: 'Octy · Weekend plan', exact: true })
  ).toBeVisible()
  await sendAndStart(page, 'hello from a new conversation')
  await expect(page.getByText('Local durable answer from the device Pi host.')).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.locator('body')).not.toContainText(/sign in again|signed out|session expired/i)
  expect(errors).toEqual([])
})
