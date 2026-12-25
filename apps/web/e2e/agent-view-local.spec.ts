import { expect, test, type Locator, type Page } from '@playwright/test'

import {
  AGENT_VIEW_LOCAL_API_KEY,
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

// The flows run on a real Pi host: the release the desktop app pins, downloaded and checked
// against its sha256 the first time, or a host built from control-plane main named by
// ADEA_PI_HOST_BUNDLE:
//
//   cd control-plane && bun install --frozen-lockfile && bun run build \
//     && bun apps/local-control-plane/scripts/build-pi-host-bundle.mts /tmp/pi-host-main
//   ADEA_PI_HOST_BUNDLE=/tmp/pi-host-main/pi-host.js npx playwright test apps/web/e2e/agent-view-local.spec.ts
test.describe.configure({ mode: 'serial' })

let sidecar: Sidecar | undefined
test.beforeAll(async () => {
  test.setTimeout(180_000)
  sidecar = await startAgentViewSidecar()
})
test.afterAll(() => sidecar?.stop())

/** Open the task created for delegated work and return its detail. */
async function openConversationTaskDetail(page: Page) {
  const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
  const row = tasksPanel.locator('[data-task-row]').first()
  await expect(row).toBeVisible({ timeout: 60_000 })
  await row.click()
  const detail = tasksPanel.locator('[data-task-detail]')
  await expect(detail).toBeVisible()
  return detail
}

test('no account: add a provider from the list, and its models are ready to choose', async ({
  page,
}) => {
  const errors = await openAgentViewLocal(page)
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Providers', exact: true }).click()
  const panel = dialog.getByRole('tabpanel', { name: 'Providers', exact: true })
  await expect(panel.getByRole('heading', { name: 'Providers' })).toBeVisible()
  // Nothing in this flow asks for an account.
  await expect(dialog).not.toContainText(/sign in again|signed out|session expired/i)

  await panel.getByRole('button', { name: 'Add provider' }).click()
  await page.getByRole('button', { name: 'Add an API key' }).click()
  const form = page.getByRole('form', { name: 'Add an API key' })
  await form.getByRole('combobox', { name: 'Provider', exact: true }).fill('OpenAI')
  await page.getByRole('option', { name: 'OpenAI', exact: true }).click()
  const secret = form.getByLabel('API key', { exact: true })
  await expect(secret).toHaveAttribute('type', 'password')
  await secret.fill(AGENT_VIEW_LOCAL_API_KEY)
  await form.getByRole('button', { name: 'Connect' }).click()
  // The model connection is registered and the lead gets its first model without another step.
  // The outcome is a toast, so the Providers list keeps its place.
  await expect(
    page.getByRole('region', { name: 'Notifications' }).filter({ hasText: /OpenAI connected\./u })
  ).toBeVisible({
    timeout: 30_000,
  })
  await expect(panel.getByRole('button', { name: 'OpenAI key actions' })).toBeVisible()

  // The models agents use are in Octy's own section, right after Providers.
  await dialog.getByRole('tab', { name: 'Octy', exact: true }).click()
  const octy = dialog.getByRole('tabpanel', { name: 'Octy', exact: true })
  await expect(octy.getByRole('heading', { name: 'Agent models' })).toBeVisible()
  for (const role of [/^Lead\b/u, /^Tasks\b/u, /^Direct sessions\b/u]) {
    // The default-model trigger is a select-only combobox.
    const trigger = octy.getByRole('combobox', { name: role })
    await expectReachable(trigger)
    await trigger.click()
    await page
      .getByRole('option')
      .filter({ hasText: /^Gpt 5(?! )/u })
      .filter({ hasText: 'OpenAI' })
      .click()
    await expect(trigger).toContainText('Gpt 5')
    await expect(page.getByRole('listbox')).toHaveCount(0)
  }
  // The secret left once and is never shown again.
  expect(await page.content()).not.toContain(AGENT_VIEW_LOCAL_API_KEY)
  expect(errors).toEqual([])
})

test('private messaging setup follows the local host capability', async ({ page }) => {
  const errors = await openAgentViewLocal(page)
  // Chat apps are set up in Settings › Connections, not from the Agents page.
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expect(page.getByRole('button', { name: 'Messaging connections' })).toHaveCount(0)
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.getByRole('tab', { name: 'Connections', exact: true }).click()
  const panel = settings.getByRole('tabpanel', { name: 'Connections', exact: true })
  await expect(panel.getByRole('heading', { name: 'Messaging' })).toBeVisible()
  await expect(panel).toContainText('Slack')
  await expect(panel).toContainText('Discord')
  const telegram = panel.locator('[data-slot="service-row"]').filter({
    has: page.getByText('Telegram', { exact: true }),
  })
  await expect(telegram).toHaveCount(1)
  const open = telegram.getByRole('button', { name: 'Connect Telegram', exact: true })
  // Waiting on the Pi host, or a computer with no OS store for bot tokens (a keyring-less runner).
  const unavailable = telegram.getByText(
    /^(Needs Octy’s Pi host running on this computer|Not supported on this computer yet)\.$/u
  )
  await expect(open.and(page.locator(':enabled')).or(unavailable)).toBeVisible()
  if (await unavailable.isVisible()) {
    await expect(open).toBeDisabled()
    expect(errors).toEqual([])
    return
  }
  await open.click()
  const dialog = page.getByRole('dialog', { name: 'Connect Telegram' })
  await expect(dialog).toContainText('/newbot')
  const token = dialog.getByLabel('BotFather API token')
  await expect(token).toHaveAttribute('type', 'password')
  await token.fill(['123456789', 'z'.repeat(35)].join(':'))
  const connect = dialog.getByRole('button', { name: 'Connect Telegram' })
  await connect.click()
  await expect(dialog.getByRole('link', { name: 'Pair in Telegram' })).toHaveAttribute(
    'href',
    /^https:\/\/t\.me\/adea_fixture_bot\?start=/
  )
  await expect(dialog).toContainText('Waiting for you to open the pairing link in Telegram.')
  await dialog.getByRole('button', { name: 'Disconnect Telegram' }).click()
  await expect(connect).toBeVisible()
  expect(errors).toEqual([])
})

/**
 * Opens the Octy direct conversation as a person does: from the Agents roster's Open chat the first
 * time, and from the Conversations list once it exists. Octy's main direct conversation is listed
 * under the agent's name; only later topics are named after their first message.
 */
async function openOctyConversation(page: Page, existing = true) {
  if (existing) {
    await page
      .getByRole('navigation', { name: 'Conversations' })
      .getByRole('button', { name: 'Octy', exact: true })
      .click()
  } else {
    await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
    await page.getByRole('button', { name: 'Open chat' }).click()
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
  // The prepared turn names its model and who pays for it before anything runs.
  const turn = page.getByRole('region', { name: 'Workspace lead turn' })
  const current = turn.getByLabel('Current model and payer')
  await expect(current).toContainText('Gpt 5')
  await expect(current).toHaveAttribute('title', /^OpenAI · /u)
  const start = turn.getByRole('button', { name: 'Start', exact: true })
  // Start waits for the payer to be confirmed.
  await expect(start).toBeDisabled()
  await turn.getByRole('button', { name: 'Confirm payer', exact: true }).click()
  await expect(turn.getByRole('button', { name: 'Payer confirmed', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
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
  // A conversation turn without delegated work stays in chat, not on the Tasks board.
  const turn = page.getByRole('region', { name: 'Workspace lead turn' })
  const question = turn.getByRole('region', { name: 'Question from the agent' })
  await expect(question.getByRole('heading', { name: 'Which island?' })).toBeVisible({
    timeout: 60_000,
  })
  const vieques = question.getByRole('radio', { name: 'Vieques' })
  await expect(vieques).toBeEnabled()
  const choice = question.getByText('Vieques', { exact: true })
  await expectReachable(choice)
  await choice.click()
  await expect(vieques).toBeChecked()
  const submit = question.getByRole('button', { name: 'Submit answer' })
  await expectReachable(submit)
  await submit.click()
  await expect(submit).toBeHidden({ timeout: 60_000 })
  await expect(turn.getByText('Completed', { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(
    page
      .getByRole('log', { name: 'Octy message history' })
      .getByText('Local durable answer from the device Pi host.', { exact: true })
  ).toHaveCount(2)
  await expect(
    page.getByRole('complementary', { name: 'Tasks' }).locator('[data-task-row]')
  ).toHaveCount(0)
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
  await expect(dialog).toContainText('Searches messages')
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
  const threads = await openConversationTaskDetail(page)
  await expect(threads.getByText('Ready for review').first()).toBeVisible({ timeout: 90_000 })
  // The child ran on this machine and its conclusion is delivered to the conversation.
  await expect(
    page
      .getByRole('log', { name: 'Octy message history' })
      .getByText('Local child conclusion: ferries run twice a day.', { exact: true })
  ).toBeVisible({ timeout: 60_000 })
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
  // An empty chat with the lead: no dialog, no name to choose. The first message creates the
  // conversation on this machine and is named after it.
  await expect(page.getByRole('heading', { name: 'What should we work on?' })).toBeVisible()
  await sendAndStart(page, 'Weekend plan')
  await expect(
    page
      .getByRole('navigation', { name: 'Conversations' })
      .getByRole('button', { name: 'Octy · Weekend plan', exact: true })
  ).toBeVisible()
  await expect(page.getByText('Local durable answer from the device Pi host.')).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.locator('body')).not.toContainText(/sign in again|signed out|session expired/i)
  expect(errors).toEqual([])
})
