import { expect, test } from './support/fixtures'

import { expectInsideWindow, expectPressable, MAC_WINDOWS } from './helpers/window-fit'

// The workspace search palette is the keyboard-first way to reach anything. This walks it the way
// a person does at a Mac window: open it from the rail, read its hints, find Settings by typing,
// open it with Enter, and get back to the page with Escape.
for (const window of MAC_WINDOWS) {
  test.describe(`at a ${window.name} Mac window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })

    test('search finds Settings, opens it from the keyboard and Escape returns to the page', async ({
      page,
    }) => {
      await page.goto('/?view=agent')
      const opener = page.getByRole('button', { name: 'Search workspace', exact: true })
      await expect(opener).toBeEnabled({ timeout: 60_000 })
      await opener.click()

      const palette = page.getByRole('dialog', { name: 'Search workspace', exact: true })
      await expectInsideWindow(page, palette, 8)
      // Hints name the platform's own modifier, never the placeholder "Mod".
      await expect(palette).not.toContainText('Mod+')
      await expect(palette).toContainText('Marks every conversation read')

      const field = palette.getByRole('combobox').or(palette.getByRole('textbox')).first()
      await expect(field).toBeFocused()
      await field.fill('settings')
      const result = palette.getByRole('option', { name: /Workspace settings/ })
      await expectPressable(page, result)
      await page.keyboard.press('Enter')

      const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
      await expectInsideWindow(page, settings, 8)
      await expect(palette).toBeHidden()

      await page.keyboard.press('Escape')
      await expect(settings).toBeHidden()
      await expect(opener).toBeVisible()
    })
  })
}
