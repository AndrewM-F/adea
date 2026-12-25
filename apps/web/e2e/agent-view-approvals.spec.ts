import { expect, test, type Locator } from '@playwright/test'

import {
  startBundledHarnessServer,
  type BundledHarnessServer,
} from './helpers/bundled-harness-server'

// Layout acceptance for what Octy's turn asks in the Agent view: approvals are part of the
// conversation and scroll with it, and the payer's text stays inside its card, dialog and menu.

let harness: BundledHarnessServer | undefined
let url = ''
test.beforeAll(async () => {
  harness = await startBundledHarnessServer(
    { '/__agent-view-approvals': 'e2e/helpers/agent-view-approvals-harness-app.tsx' },
    { app: true }
  )
  url = `${harness.origin}/__agent-view-approvals`
})
test.afterAll(async () => {
  await harness?.close()
})

/** How far the widest content inside an element runs past the element's right edge, in pixels. */
const overrun = (element: Locator) =>
  element.evaluate((node) => {
    const edge = node.getBoundingClientRect().right
    const boxes = [...node.querySelectorAll('*')].map((child) => child.getBoundingClientRect())
    return Math.max(0, ...boxes.map((box) => Math.round(box.right - edge)))
  })

const SIZES = [
  { width: 1280, height: 800 },
  { width: 700, height: 600 },
  { width: 360, height: 640 },
] as const

for (const size of SIZES) {
  test(`approvals scroll with the conversation at ${size.width} px`, async ({ page }) => {
    await page.setViewportSize(size)
    await page.goto(`${url}?approvals=6`)
    const log = page.getByRole('log')
    const requests = log.getByLabel('Approval needed', { exact: true })
    await expect(requests).toHaveCount(6)
    // The newest request is in view; the first one and the messages are a scroll away.
    await expect(requests.last()).toBeInViewport()
    await requests
      .first()
      .getByRole('button', { name: /^Allow once/ })
      .scrollIntoViewIfNeeded()
    await expect(requests.first().getByRole('button', { name: /^Deny/ })).toBeInViewport()
    await log.getByText('Question 0', { exact: true }).scrollIntoViewIfNeeded()
    await expect(log.getByText('Question 0', { exact: true })).toBeInViewport()
    await expect(page.getByRole('textbox')).toBeInViewport()
    expect(await overrun(log)).toBe(0)
  })

  test(`the payer stays inside its card, dialog and menu at ${size.width} px`, async ({ page }) => {
    await page.setViewportSize(size)
    await page.goto(`${url}?prepared`)
    const card = page.getByRole('region', { name: 'Workspace lead turn' })
    await expect(card.getByLabel('Current model and payer')).toBeVisible()
    expect(await overrun(card)).toBe(0)

    await page.goto(`${url}?prepared&payer`)
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toBeVisible()
    expect(await overrun(dialog)).toBe(0)

    await page.goto(`${url}?menu`)
    await page.getByRole('combobox', { name: 'Default payer' }).click()
    const menu = page.getByRole('listbox')
    await expect(menu.getByText('Your API key')).toBeVisible()
    expect(await overrun(menu)).toBe(0)
  })
}

test('the keyboard keeps its place when a decision fails, and goes on once the card is gone', async ({
  page,
}) => {
  await page.goto(`${url}?approvals=1&refuse`)
  const allow = page.getByRole('log').getByRole('button', { name: /^Allow once/ })
  await expect(allow).toBeEnabled()
  await page.keyboard.press('Tab')
  await allow.focus()
  // Refused: the buttons were disabled while the decision was on its way.
  await page.keyboard.press('Enter')
  await expect(allow).toBeDisabled()
  await expect(allow).toBeEnabled()
  await expect(allow).toBeFocused()
  // Taken: the card goes, and the conversation it was in is next.
  await page.keyboard.press('Enter')
  await expect(allow).toHaveCount(0)
  await expect(page.getByRole('log')).toBeFocused()
})

test('a long conversation name without spaces stays inside its toast', async ({ page }) => {
  await page.goto(`${url}?toast`)
  const title = page.locator('[data-slot="toast-list"]').getByText(/^Octy · Longname/)
  await expect(title).toBeVisible()
  // The text itself: its box keeps the toast's width even when the letters run past it.
  const past = await title.evaluate((node) => {
    const text = document.createRange()
    text.selectNodeContents(node)
    return text.getBoundingClientRect().right - node.getBoundingClientRect().right
  })
  expect(Math.round(past)).toBeLessThanOrEqual(0)
})
