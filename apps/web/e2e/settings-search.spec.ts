import { expect, test, type Page } from '@playwright/test'

/*
 * Settings are searchable from the command palette: a pick opens the section that holds the
 * setting and marks its row, so a person lands on the control rather than on a page to scan.
 */

async function openPalette(page: Page) {
  const palette = page.getByRole('dialog', { name: 'Search workspace' })
  // The chord is listened for once the workspace has mounted; press again until it opens.
  await expect(async () => {
    if (!(await palette.isVisible())) await page.keyboard.press('Control+k')
    await expect(palette).toBeVisible({ timeout: 1_500 })
  }).toPass({ timeout: 30_000 })
  return palette
}

for (const view of ['agent', 'dev'] as const) {
  test(`in the ${view} view a setting found in the palette opens its section and marks its row`, async ({
    page,
  }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(view === 'dev' ? '/?view=dev&devE2e=preserved' : '/?view=agent&scene=home')
    await expect(page.getByLabel('Adea toolbar')).toBeVisible()
    const palette = await openPalette(page)

    await palette.getByRole('combobox').fill('private notification')
    const option = palette.getByRole('option', { name: /Private notification previews/ })
    await expect(option).toBeVisible()
    await expect(option).toContainText('Settings · Privacy & data')
    await option.click()

    const settings = page.getByRole('dialog', { name: 'Settings' })
    await expect(settings).toBeVisible()
    await expect(page).toHaveURL(/#settings\/privacy-data$/)
    const row = settings.locator('[data-slot="settings-row"]', {
      hasText: 'Private notification previews',
    })
    await expect(row).toBeVisible()
    await expect(row).toHaveAttribute('data-setting-highlighted', 'true')
    // The mark is brief and leaves the row as it was.
    await expect(row).not.toHaveAttribute('data-setting-highlighted', /.+/, { timeout: 5_000 })
    expect(errors).toEqual([])
  })
}

test('a synonym finds Appearance', async ({
  page,
}) => {
  await page.goto('/?view=agent&scene=home')
  await expect(page.getByLabel('Adea toolbar')).toBeVisible()
  const palette = await openPalette(page)
  await palette.getByRole('combobox').fill('dark mode')
  const option = palette.getByRole('option', { name: /^Appearance/ })
  await expect(option).toBeVisible()
  await option.click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await expect(page).toHaveURL(/#settings\/appearance$/)
})
