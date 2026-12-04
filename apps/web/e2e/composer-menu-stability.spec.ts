import { expect, test, type Locator, type Page } from '@playwright/test'

import {
  startBundledHarnessServer,
  type BundledHarnessServer,
} from './helpers/bundled-harness-server'

// The Agent view composer's pill menus stay open while the app refreshes under them ("Sometimes
// when I click dropdowns like on the agent view input the dropdown menus immediately close", Dec 4).
// A refresh of the machine's model list (a reconnect, a machine coming back online, a stale read
// remounting) blanked the lead's models for the length of the read: the Reasoning pill unmounted
// with its open menu, and the model and payer menus lost their rows. The machine presence read
// rebuilt the machine menu's rows every 30 seconds.

let harness: BundledHarnessServer | undefined
let url = ''
test.beforeAll(async () => {
  harness = await startBundledHarnessServer({
    '/__composer-menu-stability': 'e2e/helpers/composer-menu-stability-harness-app.tsx',
  })
  url = `${harness.origin}/__composer-menu-stability`
})
test.afterAll(async () => {
  await harness?.close()
})

async function open(page: Page) {
  await page.setViewportSize({ width: 1200, height: 700 })
  await page.goto(url)
  await expect(page.getByRole('button', { name: /^Reasoning: / })).toBeVisible()
}

/** The open pill menu: a menu, or the model picker's popover. */
const menuOf = (page: Page, pill: string): Locator =>
  pill === 'Model' ? page.locator('[data-slot="popover-content"]') : page.getByRole('menu')

const tag = (locator: Locator) =>
  locator.evaluate((element) => element.setAttribute('data-spec-original', ''))

const refetchModels = (page: Page) => page.evaluate(() => window.composerLive.refetchModels())

for (const pill of ['Model', 'Reasoning', 'Who pays', 'Machine that runs Octy']) {
  test(`${pill}: the open menu stays open and keeps its rows through live refreshes`, async ({
    page,
  }) => {
    await open(page)
    const trigger = page.getByRole('button', { name: new RegExp(`^${pill}: `) })
    await trigger.click()
    const menu = menuOf(page, pill)
    await expect(menu).toBeVisible()
    await tag(menu)
    const before = await page.evaluate(() => window.composerLive.reads())
    await refetchModels(page)
    expect(await page.evaluate(() => window.composerLive.reads())).toBeGreaterThan(before)
    await page.evaluate(() => window.composerLive.presence())
    await page.waitForTimeout(150)
    // The same panel, still open, and its trigger still there and still enabled.
    await expect(menu).toBeVisible()
    await expect(menu).toHaveAttribute('data-spec-original', '')
    await expect(trigger).toBeEnabled()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  })
}

test('the machine menu keeps the row under the pointer through a presence read', async ({
  page,
}) => {
  await open(page)
  await page.getByRole('button', { name: /^Machine that runs Octy: / }).click()
  const row = page.getByRole('menuitemradio', { name: /^Laptop/ })
  await row.hover()
  await expect(row).toBeFocused()
  await tag(row)
  await page.evaluate(() => window.composerLive.presence())
  await page.waitForTimeout(100)
  await expect(row).toHaveAttribute('data-spec-original', '')
  await expect(row).toBeFocused()
})

for (const pill of ['Model', 'Reasoning', 'Who pays', 'Machine that runs Octy']) {
  test(`${pill}: the menu stays open while the pointer crosses a hover-focus pane`, async ({
    page,
  }) => {
    await open(page)
    await page.getByRole('button', { name: new RegExp(`^${pill}: `) }).click()
    const menu = menuOf(page, pill)
    await expect(menu).toBeVisible()
    const box = (await page.getByRole('textbox', { name: 'Terminal input' }).boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 })
    await page.waitForTimeout(200)
    await expect(menu).toBeVisible()
  })
}
