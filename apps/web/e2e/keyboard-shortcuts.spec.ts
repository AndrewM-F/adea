import { expect, test, type Locator, type Page } from './support/fixtures'
import { focusMode, paneMove } from './support/chords'

/*
 * Flow test for the keyboard shortcuts the Help Center lists and for the path the
 * desktop app's native Settings… menu item takes (it sets `#settings/account`):
 * each must work in every view, with focus in a field or on the page, and leave
 * the page responsive afterwards.
 */

// `hasFieldOnOpen`: the view shows a text field before any conversation opens. Only Dev
// does, so the focused-field case is declared for Dev alone instead of skipped at run time.
const VIEWS = [
  { name: 'Dev', url: '/?view=dev&devE2e=preserved', hasFieldOnOpen: true },
  { name: 'Agent', url: '/?view=agent&scene=home', hasFieldOnOpen: false },
] as const

async function openView(page: Page, url: string) {
  await page.goto(url)
  // The chords are listened for once the workspace has mounted, which the toolbar marks.
  await expect(page.getByLabel('ADEA toolbar')).toBeVisible()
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
        await openView(page, view.url)
        const search = page.getByRole('dialog', { name: 'Search workspace' })
        const settings = page.getByRole('dialog', { name: 'Settings' })

        await pressUntilVisible(page, `${modifier}+k`, search)
        await page.keyboard.press('Escape')
        await expect(search).toBeHidden()

        await pressUntilVisible(page, `${modifier}+,`, settings)
        await expectResponsive(page)
        await page.keyboard.press('Escape')
        await expect(settings).toBeHidden()
      })
    }

    if (view.hasFieldOnOpen) {
      test('the chords work with focus inside a text field', async ({ page }) => {
        await openView(page, view.url)
        const main = page.getByRole('main')
        await main.getByRole('textbox').or(main.getByRole('searchbox')).first().focus()
        await pressUntilVisible(page, 'Meta+,', page.getByRole('dialog', { name: 'Settings' }))
        await page.keyboard.press('Escape')
        await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden()
        await pressUntilVisible(
          page,
          'Meta+k',
          page.getByRole('dialog', { name: 'Search workspace' })
        )
        await expectResponsive(page)
      })
    }

    test('the native Settings… item (a #settings link) opens Settings, repeatedly, without freezing', async ({
      page,
    }) => {
      await openView(page, view.url)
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
    await openView(page, '/?view=dev&devE2e=preserved')
    const help = await openHelp(page)
    await expect(help.getByText('Toggle focus mode')).toBeVisible()
    await expect(help.getByText('Move the focused pane')).toBeVisible()
    // The conversation chords do nothing in Dev, so they are not offered there.
    await expect(help.getByText('Mark everything as read')).toHaveCount(0)
    await expect(help.getByText('Search the conversation')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(help).toBeHidden()

    await page.keyboard.press(await focusMode(page))
    await expect(page.getByText('Focus mode enabled')).toBeAttached()
    await page.keyboard.press(await focusMode(page))
    await expect(page.getByText('Focus mode disabled')).toBeAttached()
  })

  test('Agent lists the conversation chords', async ({ page }) => {
    await openView(page, '/?view=agent&scene=home')
    const help = await openHelp(page)
    await expect(help.getByText('Mark everything as read')).toBeVisible()
    await expect(help.getByText('Toggle focus mode')).toHaveCount(0)
  })
})

