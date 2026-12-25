// Usage app: the production UsageApp over a deterministic runtime (sample numbers). Covers the
// consent card (nothing reads until the user turns Usage on), the install retry, the main view
// (tiles, chart, per-agent table with the model breakdown, credit), the session and 5-hour block
// tabs, settings (hide cost, turn off), the empty state, and an accessibility scan.
import type { Page } from '@playwright/test'

import { expect, test } from './helpers/app-harness-test'
import axe from 'axe-core'
import { resolve } from 'node:path'

import { disableTransitions } from './helpers/visual'

const HARNESS_PATH = '/__adea-usage-harness'

async function openHarness(page: Page, scenario?: string) {
  await disableTransitions(page)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.route(new RegExp(`${HARNESS_PATH}(?:\\?.*)?$`), (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en" class="dark"><head><meta charset="utf-8"><title>Usage harness</title><style>html,body{margin:0;height:100%}#harness-root{height:100%}</style></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`${HARNESS_PATH}${scenario ? `?scenario=${scenario}` : ''}`)
  const harness = resolve(process.cwd(), 'apps/web/e2e/helpers/usage-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '/@fs${harness}'` })
  await expect
    .poll(() => page.evaluate(() => Boolean(window.usageHarness)), { timeout: 90_000 })
    .toBe(true)
}

const operations = (page: Page) =>
  page.evaluate(() => window.usageHarness.commands().map((command) => command.operation))

test('nothing is read until Usage is turned on, and the consent names the folders', async ({
  page,
}) => {
  await openHarness(page, 'off')
  await expect(page.getByRole('heading', { name: 'Turn on Usage?' })).toBeVisible()
  await expect(page.getByText('~/.claude/projects')).toBeVisible()
  await expect(page.getByText(/downloads ccusage 20\.0\.48/)).toBeVisible()
  expect(await operations(page)).not.toContain('dev.usage.report')
  await page.getByRole('button', { name: 'Turn on' }).click()
  await expect(page.getByRole('heading', { name: 'Usage', level: 1 })).toBeVisible()
  await expect(page.getByText('Estimated cost', { exact: true }).first()).toBeVisible()
})

test('a failed download shows Try again and succeeds on retry', async ({ page }) => {
  await openHarness(page, 'offline')
  await page.getByRole('button', { name: 'Turn on' }).click()
  await expect(
    page.locator('[data-slot="toast-list"]').getByText(/could not be downloaded/)
  ).toBeVisible()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('heading', { name: 'Usage', level: 1 })).toBeVisible()
})

test('the main view shows tiles, the chart, the agent table and the ccusage credit', async ({
  page,
}) => {
  await openHarness(page)
  await expect(page.getByRole('heading', { name: 'Usage', level: 1 })).toBeVisible()
  await expect(page.getByText('Tokens', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('heading', { name: /by agent$/ }).first()).toBeVisible()
  // The chart has a table of its own values; this is the one with the agents' rows.
  const table = page.getByRole('table').filter({
    has: page.getByRole('button', { name: /Claude Code models$/ }),
  })
  await expect(table.getByText('Claude Code')).toBeVisible()
  await page.getByRole('button', { name: 'Show Claude Code models' }).click()
  await expect(table.getByText('claude-model')).toBeVisible()
  await expect(page.getByRole('img', { name: 'ccusage logo' }).last()).toBeVisible()
  await expect(page.getByRole('link', { name: 'ccusage' })).toHaveAttribute(
    'href',
    'https://github.com/ccusage/ccusage'
  )
  // The Cost tile keeps the unpriced-model count in the page.
  await expect(page.getByText('1 unpriced model not counted')).toBeVisible()
})

test('a month of bars keeps the chart height, and Sources switches take an agent off it', async ({
  page,
}) => {
  await openHarness(page)
  // Month grouping is intentionally unavailable until the date range spans multiple months.
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Date range' }).selectOption({ label: 'Last 90 days' })
  await page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Month' }).click()
  const chart = page.getByRole('img', { name: /stacked by agent/ })
  await expect(chart).toBeVisible()
  expect((await chart.boundingBox())?.height).toBe(240)
  // The Sources card is exactly as wide as the Today tile above it.
  const today = await page.getByText('Today', { exact: true }).locator('..').boundingBox()
  const sources = await page.getByRole('heading', { name: 'Sources' }).locator('..').boundingBox()
  expect(Math.round(sources!.width)).toBe(Math.round(today!.width))
  const legend = page.locator('figcaption')
  await expect(legend).toContainText('Claude Code')
  // The switch's own input is visually hidden under its track, so the pointer lands on the control
  // around it, as a reader's click does.
  const claudeSwitch = page.getByRole('switch', { name: 'Show Claude Code on the chart' })
  await expect(claudeSwitch).toBeChecked()
  await claudeSwitch.locator('..').click()
  await expect(claudeSwitch).not.toBeChecked()
  await expect(legend).not.toContainText('Claude Code')
})

test('session and 5-hour block views', async ({ page }) => {
  await openHarness(page)
  await page
    .getByRole('group', { name: 'Group by' })
    .getByRole('button', { name: 'Session' })
    .click()
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible()
  await page
    .getByRole('group', { name: 'Group by' })
    .getByRole('button', { name: '5-hour blocks' })
    .click()
  await expect(page.getByRole('heading', { name: 'Claude 5-hour window' })).toBeVisible()
  await expect(page.getByText('240 min left')).toBeVisible()
})

test('settings hide cost and turn Usage off', async ({ page }) => {
  await openHarness(page)
  await page.getByRole('button', { name: 'Usage settings' }).click()
  await page.getByText('Show estimated cost', { exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByText('Estimated cost', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Usage settings' }).click()
  await page.getByRole('button', { name: 'Turn off Usage' }).click()
  await expect.poll(() => page.evaluate(() => window.usageHarness.turnedOff())).toBe(1)
  const last = await page.evaluate(() => window.usageHarness.commands().at(-1))
  expect(last).toEqual({ operation: 'dev.usage.setEnabled', body: { enabled: false } })
})

test('a range with no use shows the empty state', async ({ page }) => {
  await openHarness(page, 'empty')
  await expect(page.getByText('No usage in the last 14 days')).toBeVisible()
})

test('the main view has no serious accessibility violations', async ({ page }) => {
  await openHarness(page)
  await expect(page.getByRole('heading', { name: 'Usage', level: 1 })).toBeVisible()
  await page.addScriptTag({ content: axe.source })
  const violations = await page.evaluate(async () => {
    const result = await (
      window as unknown as {
        axe: { run(): Promise<{ violations: { id: string; impact: string }[] }> }
      }
    ).axe.run()
    return result.violations.filter((violation) =>
      ['serious', 'critical'].includes(violation.impact)
    )
  })
  expect(violations.map((violation) => violation.id)).toEqual([])
})
