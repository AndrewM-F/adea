import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

async function openFixture(page: Page) {
  const path = '/__workspace-accent'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/workspace-appearance-harness-app.tsx')
  )
  await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
  return page.getByRole('dialog', { name: 'Appearance', exact: true })
}

for (const width of [360, 1280]) {
  test(`presets form one equally spaced row with Custom on the right at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 })
    const popup = await openFixture(page)
    const row = popup.locator('[data-accent-choices]')
    await row.scrollIntoViewIfNeeded()
    await expect
      .poll(() =>
        popup.evaluate((element) =>
          element
            .getAnimations({ subtree: true })
            .some((animation) => animation.playState === 'running')
        )
      )
      .toBe(false)
    const swatches = row.locator('svg.size-full')
    await expect(swatches).toHaveCount(6)
    const boxes = await swatches.evaluateAll((nodes) =>
      nodes.map((node) => {
        const r = node.getBoundingClientRect()
        return { x: r.x, y: r.y, right: r.right }
      })
    )
    expect(Math.max(...boxes.map((b) => b.y)) - Math.min(...boxes.map((b) => b.y))).toBeLessThan(1)
    const steps = boxes.slice(1).map((b, i) => b.x - boxes[i]!.x)
    expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(1)
    const custom = await row.getByRole('button', { name: 'Custom', exact: true }).boundingBox()
    expect(custom!.x).toBeGreaterThan(boxes[5]!.right)
    expect(custom!.x + custom!.width).toBeLessThanOrEqual(width)
    await popup.screenshot({ path: `../evidence/accent-row-${width}.png` })
  })
}

test('Custom opens a picker under the button without changing the draft; applied color saves and Cancel restores it', async ({
  page,
}) => {
  const popup = await openFixture(page)
  const saved = await page.evaluate(() => localStorage.getItem('appearance'))
  const custom = popup.getByRole('button', { name: 'Custom', exact: true })
  // Custom starts below the panel's scrolled area. A click scrolls it in by a different amount per
  // engine (Chromium brings it near the top, WebKit just inside the bottom edge, where the picker
  // rightly flips above it for lack of room), so it is scrolled to the middle first: a place with
  // room below in every engine, where the picker must open under it.
  await custom.scrollIntoViewIfNeeded()
  await custom.click()
  const picker = page.getByRole('dialog', { name: 'Custom colour', exact: true })
  await expect(picker).toBeVisible()
  const button = (await custom.boundingBox())!
  const panel = (await picker.boundingBox())!
  expect(panel.y).toBeGreaterThanOrEqual(button.y + button.height)
  expect(panel.y).toBeLessThan(button.y + button.height + 16)
  expect(Math.abs(panel.x + panel.width - (button.x + button.width))).toBeLessThan(16)
  expect(await page.evaluate(() => localStorage.getItem('appearance'))).toBe(saved)
  await expect(popup.getByRole('textbox', { name: 'Custom accent', exact: true })).toHaveCount(0)
  await picker.getByRole('textbox', { name: 'Hex colour', exact: true }).fill('#2563eb')
  await picker.getByRole('button', { name: 'Apply', exact: true }).click()
  const hex = popup.getByRole('textbox', { name: 'Custom accent', exact: true })
  await expect(hex).toBeVisible()
  await hex.fill('invalid')
  await hex.blur()
  await expect(popup.getByText('“invalid” is not a hex color such as #2563eb.')).toBeVisible()
  await hex.fill('#2563eb')
  await hex.blur()
  await popup.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(popup).not.toBeVisible()
  const committed = await page.evaluate(() => localStorage.getItem('appearance'))
  expect(JSON.parse(committed!).accent).toBe('#2563eb')
  await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
  await expect(hex).toHaveValue('#2563eb')
  await popup.getByRole('radio', { name: 'Pink', exact: true }).press('Space')
  await popup.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(await page.evaluate(() => localStorage.getItem('appearance'))).toBe(committed)
  await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
  await expect(hex).toHaveValue('#2563eb')
})
