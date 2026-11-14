// The profile photo from Settings › Account replaces the user glyph on the rail's account menu
// trigger while signed in. It stays on this device, so a guest on the same device keeps the glyph.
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

test('a guest keeps the user glyph even with a photo on this device', async ({ page }) => {
  const trigger = await openWithPhoto(page, { temporary: true })
  await expect(trigger.locator('[data-slot="account-menu-avatar"]')).toHaveCount(0)
  await expect(trigger.locator('svg')).toBeVisible()
})
