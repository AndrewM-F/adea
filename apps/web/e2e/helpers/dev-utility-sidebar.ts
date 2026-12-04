import { expect, type Page } from '@playwright/test'

/**
 * Opens one of the Dev view's utility sidebars. Files (the left one) starts open and the right one
 * (Browser, Devices, Agents) starts closed; each toggle flips, so a spec states the sidebar it
 * needs instead of relying on, or clicking against, the default.
 */
export async function openUtilitySidebar(page: Page, side: 'left' | 'right') {
  // Files: the Files section's own bar in the sidebar (its head when open, its foot when
  // minimized). Right: the toolbar's toggle; an open right sidebar repeats it in its own header.
  const scope =
    side === 'left'
      ? page.getByRole('complementary', { name: 'Workspace navigation' })
      : page.getByRole('banner', { name: 'ADEA toolbar' })
  const label = side === 'left' ? 'files' : 'utility sidebar'
  const collapse = scope.getByRole('button', { name: `Collapse ${label}`, exact: true })
  const expand = scope.getByRole('button', { name: `Expand ${label}`, exact: true })
  await expect(collapse.or(expand).first()).toBeVisible()
  if (await collapse.isVisible()) return
  await expand.click()
  await expect(collapse).toBeVisible()
}
