import { type Page } from '@playwright/test'
import { resolve } from 'node:path'

// The destructive-action probe is answered from the bundled harness build, so the spec runs against
// the dev server and the e2e build alike (E2E_SERVER=build has no /@fs module graph).
import { expect, test } from './helpers/app-harness-test'

/**
 * The appearance editor is the right-pane panel the top bar opens. Settings keeps an Appearance
 * tab that only hands over to it, so the path a user takes from there (account menu, Settings,
 * the tab) is covered here as well. The editor chunk is code-split, so a cold dev server can
 * outlive the default expect timeout and the whole path is retried.
 */
async function openAppearance(page: Page) {
  const panel = page.getByRole('dialog', { name: 'Appearance', exact: true })
  await expect(async () => {
    // Idempotent on purpose: a test may ask again while the panel is already on screen.
    if (await panel.isVisible().catch(() => false)) return
    await page.getByRole('button', { name: 'Appearance settings', exact: true }).click({
      timeout: 5_000,
    })
    await expect(panel).toBeVisible()
  }).toPass({ timeout: 30_000 })
  return panel
}

function editor(panel: ReturnType<Page['getByRole']>) {
  return panel.locator('[data-appearance-editor]')
}

/** A theme row's trigger. Its accessible name carries the current choice
 * ("Dark theme: Nord"), so it is found by the row label and its text is
 * asserted separately. */
function themeRow(panel: ReturnType<Page['getByRole']>, label: string) {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  return editor(panel).getByRole('button', { name: new RegExp(`^${label}: `) })
}

/**
 * The same row, after showing the tab it lives under: the terminal and code palettes each have
 * their own tab, and everything else is on Global.
 */
async function rowIn(panel: ReturnType<Page['getByRole']>, label: string) {
  const tab = label === 'Terminal' || label === 'Code' ? label : 'Global'
  await panel.getByRole('tab', { name: tab, exact: true }).click()
  return themeRow(panel, label)
}

function modeGroup(panel: ReturnType<Page['getByRole']>) {
  return editor(panel).getByRole('radiogroup', { name: 'Appearance mode' })
}

function accentGroup(panel: ReturnType<Page['getByRole']>) {
  return editor(panel).getByRole('radiogroup', { name: 'Accent' })
}

/** The pinned terminal palette as an INLINE property: the stylesheet always
 * resolves a computed value, so only the inline map proves a pin exists. */
function inlineTerminalBackground(page: Page) {
  return page.evaluate(() =>
    document.documentElement.style.getPropertyValue('--terminal-background').trim()
  )
}

for (const saved of [undefined, { version: 99, fonts: { ui: { family: 'geist', size: 32 } } }]) {
  test(`System defaults apply before hydration with ${saved ? 'unsupported' : 'no'} saved preferences`, async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.expect({
      why: 'the test aborts every script, so only the server-rendered head paints',
      message: /^Failed to load resource: net::ERR_FAILED$/,
    })
    const fonts: string[] = []
    page.on('request', (request) => {
      if (request.resourceType() === 'font') fonts.push(request.url())
    })
    await page.addInitScript((preferences) => {
      localStorage.removeItem('appearance')
      if (preferences) localStorage.setItem('appearance', JSON.stringify(preferences))
    }, saved)
    // Keep the real server-rendered head and stylesheet, while preventing
    // hydration from concealing a missing prepaint projection.
    await page.route('**/*', (route) =>
      route.request().resourceType() === 'script' ? route.abort() : route.continue()
    )
    await page.goto('/?view=agent')
    await expect(page.locator('html')).toHaveAttribute('data-font-settings', '')
    const projected = await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise<void>((frameReady) => requestAnimationFrame(() => frameReady()))
      const style = document.documentElement.style
      return ['ui', 'content', 'code'].map((axis) => ({
        family: style.getPropertyValue(`--font-${axis}`),
        size: style.getPropertyValue(`--font-${axis}-size`),
      }))
    })
    expect(projected).toEqual([
      { family: 'var(--font-family-system)', size: '14px' },
      { family: 'var(--font-family-system)', size: '14px' },
      { family: 'var(--font-family-system-mono)', size: '12px' },
    ])
    expect(fonts).toEqual([])
  })
}

