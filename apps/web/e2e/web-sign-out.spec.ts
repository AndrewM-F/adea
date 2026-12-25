import { expect, test, type BrowserContext } from '@playwright/test'

import { emptyWorkspace, serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

// Signing out of the web app: the real app in a real browser, with the server's answers stood in.

/** Serves a signed-in account until the browser signs out; answers with how a sign-out is met. */
async function serveAccount(context: BrowserContext) {
  const server = { signedIn: true, refusesSignOut: false }
  await serveEmptyWorkspaceApi(context)
  await context.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      json: {
        activeWorkspace: emptyWorkspace,
        principal: server.signedIn
          ? { displayName: 'Fixture account', temporary: false, userId: 'fixture-user' }
          : { temporary: true },
        workspaces: [emptyWorkspace],
      },
    })
  )
  await context.route('**/api/auth/sign-out', (route) => {
    if (server.refusesSignOut) return route.fulfill({ status: 503, json: {} })
    server.signedIn = false
    return route.fulfill({ json: { success: true } })
  })
  return server
}

test('a refused sign-out says so and stays signed in', async ({ context, page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const server = await serveAccount(context)
  server.refusesSignOut = true
  await page.goto('/#settings/account')
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true })
  await signOut.click({ timeout: 60_000 })
  await expect(page.getByText("Couldn't sign out")).toBeVisible()
  await expect(signOut).toBeEnabled()
  expect(errors).toEqual([])

  server.refusesSignOut = false
  await signOut.click()
  await expect.poll(() => server.signedIn).toBe(false)
})

test('signing out in one tab signs the other out and leaves nothing of the account', async ({
  context,
  page,
}) => {
  await serveAccount(context)
  await page.goto('/#settings/account')
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true })
  await expect(signOut).toBeVisible({ timeout: 60_000 })
  const other = await context.newPage()
  await other.goto('/#settings/account')
  await expect(other.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({
    timeout: 60_000,
  })

  await signOut.click()
  await other.waitForURL((url) => url.hash === '')
  for (const tab of [page, other]) {
    await tab.goto('/#settings/account')
    await expect(tab.getByText('Guest workspace')).toBeVisible({ timeout: 60_000 })
  }
  const kept = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.includes('fixture-user'))
  )
  expect(kept).toEqual([])
})
