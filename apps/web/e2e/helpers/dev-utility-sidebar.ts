import { expect, type Page } from '@playwright/test'

/**
 * Opens one of the Dev view's utility sidebars. Files (the left one) starts open and the right one
 * (Browser, Devices, Agents) starts closed; each toggle flips, so a spec states the sidebar it
 * needs instead of relying on, or clicking against, the default.
 */
export async function openUtilitySidebar(page: Page, side: 'left' | 'right') {
  const label = side === 'left' ? 'left utility sidebar' : 'utility sidebar'
  // The toolbar's toggle; an open right sidebar repeats its Collapse control in its own header.
  const toolbar = page.getByRole('banner', { name: 'ADEA toolbar' })
  const collapse = toolbar.getByRole('button', { name: `Collapse ${label}`, exact: true })
  const expand = toolbar.getByRole('button', { name: `Expand ${label}`, exact: true })
  await expect(collapse.or(expand).first()).toBeVisible()
  if (await collapse.isVisible()) return
  await expand.click()
  await expect(collapse).toBeVisible()
}