test.describe('appearance', () => {
  test.beforeEach(async ({ page }) => {
    // A pinned preference from a previous visit must not leak between
    // scenarios: every test starts from the default appearance. The guard
    // keeps the cleanup to the first document, so a reload inside the test
    // still exercises the persisted preference.
    await page.addInitScript(() => {
      if (window.sessionStorage.getItem('appearance-scenario-cleaned') === '1') return
      window.localStorage.removeItem('appearance')
      window.sessionStorage.setItem('appearance-scenario-cleaned', '1')
    })
    await page.goto('/?view=agent')
    await expect(page.getByRole('main')).toBeVisible()
  })

  test('mode and theme changes preview live and Save persists them', async ({ page }) => {
    const panel = await openAppearance(page)

    await modeGroup(panel).getByText('Dark', { exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/dark/)

    await editor(panel).getByText('Adea Dark', { exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'Nord', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord')
    await expect(await rowIn(panel, 'Dark theme')).toHaveText('Nord')

    await panel.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord')

    // The saved preference survives a reload through the pre-paint script.
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord')
    await expect(page.locator('html')).toHaveClass(/dark/)
  })

  test('the theme rows offer the published catalogue, and a catalogue theme applies', async ({
    page,
  }) => {
    const panel = await openAppearance(page)

    await modeGroup(panel).getByText('Dark', { exact: true }).click()
    await editor(panel).getByText('Adea Dark', { exact: true }).click()

    // The rows are the whole included catalogue, not just the Adea families.
    await expect(page.getByRole('menuitemradio', { name: 'Catppuccin Mocha' })).toBeVisible()
    await expect(
      page.getByRole('menuitemradio', { name: 'Tokyo Night', exact: true })
    ).toBeVisible()
    await expect(page.getByRole('menuitemradio', { name: 'Rosé Pine Moon' })).toBeVisible()

    // Selecting one re-skins the live document from the generated data-theme
    // tokens, and the editor's own preview follows it.
    await page.getByRole('menuitemradio', { name: 'Catppuccin Mocha' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'catppuccin-mocha')
    await expect(await rowIn(panel, 'Dark theme')).toHaveText('Catppuccin Mocha')

    await panel.getByRole('button', { name: 'Save' }).click()
    await page.reload()
    // The pre-paint script resolves the stored catalogue id and the generated
    // stylesheet paints it before hydration.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'catppuccin-mocha')
  })

  test('the terminal row pins a palette separate from the interface theme', async ({ page }) => {
    const panel = await openAppearance(page)
    await modeGroup(panel).getByText('Dark', { exact: true }).click()
    const terminal = await rowIn(panel, 'Terminal')

    // Default: the terminal follows the interface theme, so no inline
    // --terminal-* override exists on the root.
    await expect(terminal).toHaveText('UI theme')
    expect(await inlineTerminalBackground(page)).toBe('')

    // The row offers UI theme plus the full catalogue behind its own menu.
    await terminal.click()
    await expect(page.getByRole('menuitemradio', { name: 'UI theme', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitemradio', { name: 'Nord', exact: true })).toBeVisible()
    await expect(page.locator('[data-theme-menu-preview]').first()).toBeVisible()
    await page.getByRole('menuitemradio', { name: 'Nord', exact: true }).click()
    await expect(terminal).toHaveText('Nord')
    // Nord's palette lands inline and overrides the interface theme's own
    // terminal roles (adea-dark declares them in the stylesheet).
    expect((await inlineTerminalBackground(page)).toLowerCase()).toBe('#2e3440')

    await panel.getByRole('button', { name: 'Save' }).click()
    await page.reload()
    // The pin survives the reload through the mounted provider; the pre-paint
    // script skips terminal paint on purpose (no terminal exists pre-mount).
    const reloaded = await rowIn(await openAppearance(page), 'Terminal')
    await expect(reloaded).toHaveText('Nord')
    await expect.poll(() => inlineTerminalBackground(page)).toBe('#2e3440')

    // Dropping the pin hands the token names back to the interface theme.
    await reloaded.click()
    await page.getByRole('menuitemradio', { name: 'UI theme', exact: true }).click()
    await expect(reloaded).toHaveText('UI theme')
    await expect.poll(() => inlineTerminalBackground(page)).toBe('')
  })

  test('Code palette pinning and UI theme inheritance survive Save and Cancel', async ({
    page,
  }) => {
    const codeBackground = () =>
      page.evaluate(() =>
        document.documentElement.style.getPropertyValue('--editor-background').trim()
      )
    const panel = await openAppearance(page)
    await modeGroup(panel).getByText('Dark', { exact: true }).click()
    const code = await rowIn(panel, 'Code')
    await expect(code).toHaveText('UI theme')
    await expect.poll(codeBackground).toBe('')

    await code.click()
    await page.getByRole('menuitemradio', { name: 'Nord', exact: true }).click()
    await expect(code).toHaveText('Nord')
    await expect.poll(codeBackground).toBe('#2e3440')
    await panel.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(panel).toBeHidden()
    await page.reload()
    const reopened = await openAppearance(page)
    await expect(await rowIn(reopened, 'Code')).toHaveText('Nord')
    await expect.poll(codeBackground).toBe('#2e3440')
    expect(
      JSON.parse(await page.evaluate(() => localStorage.getItem('appearance')!)).codeThemeId
    ).toBe('nord')

    // A preview that drops the pin must not alter the committed code palette.
    await (await rowIn(reopened, 'Code')).click()
    await page.getByRole('menuitemradio', { name: 'UI theme', exact: true }).click()
    await expect.poll(codeBackground).toBe('')
    await reopened.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(reopened).toBeHidden()
    await expect.poll(codeBackground).toBe('#2e3440')
    const inherited = await openAppearance(page)
    await expect(await rowIn(inherited, 'Code')).toHaveText('Nord')
    await (await rowIn(inherited, 'Code')).click()
    await page.getByRole('menuitemradio', { name: 'UI theme', exact: true }).click()
    // The Code menu stays in the page, inert, while its exit animation runs, and it lists the same
    // palettes as the Dark theme menu: let it finish leaving before the next menu opens.
    await expect(page.getByRole('menu')).toHaveCount(0)
    await (await rowIn(inherited, 'Dark theme')).click()
    await page.getByRole('menuitemradio', { name: 'Catppuccin Mocha', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'catppuccin-mocha')
    await expect.poll(codeBackground).toBe('')
    await inherited.getByRole('button', { name: 'Save', exact: true }).click()
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'catppuccin-mocha')
    await expect(await rowIn(await openAppearance(page), 'Code')).toHaveText('UI theme')
    await expect.poll(codeBackground).toBe('')
    expect(
      JSON.parse(await page.evaluate(() => localStorage.getItem('appearance')!)).codeThemeId
    ).toBe('theme')
  })

  test('Reset then Save clears a persisted Code pin and survives reopening', async ({ page }) => {
    const panel = await openAppearance(page)
    await modeGroup(panel).getByText('Dark', { exact: true }).click()
    await (await rowIn(panel, 'Code')).click()
    await page.getByRole('menuitemradio', { name: 'Nord', exact: true }).click()
    await panel.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(panel).toBeHidden()

    const reset = await openAppearance(page)
    await expect(await rowIn(reset, 'Code')).toHaveText('Nord')
    await reset.getByRole('button', { name: 'Reset', exact: true }).click()
    await reset.getByRole('tab', { name: 'Global', exact: true }).click()
    await expect(modeGroup(reset).getByRole('radio', { name: 'System', exact: true })).toBeChecked()
    await expect(await rowIn(reset, 'Code')).toHaveText('UI theme')
    // Reset is only a preview until Save.
    expect(
      JSON.parse(await page.evaluate(() => localStorage.getItem('appearance')!)).codeThemeId
    ).toBe('nord')
    await reset.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(reset).toBeHidden()
    await page.reload()
    const reopened = await openAppearance(page)
    await expect(
      modeGroup(reopened).getByRole('radio', { name: 'System', exact: true })
    ).toBeChecked()
    await expect(await rowIn(reopened, 'Code')).toHaveText('UI theme')
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.style.getPropertyValue('--editor-background').trim()
        )
      )
      .toBe('')
    expect(
      JSON.parse(await page.evaluate(() => localStorage.getItem('appearance')!))
    ).toMatchObject({
      mode: 'system',
      lightThemeId: 'adea-light',
      darkThemeId: 'adea-dark',
      terminalThemeId: 'theme',
      codeThemeId: 'theme',
      surface: 'opaque',
      accent: 'violet',
      reduceTransparency: false,
    })
  })

  test('Light mode applies, saves, and survives a reload against a dark OS', async ({ page }) => {
    // Reported as "unable to enable light mode": pinned Light must beat the
    // host's dark appearance, keep doing so through a save, and survive a
    // reload through the pre-paint script.
    await page.emulateMedia({ colorScheme: 'dark' })
    const panel = await openAppearance(page)

    await modeGroup(panel).getByText('Light', { exact: true }).click()
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')

    await panel.getByRole('button', { name: 'Save' }).click()
    await page.reload()
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
  })

  test('the mode cards render live miniatures, with System split light/dark', async ({ page }) => {
    const panel = await openAppearance(page)
    const mode = modeGroup(panel)

    // System's card holds the split (two miniatures); Light and Dark hold one.
    await expect(mode.locator('[data-theme-miniature]')).toHaveCount(4)
    await mode.getByText('Light', { exact: true }).click()
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
  })

  test('Escape reverts the draft: leaving the section without saving keeps the old appearance', async ({
    page,
  }) => {
    const panel = await openAppearance(page)
    await modeGroup(panel).getByText('Dark', { exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/dark/)

    // The pointer still rests on the Dark card, so its tooltip is the topmost layer and the first
    // Escape would only close that. Move off it so Escape reaches the panel, as it does for a
    // keyboard user.
    await page.mouse.move(0, 0)
    await expect(page.locator('[role="tooltip"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    expect(await page.evaluate(() => window.localStorage.getItem('appearance'))).toBeNull()
  })

  test('accent presets and the custom hex picker preview live and normalize', async ({ page }) => {
    const panel = await openAppearance(page)
    const accent = accentGroup(panel)

    await accent.getByRole('radio', { name: 'Blue', exact: true }).press('Space')
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'blue')
    await expect(editor(panel).getByText('Blue · Controls, selections and code.')).toBeVisible()

    // The custom picker rejects unparseable input and normalizes valid colors.
    await editor(panel).locator('input[type="color"]').fill('#2563eb')
    const hex = editor(panel).getByRole('textbox', { name: 'Custom accent', exact: true })
    await hex.fill('not-a-color')
    await hex.blur()
    await expect(hex).toHaveValue('not-a-color')
    await expect(
      editor(panel).getByText('“not-a-color” is not a hex color such as #2563eb.')
    ).toBeVisible()

    await hex.fill('#2563eb')
    await hex.blur()
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'custom')
    // The default accent is the Violet preset — one of the six catalogue
    // accents — so the picker offers no separate "Theme default" entry, and
    // the default selection is an accent override like any other preset.
    await accent.getByRole('radio', { name: 'Violet', exact: true }).press('Space')
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'violet')
    await expect(editor(panel).getByText('Violet · Controls, selections and code.')).toBeVisible()
    await expect(editor(panel).getByRole('button', { name: 'Custom', exact: true })).toHaveCount(1)

    // The picker renders the designed swatch grid: exactly six preset
    // swatches — each painted with its catalogue color for the resolved
    // appearance — plus the single Custom control, and no default entry.
    const swatches = accent.locator('svg.size-full circle')
    await expect(swatches).toHaveCount(6)
    const fills = await swatches.evaluateAll((nodes) =>
      nodes.map((node) => getComputedStyle(node).fill)
    )
    expect(new Set(fills).size).toBe(6)
    for (const fill of fills) expect(fill).not.toBe('rgba(0, 0, 0, 0)')
    for (const name of ['Violet', 'Blue', 'Green', 'Amber', 'Cyan', 'Pink']) {
      await expect(accent.getByRole('radio', { name, exact: true })).toHaveCount(1)
    }

    // The text (font) settings close the editor's own option list (owner-requested order). The
    // rows after the shared font group are the app's own, which the editor appends: Tabs, then
    // Agent view (Agent TUI, the default, or Chat UI; Dec 4, Andrew).
    const stack = editor(panel).locator(':scope > div.divide-y')
    const afterFonts = stack.locator(':scope > .global-appearance-font-settings ~ *')
    await expect(afterFonts).toHaveCount(2)
    await expect(afterFonts.nth(0)).toContainText('Tabs')
    await expect(afterFonts.nth(0).getByRole('group', { name: 'Tabs' })).toBeVisible()
    await expect(afterFonts.nth(1)).toContainText('Agent view')
    const agentView = afterFonts.nth(1).getByRole('group', { name: 'Agent view' })
    await expect(agentView.getByRole('button', { name: 'Agent TUI' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(agentView.getByRole('button', { name: 'Chat UI' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
  })

  test('the glass control switches the resolved surface', async ({ page }) => {
    const panel = await openAppearance(page)
    await panel.getByText('Frosted', { exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'frosted')
    await panel.getByText('Opaque', { exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'opaque')
    // Leave the draft on a value that differs from what is committed: Save only
    // exists while there is something to save.
    await panel.getByText('Frosted', { exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'frosted')
    await panel.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'frosted')
  })

  test('the resolved surface thins the workspace canvas it paints', async ({ page }) => {
    const canvas = page.locator('main.conventional-workspace')
    await expect(canvas).toBeVisible()
    const alpha = () =>
      canvas.evaluate((element) => {
        // Canvas normalizes CSS Color 4 — including the color-mix the resolved
        // surface paints — into rendered sRGB channels. The regex it replaces
        // read the blue channel of an opaque `rgb(19, 20, 24)`: an opaque color
        // serializes without an alpha segment, so its last number is a channel,
        // not an alpha.
        const context = document.createElement('canvas').getContext('2d')!
        context.fillStyle = getComputedStyle(element).backgroundColor
        context.fillRect(0, 0, 1, 1)
        return context.getImageData(0, 0, 1, 1).data[3]! / 255
      })

    const panel = await openAppearance(page)
    await panel.getByText('Opaque', { exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'opaque')
    expect(await alpha()).toBe(1)

    // The consumption is the point: the state flipping without the canvas
    // following was the report — the preference promised a surface the
    // stylesheet never painted.
    await panel.getByText('Frosted', { exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'frosted')
    // The canvas pipeline is 8-bit: the compositor stores 0.92 as byte 235,
    // so the rendered alpha is 235/255, not 0.92.
    expect(await alpha()).toBe(235 / 255)
    expect(await canvas.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain(
      'blur'
    )

    // The compact Theme label is the default choice in the Glass radiogroup.
    await panel
      .getByRole('radiogroup', { name: 'Glass', exact: true })
      .getByText('Theme', { exact: true })
      .click()
    await expect(page.locator('html')).toHaveAttribute('data-surface', /translucent|frosted/)
    await panel.getByRole('button', { name: 'Cancel' }).click()
  })

  test('reduced transparency forces the opaque surface state', async ({ page }) => {
    const panel = await openAppearance(page)
    await panel.getByRole('switch', { name: 'Reduce transparency' }).press('Space')
    await expect(page.locator('html')).toHaveAttribute('data-reduce-transparency', 'true')
    await expect(
      panel.getByText('Prefer solid surfaces, including during live preview.')
    ).toBeVisible()
    await panel.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-reduce-transparency', 'true')
  })

  test('Save with nothing changed only dismisses the panel and writes nothing', async ({
    page,
  }) => {
    const panel = await openAppearance(page)
    // The panel always offers Save: with no edits, saving is dismissing.
    await expect(panel.getByRole('button', { name: 'Save' })).toBeEnabled()
    await expect(panel.getByText('No changes to save yet.')).toHaveCount(0)
    await panel.getByRole('button', { name: 'Save' }).click()
    await expect(panel).toBeHidden()
    expect(await page.evaluate(() => window.localStorage.getItem('appearance'))).toBeNull()

    // An edit then Save writes it.
    const reopened = await openAppearance(page)
    await modeGroup(reopened).getByText('Dark', { exact: true }).click()
    await reopened.getByRole('button', { name: 'Save' }).click()
    await expect(reopened).toBeHidden()
    expect(await page.evaluate(() => window.localStorage.getItem('appearance'))).not.toBeNull()
  })

  test('appearance is keyboard-operable with radiogroup arrow keys', async ({ page }) => {
    const panel = await openAppearance(page)
    const mode = modeGroup(panel)
    await mode.getByText('System', { exact: true }).click()
    await page.keyboard.press('ArrowRight')
    await expect(mode.getByRole('radio', { name: 'Light' })).toBeChecked()
    await page.keyboard.press('ArrowRight')
    await expect(mode.getByRole('radio', { name: 'Dark' })).toBeChecked()
  })

  for (const dismiss of ['Close', 'Escape'] as const) {
    test(`the theme library preserves the preview and restores focus after ${dismiss}`, async ({
      page,
    }) => {
      const panel = await openAppearance(page)
      // An unsaved draft and the live editor must survive the nested dialog.
      await modeGroup(panel).getByText('Dark', { exact: true }).click()
      await expect(page.locator('html')).toHaveClass(/dark/)
      const editorElement = await panel.elementHandle()
      const manage = panel.getByRole('button', { name: 'Manage themes' })
      await manage.click()

      const library = page.getByRole('dialog', { name: 'Manage themes' })
      await expect(library).toBeVisible()
      await expect(
        library.getByText('Imported themes appear in the Light and Dark theme menus')
      ).toBeVisible()
      await expect(library.getByText('Import a theme file (.json)')).toBeVisible()
      expect(await editorElement!.evaluate((element) => element.isConnected)).toBe(true)
      // Entrance transforms temporarily establish a containing block. Check
      // the final layout so the corner control cannot drift to the viewport.
      await library.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished))
      })
      expect(
        await library.evaluate((element) => {
          const bounds = element.getBoundingClientRect()
          const close = element.querySelector('button[aria-label="Close"]')?.getBoundingClientRect()
          return (
            close !== undefined &&
            close.left >= bounds.left &&
            close.top >= bounds.top &&
            close.right <= bounds.right &&
            close.bottom <= bounds.bottom
          )
        })
      ).toBe(true)

      if (dismiss === 'Escape') await page.keyboard.press('Escape')
      else
        await library.locator('footer').getByRole('button', { name: 'Close', exact: true }).click()
      await expect(library).toBeHidden()
      await expect(manage).toBeFocused()
      await expect(panel).toBeVisible()
      await expect(page.locator('html')).toHaveClass(/dark/)
      await expect(modeGroup(panel).getByRole('radio', { name: 'Dark' })).toBeChecked()
      expect(await page.evaluate(() => window.localStorage.getItem('appearance'))).toBeNull()
      await editorElement!.dispose()
    })
  }
})

test.describe('App Library navigation', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      if (sessionStorage.getItem('adea:library-scenario') === '1') return
      localStorage.removeItem('adea:rail-preferences:v1')
      sessionStorage.setItem('adea:library-scenario', '1')
    })
    await page.goto('/?view=agent')
  })

  test('disabled views remain recoverable through the separate Library', async ({ page }) => {
    const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
    await rail.getByRole('button', { name: 'App Library', exact: true }).click()
    const library = page.getByRole('main', { name: 'App Library' })
    await library.getByRole('button', { name: 'Disable Dev', exact: true }).click()
    await expect(rail.getByRole('button', { name: 'Dev view', exact: true })).toHaveCount(0)
    await page.reload()
    await expect(library.getByRole('button', { name: 'Enable Dev', exact: true })).toBeVisible()
    await library.getByRole('button', { name: 'Enable Dev', exact: true }).click()
    await expect(rail.getByRole('button', { name: 'Dev view', exact: true })).toBeVisible()
  })

  test('the library heading carries the semibold role', async ({ page }) => {
    const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
    await rail.getByRole('button', { name: 'App Library', exact: true }).click()
    const library = page.getByRole('main', { name: 'App Library' })
    await expect(library).toBeVisible()
    // The h1 keeps the published semibold heading role instead of preflight's
    // inherited 400.
    expect(
      await library
        .locator('#workspace-app-library-title')
        .evaluate((heading) => getComputedStyle(heading).fontWeight)
    ).toBe('600')
  })

  test('a disabled requested view selects an enabled destination', async ({ page }) => {
    const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
    await rail.getByRole('button', { name: 'App Library', exact: true }).click()
    const library = page.getByRole('main', { name: 'App Library' })
    await library.getByRole('button', { name: 'Disable Agent', exact: true }).click()
    await page.goto('/?view=agent')
    await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toHaveCount(0)
    await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
    await rail.getByRole('button', { name: 'App Library', exact: true }).click()
    await library.getByRole('button', { name: 'Enable Agent', exact: true }).click()
    await library.getByRole('button', { name: 'Open Agent', exact: true }).click()
    await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })
})

test('a saved catalogue theme paints from the stylesheet and never flashes while the catalogue loads', async ({
  page,
}) => {
  const saved = JSON.stringify({
    version: 2,
    mode: 'dark',
    lightThemeId: 'adea-light',
    darkThemeId: 'catppuccin-mocha',
    terminalThemeId: 'theme',
    accent: 'violet',
    surface: 'opaque',
    reduceTransparency: false,
  })
  await page.addInitScript((payload) => {
    if (sessionStorage.getItem('saved-theme-seeded') === '1') return
    sessionStorage.setItem('saved-theme-seeded', '1')
    localStorage.setItem('appearance', payload)
    // Every frame from the first one records what the page is painted with, so a
    // frame on the default theme while the catalogue is in flight is a failure.
    const frames: string[] = []
    ;(window as unknown as { themeFrames: string[] }).themeFrames = frames
    const record = () => {
      const root = document.documentElement
      if (root.dataset.theme) {
        frames.push(
          `${root.dataset.theme}|${getComputedStyle(root).getPropertyValue('--background').trim()}`
        )
      }
      requestAnimationFrame(record)
    }
    requestAnimationFrame(record)
  }, saved)
  const catalogueRequests: string[] = []
  page.on('request', (request) => {
    if (/theme-catalogue/.test(request.url())) catalogueRequests.push(request.url())
  })
  await page.goto('/?view=agent')
  await expect(page.getByRole('main')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'catppuccin-mocha')
  // The provider fetches the catalogue itself, because the saved selection names a theme
  // beyond the default pair; nothing else needs to open for it to arrive.
  await expect.poll(() => catalogueRequests.length).toBeGreaterThan(0)
  await page.waitForTimeout(500)
  const frames = await page.evaluate(
    () => (window as unknown as { themeFrames: string[] }).themeFrames
  )
  expect(frames.length).toBeGreaterThan(0)
  expect(new Set(frames).size).toBe(1)
  expect(await page.evaluate(() => localStorage.getItem('appearance'))).toBe(saved)
  // The stylesheet is the palette: the provider adds no catalogue token inline.
  expect(
    await page.evaluate(() => document.documentElement.style.getPropertyValue('--card').trim())
  ).toBe('')
})

test('a corrupt stored appearance quarantines into the recovery envelope and survives a save', async ({
  page,
}) => {
  // Seed an unreadable appearance document before the app loads.
  await page.addInitScript(() => {
    window.localStorage.setItem('appearance', '{"version":2,"mode":"da')
  })
  await page.goto('/?view=agent')
  await expect(page.getByRole('main')).toBeVisible()

  // The corrupt value is quarantined byte-for-byte once the provider mounts
  // (hydration is async, so poll instead of reading once).
  let envelope: string | null = null
  await expect
    .poll(
      async () => {
        envelope = await page.evaluate(() => window.localStorage.getItem('appearance.recovery'))
        return envelope
      },
      { timeout: 20_000 }
    )
    .toBeTruthy()
  expect(JSON.parse(envelope!).raw).toBe('{"version":2,"mode":"da')

  // Saving valid preferences must not destroy the quarantined original.
  const panel = await openAppearance(page)
  await modeGroup(panel).getByText('Dark', { exact: true }).click()
  await panel.getByRole('button', { name: 'Save' }).click()
  const kept = await page.evaluate(() => window.localStorage.getItem('appearance.recovery'))
  expect(JSON.parse(kept!).raw).toBe('{"version":2,"mode":"da')
  expect(
    JSON.parse(await page.evaluate(() => window.localStorage.getItem('appearance')!)).mode
  ).toBe('dark')
})

test('cancel reverts the draft and the OS reduced-motion preference keeps the panel operable', async ({
  page,
}) => {
  // This test lives outside the describe blocks, so it arranges its own page:
  // a pinned preference from another scenario must not leak in, and the
  // workspace must be loaded before the rail can open the panel.
  await page.addInitScript(() => {
    window.localStorage.removeItem('appearance')
  })
  await page.goto('/?view=agent')
  await expect(page.getByRole('main')).toBeVisible()

  await page.emulateMedia({ reducedMotion: 'reduce' })
  const panel = await openAppearance(page)

  await modeGroup(panel).getByText('Dark', { exact: true }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await panel.getByRole('button', { name: 'Cancel' }).click()
  // Reverting discards the draft and closes the panel.
  await expect(panel).toBeHidden()
  // Leaving the draft unsaved restores the pre-open appearance.
  await expect(page.locator('html')).not.toHaveClass(/dark/)

  // Re-open under reduced motion: live previews still apply.
  const reopened = await openAppearance(page)
  await modeGroup(reopened).getByText('Dark', { exact: true }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await reopened.getByRole('button', { name: 'Cancel' }).click()
})

// Contrast IDs remain supported persisted preferences alongside the rest of
// the published catalogue the picker now offers.
for (const [selectedMode, themeId] of [
  ['light', 'adea-light'],
  ['light', 'nord-light'],
  ['light', 'adea-light-high-contrast'],
  ['dark', 'adea-dark'],
  ['dark', 'nord'],
  ['dark', 'adea-dark-high-contrast'],
] as const) {
  test(`published destructive actions retain normal and hover contrast for persisted ${themeId}`, async ({
    page,
  }) => {
    await page.addInitScript(
      ({ mode, id }) => {
        window.localStorage.setItem(
          'appearance',
          JSON.stringify({
            version: 2,
            mode,
            lightThemeId: mode === 'light' ? id : 'adea-light',
            darkThemeId: mode === 'dark' ? id : 'adea-dark',
            accent: 'theme',
            surface: 'opaque',
            reduceTransparency: false,
          })
        )
      },
      { mode: selectedMode, id: themeId }
    )
    await page.goto('/?view=agent')
    await expect(page.locator('html')).toHaveAttribute('data-theme', themeId)
    const panel = await openAppearance(page)
    const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/destructive-action-probe-app.tsx')
    await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
    const button = page.getByRole('button', { name: 'Destructive action probe', exact: true })
    for (const hover of [false, true]) {
      if (hover) await button.hover()
      else await panel.getByRole('heading', { name: 'Appearance', exact: true }).hover()
      await expect
        .poll(
          () =>
            button.evaluate((element) => {
              const style = getComputedStyle(element)
              // Canvas normalizes CSS Color 4 (including hover color-mix)
              // into rendered sRGB channels before the WCAG calculation.
              const context = document.createElement('canvas').getContext('2d')!
              const renderedChannels = (color: string) => {
                context.clearRect(0, 0, 1, 1)
                context.fillStyle = color
                context.fillRect(0, 0, 1, 1)
                const values = Array.from(context.getImageData(0, 0, 1, 1).data)
                return [...values.slice(0, 3), values[3]! / 255]
              }
              const foreground = renderedChannels(style.color)
              const background = renderedChannels(style.backgroundColor)
              const canvas = renderedChannels(
                getComputedStyle(element.parentElement!).backgroundColor
              )
              const alpha = background[3] ?? 1
              const opaque = background
                .slice(0, 3)
                .map((value, index) => value * alpha + canvas[index]! * (1 - alpha))
              // This function runs in the browser realm, so it must stay inside evaluate.
              // oxlint-disable-next-line unicorn/consistent-function-scoping
              const luminance = (channels: number[]) =>
                channels
                  .map((value) => {
                    const channel = value / 255
                    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
                  })
                  .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0)
              const front = luminance(foreground.slice(0, 3)),
                back = luminance(opaque)
              return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05)
            }),
          { message: `${themeId} ${hover ? 'hover' : 'normal'} action contrast` }
        )
        .toBeGreaterThanOrEqual(4.5)
    }
  })
}