test.describe('a chord moved in Settings is the one the view handles', () => {
  test('Toggle focus mode moves to new keys, the Help Center follows, and it survives a reload', async ({
    page,
  }) => {
    // Start from the defaults on the first load only, so the reload below keeps the saved choice.
    await page.addInitScript(() => {
      if (sessionStorage.getItem('shortcut-test-started')) return
      sessionStorage.setItem('shortcut-test-started', '1')
      localStorage.removeItem('adea:shortcut-overrides:v2')
    })
    await openView(page, '/?view=dev&devE2e=preserved')
    await page.evaluate(() => {
      window.location.hash = '#settings/keyboard'
    })
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await expect(settings).toBeVisible()
    const change = settings.getByRole('button', {
      name: 'Change the shortcut for Toggle focus mode',
    })
    await change.click()
    await expect(
      settings
        .getByRole('paragraph')
        .filter({ hasText: 'Press the new keys, or Escape to cancel.' })
    ).toBeVisible()
    // A chord another Dev view action uses is refused with its reason, and the row keeps listening.
    await page.keyboard.press(await paneMove(page, 'Right'))
    await expect(
      settings.getByRole('paragraph').filter({ hasText: /Already used by/ })
    ).toBeVisible()
    await page.keyboard.press('Control+y')
    await expect(
      settings.getByRole('button', { name: 'Reset the shortcut for Toggle focus mode' })
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()

    // The new keys toggle focus mode; the old ones no longer do.
    await page.keyboard.press('Control+y')
    await expect(page.getByText('Focus mode enabled')).toBeAttached()
    await page.keyboard.press('Control+y')
    await expect(page.getByText('Focus mode disabled')).toBeAttached()
    // Had the old keys toggled it on, the new ones would now turn it off.
    await page.keyboard.press(await focusMode(page))
    await page.keyboard.press('Control+y')
    await expect(page.getByText('Focus mode enabled')).toBeAttached()
    await page.keyboard.press('Control+y')
    await expect(page.getByText('Focus mode disabled')).toBeAttached()

    // The Help Center lists the chord as it is now, and a reload keeps it.
    const help = await openHelp(page)
    await expect(help.getByText('Toggle focus mode')).toBeVisible()
    await expect(help.getByText('Y', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.reload()
    await expect(page.getByLabel('ADEA toolbar')).toBeVisible()
    await expect(async () => {
      await page.keyboard.press('Control+y')
      await expect(page.getByText(/Focus mode (en|dis)abled/)).toBeAttached({ timeout: 1_500 })
    }).toPass({ timeout: 30_000 })
  })
})

test('moved app-wide chords work, are listed once in the Help Center, and run nothing while read', async ({
  page,
}) => {
  await openView(page, '/?view=agent&scene=home')
  await page.evaluate(() => {
    window.location.hash = '#settings/keyboard'
  })
  const settings = page.getByRole('dialog', { name: 'Settings' })
  const help = page.getByRole('dialog', { name: 'Help Center' })
  const search = page.getByRole('dialog', { name: 'Search workspace' })
  const change = async (label: string, chord: string) => {
    await settings.getByRole('button', { name: `Change the shortcut for ${label}` }).click()
    await expect(
      settings
        .getByRole('paragraph')
        .filter({ hasText: 'Press the new keys, or Escape to cancel.' })
    ).toBeVisible()
    await page.keyboard.press(chord)
  }
  await change('Open the Help Center', 'Control+Alt+h')
  await change('Open Settings', 'Control+Alt+s')
  await change('Search the workspace', 'Control+Alt+q')
  await expect(
    settings.getByRole('button', { name: 'Reset the shortcut for Search the workspace' })
  ).toBeVisible()
  // Search's new keys are refused by name here and do not open it.
  await change('Mark everything as read', 'Control+Alt+q')
  await expect(
    settings.getByRole('paragraph').filter({ hasText: 'Already used by “Search the workspace”.' })
  ).toBeVisible()
  await expect(search).toBeHidden()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()

  await page.keyboard.press('Control+Alt+h')
  await expect(help).toBeVisible()
  await expect(help.getByText('Open search')).toHaveCount(0)
  const row = (label: string) => help.getByRole('listitem').filter({ hasText: label })
  await expect(row('Search the workspace')).toContainText('Q')
  await expect(row('Open settings')).toHaveCount(1)
  await expect(row('Open settings')).toContainText('S')
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()

  await page.keyboard.press('Control+Alt+q')
  await expect(search).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(search).toBeHidden()
  await page.keyboard.press('Control+,')
  await page.keyboard.press('Control+Alt+s')
  await expect(settings).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
})
