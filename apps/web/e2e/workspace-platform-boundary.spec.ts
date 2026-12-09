import { expect, test } from './support/fixtures'

// Mount the actual web route. Packaged desktop entry/recovery is checked by
// scripts/checks/check-desktop-client-browser.mjs against the canonical desktop build.
test('web navigation does not request the native workspace entry', async ({ page }) => {
  const nativeRequests: string[] = []
  page.on('request', (request) => {
    // The module on the dev server, or its chunk in the e2e build (E2E_SERVER=build).
    if (/\/desktop-workspace-entry(?:\.tsx|-[\w-]+\.js)(?:\?|$)/.test(request.url()))
      nativeRequests.push(request.url())
  })
  await page.goto('/?view=agent')
  await expect(page.getByRole('navigation', { name: 'ADEA navigation' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'User settings' })).toBeVisible()
  expect(nativeRequests).toEqual([])
})
