// The profile photo from Settings › Account replaces the user glyph on the rail's account menu
// trigger, signed in or not: ADEA needs no account, and the photo never leaves this device.
// The real shell is mounted; only the bootstrap principal is supplied.
import type { Page } from '@playwright/test'

import { expect, test } from '../start/browser/fixtures'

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

// A 2x1 PNG, as stored by Settings › Account.
const PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII='

async function openWithPhoto(page: Page, principal: Record<string, unknown>) {
  await page.addInitScript((photo) => {
    localStorage.setItem('adea:local-profile:v1', JSON.stringify({ name: '', photo }))
  }, PHOTO)
  await page.route('**/api/workspaces/bootstrap', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      json: { activeWorkspace: workspace, principal, workspaces: [workspace] },
    })
  })
  await page.goto('/?view=virtual')
  const trigger = page.locator('[data-slot="account-menu-trigger"]')
  await expect(trigger).toBeVisible({ timeout: 30_000 })
  return trigger
}

test('a signed-in account sees its profile photo on the rail', async ({ page }) => {
  const trigger = await openWithPhoto(page, {
    temporary: false,
    displayName: 'Octy',
    userId: 'profile-photo-e2e',
  })
  await expect(trigger.locator('[data-slot="account-menu-avatar"] img')).toHaveAttribute(
    'src',
    PHOTO
  )
})

test('a guest sees the photo too, as a circle inside the rail button', async ({ page }) => {
  const trigger = await openWithPhoto(page, { temporary: true })
  const avatar = trigger.locator('[data-slot="account-menu-avatar"]')
  await expect(avatar.locator('img')).toHaveAttribute('src', PHOTO)
  // The circle is inset from the button's edge, so the button's hover tint shows around it.
  const [button, photo] = await Promise.all([trigger.boundingBox(), avatar.boundingBox()])
  expect(photo!.width).toBe(28)
  expect(photo!.height).toBe(28)
  expect(button!.width).toBeGreaterThan(photo!.width + 6)
  await expect(avatar).toHaveCSS('border-radius', /^(9999px|50%)/)
})
