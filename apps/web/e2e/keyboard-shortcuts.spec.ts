import { expect, test, type Page } from '@playwright/test'

/*
 * Flow test for the keyboard shortcuts the Help Center lists and for the path the
 * desktop app's native Settings… menu item takes (it sets `#settings/account`):
 * each must work in every view, with focus in a field or on the page, and leave
 * the page responsive afterwards.
 */

const VIEWS = [
  { name: 'Dev', url: '/?view=dev&devE2e=preserved' },
  { name: 'Agent', url: '/?view=agent&scene=home' },
] as const

async function openView(page: Page, url: string) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(url)
  // The chords are listened for once the workspace has mounted, which the toolbar marks.
  await expect(page.getByLabel('Adea toolbar')).toBeVisible()
  return errors
}

/** The page still answers: a stuck main thread never resolves a round trip. */
async function expectResponsive(page: Page) {
  const answer = await Promise.race([
    page.evaluate(() => 1 + 1),
    new Promise<string>((resolve) => setTimeout(() => resolve('frozen'), 5_000)),
  ])
  expect(answer).toBe(2)
}

for (const view of VIEWS) {
  test.describe(`in the ${view.name} view`, () => {
    for (const modifier of ['Meta', 'Control']) {
      test(`${modifier}+K opens workspace search and ${modifier}+, opens Settings`, async ({
        page,
      }) => {
        const errors = await openView(page, view.url)
        const search = page.getByRole('dialog', { name: 'Search workspace' })
        const settings = page.getByRole('dialog', { name: 'Settings' })

        await page.keyboard.press(`${modifier}+k`)
        await expect(search).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(search).toBeHidden()

        await page.keyboard.press(`${modifier}+,`)
        await expect(settings).toBeVisible()
        await expectResponsive(page)
        await page.keyboard.press('Escape')
        await expect(settings).toBeHidden()
        expect(errors).toEqual([])
      })
    }

    test('the chords work with focus inside a text field', async ({ page }) => {
      test.skip(view.name !== 'Dev', 'only the Dev view shows a field before a conversation opens')
      const errors = await openView(page, view.url)
      await page.getByRole('main').locator('input, textarea').first().focus()
      await page.keyboard.press('Meta+,')
      await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden()
      await page.keyboard.press('Meta+k')
      await expect(page.getByRole('dialog', { name: 'Search workspace' })).toBeVisible()
      await expectResponsive(page)
      expect(errors).toEqual([])
    })

    test('the native Settings… item (a #settings link) opens Settings, repeatedly, without freezing', async ({
      page,
    }) => {
      const errors = await openView(page, view.url)
      const settings = page.getByRole('dialog', { name: 'Settings' })
      for (let choice = 0; choice < 3; choice += 1) {
        await page.evaluate(() => {
          window.location.hash = '#settings/account'
        })
        await expect(settings).toBeVisible()
        await expectResponsive(page)
        await page.keyboard.press('Escape')
        await expect(settings).toBeHidden()
      }
      expect(errors).toEqual([])
    })
  })
}
