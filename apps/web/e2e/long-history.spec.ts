import { expect, test, type Page } from '@playwright/test'

import {
  startBundledHarnessServer,
  type BundledHarnessServer,
} from './helpers/bundled-harness-server'

type LongHistoryWindow = Window & {
  goAway: (away: boolean) => void
  openHit: (messageId: string) => void
  openThread: (messageId: string) => void
}

let harness: BundledHarnessServer

test.beforeAll(async () => {
  harness = await startBundledHarnessServer(
    { '/__long-history': 'e2e/helpers/long-history-harness-app.tsx' },
    { app: true }
  )
})
test.afterAll(() => harness?.close())

const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`)
const openHit = (page: Page, id: string) =>
  page.evaluate((hit) => (window as unknown as LongHistoryWindow).openHit(hit), id)
const openThread = (page: Page) =>
  page.evaluate(() => (window as unknown as LongHistoryWindow).openThread('row-599'))

test.beforeEach(async ({ page }) => {
  await page.goto(`${harness.origin}/__long-history`)
  await expect(row(page, 'row-600')).toBeInViewport()
})

for (const [where, hit] of [
  ['in the loaded history', 'row-520'],
  ['five pages back', 'row-50'],
] as const) {
  test(`a search hit ${where} is in view once the scroll to it ends`, async ({ page }) => {
    await openHit(page, hit)
    await expect(row(page, hit)).toBeInViewport({ ratio: 1, timeout: 15_000 })
    // Still there, and not only passed on the way.
    await page.waitForTimeout(1_000)
    await expect(row(page, hit)).toBeInViewport({ ratio: 1 })
  })
}

test('a reader who scrolls on the way to a search hit is left where they stopped', async ({
  page,
}) => {
  await openHit(page, 'row-520')
  await page.waitForTimeout(150)
  await page.locator('[data-conventional-transcript]').hover()
  await page.mouse.wheel(0, 300)
  await page.waitForTimeout(1_500)
  await expect(row(page, 'row-520')).not.toBeInViewport()
})

test('a long thread opens at its newest reply and earlier replies land above', async ({ page }) => {
  await openThread(page)
  await expect(row(page, 'reply-250')).toBeInViewport({ ratio: 1 })
  const replies = page.getByRole('region', { name: 'Thread replies' })
  await replies.evaluate((list) => {
    list.scrollTop = 0
  })
  const reading = row(page, 'reply-151')
  await expect(reading).toBeInViewport()
  await page.getByRole('button', { name: 'Load earlier replies' }).click()
  await expect(row(page, 'reply-51')).toBeAttached()
  await expect(reading).toBeInViewport()
})

test('coming back to a place far up shows it before the rows below it are drawn', async ({
  page,
}) => {
  const transcript = page.locator('[data-conventional-transcript]')
  const goAway = (away: boolean) =>
    page.evaluate((next) => (window as unknown as LongHistoryWindow).goAway(next), away)
  await openHit(page, 'row-300')
  const reading = row(page, 'row-300')
  await expect(reading).toBeInViewport({ ratio: 1, timeout: 15_000 })
  await page.waitForTimeout(1_000)
  const place = () => reading.evaluate((element) => Math.round(element.getBoundingClientRect().top))
  const before = await place()
  const rows = await transcript.locator('[data-message-id]').count()
  expect(rows).toBeGreaterThan(290)

  await goAway(true)
  await expect(row(page, 'other-1')).toBeInViewport()
  // How many rows the first drawing of the conversation holds.
  await page.evaluate(() => {
    const seen = window as unknown as { firstRows?: number }
    new MutationObserver((_changes, observer) => {
      const drawn = document.querySelectorAll('[data-message-id^="row-"]').length
      if (!drawn) return
      seen.firstRows = drawn
      observer.disconnect()
    }).observe(document.body, { childList: true, subtree: true })
  })
  await goAway(false)
  await expect(reading).toBeInViewport({ ratio: 1 })
  const first = await page.evaluate(
    () => (window as unknown as { firstRows?: number }).firstRows ?? Infinity
  )
  expect(first).toBeLessThan(rows / 2)
  // The rest follow below, and the reader stays where they were.
  await expect(transcript.locator('[data-message-id]')).toHaveCount(rows)
  expect(Math.abs((await place()) - before)).toBeLessThanOrEqual(2)
})
