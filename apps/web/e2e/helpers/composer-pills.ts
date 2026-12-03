import { expect, type Locator, type Page } from '@playwright/test'

/**
 * The dev chat composer's launch choices are pills over radio menus, named
 * "Label: Value" (packages/dev-view/src/chat/composer-controls.tsx). These read and
 * set them the way a person does: open the pill, pick a row.
 */
export function composerPill(scope: Page | Locator, label: string): Locator {
  // The label is escaped, so it matches literally.
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return scope.getByRole('button', { name: new RegExp(`^${escaped}: `) })
}

export async function chooseComposerPill(page: Page, label: string, option: string | RegExp) {
  await composerPill(page, label).click()
  await page.getByRole('menuitemradio', { name: option, exact: typeof option === 'string' }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
}

export async function composerPillOptions(page: Page, label: string): Promise<string[]> {
  await composerPill(page, label).click()
  const rows = page.getByRole('menuitemradio')
  await expect(rows.first()).toBeVisible()
  const names = (await rows.allTextContents()).map((name) => name.trim())
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  return names
}

export async function expectComposerPill(page: Page, label: string, value: string) {
  await expect(composerPill(page, label)).toHaveAccessibleName(`${label}: ${value}`)
}
