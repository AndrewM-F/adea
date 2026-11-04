import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('runtime transcript rows retain focused question identity and reset scoped drafts', async ({
  page,
}) => {
  const path = '/__chat-transcript-composition'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/chat-transcript-composition-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
  const question = page.getByRole('textbox', { name: 'Answer question' })
  await question.fill('Unfinished answer')
  const element = await question.elementHandle()
  await page.evaluate(() => window.chatTranscriptCompositionHarness.prepend())
  await expect(page.getByText('Opaque tool result')).toBeVisible()
  await expect(question).toBeFocused()
  await expect(question).toHaveValue('Unfinished answer')
  expect(await element!.evaluate((node) => node.isConnected)).toBe(true)
  // A draft is sendable once something is written; sending is not exercised here.
  await expect(page.getByRole('button', { name: 'Submit answer' })).toBeEnabled()
  await expect(page.getByRole('button', { name: /worked|collapse|expand/i })).toHaveCount(0)
  const text = page.locator('[data-slot="message-text"]').filter({ hasText: 'Reply prose' })
  // Chrome (a line's title) follows the UI font; prose follows the content font.
  const header = page.locator('[data-slot="trace-title"]').filter({ hasText: 'Tool' })
  const originalHeaderSize = await header.evaluate((node) =>
    Number.parseFloat(getComputedStyle(node).fontSize)
  )
  await expect(text).toHaveCSS('font-size', '14px')
  const fontResponse = page.waitForResponse(
    (response) =>
      response.url().includes('geist') && response.url().includes('.woff') && response.ok()
  )
  await page.evaluate(() =>
    window.chatTranscriptCompositionHarness.setFonts({
      ui: { family: 'system', size: 28 },
      content: { family: 'geist', size: 18 },
      code: { family: 'system', size: 12 },
    })
  )
  await fontResponse
  await expect(text).toHaveCSS('font-family', /Geist/)
  await expect(text).toHaveCSS('font-size', '18px')
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.fonts].some(
          (font) => font.family.includes('Geist') && font.status === 'loaded'
        )
      )
    )
    .toBe(true)
  await expect
    .poll(() => header.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize)))
    .toBeCloseTo(originalHeaderSize * 2)
  await expect(question).toHaveValue('Unfinished answer')
  expect(await element!.evaluate((node) => node.isConnected)).toBe(true)
  await page.evaluate(() => window.chatTranscriptCompositionHarness.resetFonts())
  await expect(text).toHaveCSS('font-size', '14px')
  await expect(text).not.toHaveCSS('font-family', /Geist/)
  await page.evaluate(() => window.chatTranscriptCompositionHarness.reset())
  await expect(question).toHaveValue('')
})

test('a message of yours shows the time you sent it only when Settings says so, and follows the change live', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const path = '/__chat-transcript-composition'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/chat-transcript-composition-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
  // The harness module loads after the page; its first transcript is up once the reply shows.
  await expect(page.getByText('Reply prose')).toBeVisible()
  await page.evaluate(() => window.chatTranscriptCompositionHarness.showPrompt())
  await expect(page.getByText('Refactor the store')).toBeVisible()
  const time = page.locator('[data-chat-message-time]')
  // Off by default: nothing is drawn.
  await expect(time).toHaveCount(0)

  const setShowTimes = (value: boolean) =>
    page.evaluate(
      async ({ module, show }) => {
        const preferences = await import(/* @vite-ignore */ module)
        preferences.setChatPreferences({ showTimes: show })
      },
      {
        module: '/@fs' + resolve(process.cwd(), 'packages/dev-view/src/chat/chat-preferences.ts'),
        show: value,
      }
    )
  // The label is the sent moment in the viewer's own zone.
  const expected = await page.evaluate(() =>
    new Date('2026-09-27T14:32:10Z').toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  )
  await setShowTimes(true)
  await expect(time).toHaveCount(1)
  await expect(time).toHaveText(expected)
  await expect(time).toHaveAttribute('datetime', '2026-09-27T14:32:10Z')
  // Only your message carries one, not the reply.
  await expect(page.locator('[data-slot="message"][data-role="assistant"] time')).toHaveCount(0)
  expect(await time.getAttribute('title')).toContain('2026')

  await setShowTimes(false)
  await expect(time).toHaveCount(0)
  expect(errors).toEqual([])
})
