import { expect } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

const path = '/__desktop-chat-presentation-harness'

test('reporter hook harness serializes the Dev presentation hint', async ({ page }) => {
  const pageErrors: string[] = []
  const failedRequests: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('requestfailed', (request) =>
    failedRequests.push(`${request.url()}: ${request.failure()?.errorText}`)
  )
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/desktop-chat-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  try {
    await expect
      .poll(() => page.evaluate(() => Boolean(window.desktopChatPresentationHarness)))
      .toBe(true)
  } catch (error) {
    throw new Error(
      `Presentation harness failed to mount. page errors: ${pageErrors.join('; ') || 'none'}; failed requests: ${failedRequests.join('; ') || 'none'}`,
      { cause: error }
    )
  }

  const presentation = () =>
    page.evaluate(() => window.desktopChatPresentationHarness.report().at(-1) ?? null)
  await expect
    .poll(presentation)
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'dev-1' })

  await page.evaluate(() => window.desktopChatPresentationHarness.setSession('dev-2'))
  await expect
    .poll(presentation)
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'dev-2' })

  // No selected session clears the hint; disposing Dev clears it too.
  await page.evaluate(() => window.desktopChatPresentationHarness.setSession(undefined))
  await expect.poll(presentation).toEqual({ command: 'desktop_chat_presentation', sessionId: null })
  await page.evaluate(() => window.desktopChatPresentationHarness.setSession('dev-3'))
  await expect
    .poll(presentation)
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'dev-3' })
  await page.evaluate(() => window.desktopChatPresentationHarness.unmountDev())
  await expect.poll(presentation).toEqual({ command: 'desktop_chat_presentation', sessionId: null })

  const calls = await page.evaluate(() => window.desktopChatPresentationHarness.report())
  expect(calls.every((call) => call.command === 'desktop_chat_presentation')).toBe(true)
  expect(
    calls.every((call) => Object.keys(call).toSorted().join(',') === 'command,sessionId')
  ).toBe(true)
  expect(pageErrors).toEqual([])
})
