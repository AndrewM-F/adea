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
