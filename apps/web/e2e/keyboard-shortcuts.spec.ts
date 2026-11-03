import { expect, test, type Locator, type Page } from '@playwright/test'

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

/**
 * Presses a chord until its surface shows. The toolbar can paint a moment before the chords
 * are listened for (the shell loads in pieces), so the first press may land too early; a
 * person presses again, and so does this.
 */
async function pressUntilVisible(page: Page, chord: string, surface: Locator) {
  await expect(async () => {
    if (!(await surface.isVisible())) await page.keyboard.press(chord)
    await expect(surface).toBeVisible({ timeout: 1_500 })
  }).toPass({ timeout: 30_000 })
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

        await pressUntilVisible(page, `${modifier}+k`, search)
        await page.keyboard.press('Escape')
        await expect(search).toBeHidden()

        await pressUntilVisible(page, `${modifier}+,`, settings)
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
      await pressUntilVisible(page, 'Meta+,', page.getByRole('dialog', { name: 'Settings' }))
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden()
      await pressUntilVisible(
        page,
        'Meta+k',
        page.getByRole('dialog', { name: 'Search workspace' })
      )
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

async function openHelp(page: Page) {
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: 'Help Center' }).click()
  const help = page.getByRole('dialog', { name: 'Help Center' })
  await expect(help).toBeVisible()
  return help
}

test.describe('the Help Center lists only chords the open view handles', () => {
  test('Dev lists focus mode and pane moves, and focus mode works', async ({ page }) => {
    const errors = await openView(page, '/?view=dev&devE2e=preserved')
    const help = await openHelp(page)
    await expect(help.getByText('Toggle focus mode')).toBeVisible()
    await expect(help.getByText('Move the focused pane')).toBeVisible()
    // The conversation chords do nothing in Dev, so they are not offered there.
    await expect(help.getByText('Mark everything as read')).toHaveCount(0)
    await expect(help.getByText('Search the conversation')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(help).toBeHidden()

    await page.keyboard.press('Meta+Shift+f')
    await expect(page.getByText('Focus mode enabled')).toBeAttached()
    await page.keyboard.press('Meta+Shift+f')
    await expect(page.getByText('Focus mode disabled')).toBeAttached()
    expect(errors).toEqual([])
  })

  test('Agent lists the conversation chords', async ({ page }) => {
    await openView(page, '/?view=agent&scene=home')
    const help = await openHelp(page)
    await expect(help.getByText('Mark everything as read')).toBeVisible()
    await expect(help.getByText('Toggle focus mode')).toHaveCount(0)
  })
})
