// The profile photo belongs to the account: the rail's account menu trigger shows the signed-in
// account's photo in place of the user glyph, and a guest sees the glyph.
// The real shell is mounted; only the bootstrap principal and the account profile are supplied.
import type { Page } from '@playwright/test'

import { serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'
import { expect, test } from './support/fixtures'

const workspace = {
  id: 'workspace-profile-photo-e2e',
  name: 'My Adea',
  scene: 'home',
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: '2026-11-14T00:00:00.000Z',
}

// A 2x1 PNG.
const PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII='
const signedIn = { temporary: false, displayName: 'Octy', userId: 'profile-photo-e2e' }

async function open(
  page: Page,
  principal: Record<string, unknown>,
  options: Readonly<{ accountPhoto?: string }> = {}
) {
  await serveEmptyWorkspaceApi(page, { workspace, principal })
  const photo = options.accountPhoto ?? null
  await page.route('**/api/v1/account/profile', (route) =>
    route.fulfill({ json: { profile: { name: null, photo, updatedAt: null } } })
  )
  await page.goto('/?view=virtual')
  const trigger = page.getByRole('button', { name: 'User settings', exact: true })
  await expect(trigger).toBeVisible({ timeout: 30_000 })
  return { trigger }
}

test('a signed-in account sees its account photo on the rail, as a circle', async ({ page }) => {
  const { trigger } = await open(page, signedIn, { accountPhoto: PHOTO })
  const avatar = trigger.locator('[data-slot="account-menu-avatar"]')
  await expect(avatar.locator('img')).toHaveAttribute('src', PHOTO)
  // The circle is inset from the button's edge, so the button's hover tint shows around it.
  const [button, photo] = await Promise.all([trigger.boundingBox(), avatar.boundingBox()])
  expect(photo!.width).toBe(28)
  expect(photo!.height).toBe(28)
  expect(button!.width).toBeGreaterThan(photo!.width + 6)
  await expect(avatar).toHaveCSS('border-radius', /^(9999px|50%)/)
})

test('a guest sees the default icon', async ({ page }) => {
  const { trigger } = await open(page, { temporary: true })
  await expect(trigger.locator('[data-slot="account-menu-avatar"] img')).toHaveCount(0)
})
