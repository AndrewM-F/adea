// Source control in the production workspace shell: the view's top bar keeps
// the left-side boundary every other view obeys. The leading section's
// vertical divider lands on the contextual sidebar's right edge while that
// sidebar is inline and can fit the fixed leading controls, everything scene-specific (the pull-request search that
// leads the group, the sync status, and the sync control) sits strictly right
// of it, and a collapsed or drawer-presented sidebar collapses the boundary
// back in flow after the leading controls — the exact geometry the Dev view's
// gate pins. With enlarged text and a narrow sidebar, the fixed controls take
// priority over divider alignment; the scene group remains reachable by focus.
import { expect, test } from './support/fixtures'
import type { Locator, Page } from '@playwright/test'
import { resolve } from 'node:path'

const path = '/__workspace-navigation-presentation-harness'

declare global {
  interface Window {
    workspaceNavigationPresentationHarness: Record<string, unknown>
  }
}

/** Load the production WorkspaceNavigation harness; it boots into the Dev view. */
async function openShellHarness(page: Page) {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness), null, {
    timeout: 120_000,
  })
}

async function openShellWithSourceControl(page: Page) {
  await openShellHarness(page)
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  await page.getByRole('button', { name: 'Enable Source control', exact: true }).click()
  await page.getByRole('button', { name: 'Open Source control', exact: true }).click()
  // The harness router uses a memory history, so the switch shows in the
  // surface, not the address bar. The shared sidebar is inline above 48rem
  // and a closed drawer at or below it, like every other view's.
  await expect(page.locator('.dev-scm')).toBeVisible()
  if ((page.viewportSize()?.width ?? 0) > 768)
    await expect(page.getByRole('complementary', { name: 'Accounts and projects' })).toBeVisible()
}

async function bounds(locator: Locator, label: string) {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`${label} has no visible bounds`)
  return box
}

async function expectBoundary(page: Page, width: number) {
  const navigation = page.locator('[data-slot="shell-top-bar-leading"]')
  const divider = page.locator('[data-slot="shell-top-bar-divider"]')
  const sidebar = page.locator('.dev-scm .dev-sidebar')
  const rail = page.locator('[data-slot="shell-rail"]')
  const leadingControls = [
    navigation.getByRole('button', { name: 'Back', exact: true }),
    navigation.getByRole('button', { name: 'Forward', exact: true }),
    navigation.getByRole('button', { name: /^(Collapse|Expand) contextual sidebar$/ }),
  ]
  const sceneControls = [
    page.locator('.dev-scm-topbar__synced'),
    page.getByRole('button', { name: 'Sync now' }),
  ]
  const search = page.locator('[data-scm-search]')

  const [dividerBounds, railBounds, ...controlBounds] = await Promise.all([
    bounds(divider, 'Source control divider'),
    bounds(rail, 'Global rail'),
    ...leadingControls.map((control, index) => bounds(control, `Leading control ${index + 1}`)),
  ])
  const leadingEnd = Math.max(...controlBounds.map((box) => box.x + box.width))
  const inlineSidebar = width > 768 && (await sidebar.isVisible())
  const sidebarEdge = inlineSidebar
    ? ((box) => box.x + box.width)(await bounds(sidebar, 'Sidebar'))
    : 0

  if (inlineSidebar) {
    // Inline sidebar: the divider lines up with its right edge exactly.
    expect(Math.abs(dividerBounds.x - sidebarEdge)).toBeLessThanOrEqual(1)
  } else {
    // Collapsed or drawer-presented sidebar: the boundary falls back in flow
    // after the leading controls and the outer rail.
    expect(dividerBounds.x).toBeGreaterThanOrEqual(
      Math.max(sidebarEdge, railBounds.x + railBounds.width, leadingEnd) - 1
    )
  }

  // Everything scene-specific lives strictly right of the divider.
  for (const sceneControl of [sceneControls[0], sceneControls[1]]) {
    if ((await sceneControl.isVisible()) === false) continue
    const box = await bounds(sceneControl, 'Scene control')
    expect(box.x).toBeGreaterThanOrEqual(dividerBounds.x + dividerBounds.width)
  }
  // The pull-request search is scene-specific too; below 48rem the search
  // hides entirely.
  if (width > 768) {
    const searchBounds = await bounds(search, 'Pull-request search')
    expect(searchBounds.x).toBeGreaterThanOrEqual(dividerBounds.x + dividerBounds.width)
    // The search leads the group: it sits entirely left of the sync status.
    const syncedBounds = await bounds(page.locator('.dev-scm-topbar__synced'), 'Sync status')
    expect(searchBounds.x + searchBounds.width).toBeLessThanOrEqual(syncedBounds.x + 1)
  }
}

test('the Dev git pane lays its rows out and sizes its glyphs', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  // The presentation harness boots into the Dev view with a worktree that
  // carries a repository, so the pane's remote section renders.
  await openShellHarness(page)
  // Files / Source control is a section under Projects in the workspace sidebar; it starts open
  // on Files.
  const left = page
    .getByRole('complementary', { name: 'Workspace navigation' })
    .locator('#dev-utility-panel-left')
  await left
    .getByRole('group', { name: 'Files and Source Control' })
    .getByRole('button', { name: 'Source control' })
    .click()
  const pane = left.getByRole('region', { name: 'Source control' })
  await expect(pane).toBeVisible()

  // The section bar names the branch, so the pane keeps no repository line of its own (the
  // Changes header carries Refresh and More actions).
  await expect(pane.locator('.dev-sc__header')).toHaveCount(0)
  // The bar's branch glyph is sized like every Catppuccin file icon (1rem), not an icon's unsized
  // 24px default.
  const glyph = left.locator('.dev-sidebar-files__bar-icon').first()
  await expect(glyph).toBeVisible()
  await expect
    .poll(() => glyph.evaluate((node) => Math.round(node.getBoundingClientRect().width)))
    .toBe(16)

  // Pane rows are aligned flex rows whose names truncate on their line.
  const row = pane.locator('.dev-sc__row').first()
  await expect(row).toBeVisible()
  await expect.poll(() => row.evaluate((node) => getComputedStyle(node).display)).toBe('flex')
  const name = row.locator('.dev-sc__row-name')
  await expect(name).toBeVisible()
  expect(await name.evaluate((node) => getComputedStyle(node).whiteSpace)).toBe('nowrap')

  // A check's state shares its run's row instead of wrapping under the name.
  await pane.getByRole('button', { name: 'Load checks' }).click()
  const checkRow = pane
    .locator('.dev-sc__row--plain')
    .filter({ has: page.locator('.dev-sc__row-name[title]') })
    .first()
  await expect(checkRow).toBeVisible()
  await expect
    .poll(() =>
      checkRow.evaluate((node) => {
        const state = node.querySelector('.dev-sc__row-dir')
        if (!state) return null
        const rowBox = node.getBoundingClientRect()
        const stateBox = state.getBoundingClientRect()
        return stateBox.top >= rowBox.top && stateBox.bottom <= rowBox.bottom + 1
      })
    )
    .toBe(true)
})

for (const width of [768, 1024, 1440]) {
  test(`source control top bar keeps the sidebar boundary at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await openShellWithSourceControl(page)
    await expectBoundary(page, width)
    if (width > 768) {
      // Collapsing the contextual sidebar drops the boundary back in flow,
      // exactly like the Dev view.
      await page.getByRole('button', { name: 'Collapse contextual sidebar' }).click()
      await expect(page.locator('.dev-scm .dev-sidebar')).toBeHidden()
      await expectBoundary(page, width)
      await page.getByRole('button', { name: 'Expand contextual sidebar' }).click()
      await expect(page.locator('.dev-scm .dev-sidebar')).toBeVisible()
      await expectBoundary(page, width)
    }
  })
}

test('source control sidebar resizes from its edge like every other view', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openShellWithSourceControl(page)
  const sidebar = page.locator('.dev-scm .dev-sidebar')
  const handle = page.getByRole('separator', { name: 'Resize workspace navigation' })
  const before = await bounds(sidebar, 'Sidebar')
  const grip = await bounds(handle, 'Resize handle')
  // The handle sits on the sidebar's trailing edge.
  expect(Math.abs(grip.x + grip.width / 2 - (before.x + before.width))).toBeLessThanOrEqual(4)
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 200)
  await page.mouse.down()
  await page.mouse.move(grip.x + grip.width / 2 + 64, grip.y + 200, { steps: 4 })
  await page.mouse.up()
  await expect
    .poll(() => sidebar.evaluate((element) => element.getBoundingClientRect().width))
    .toBe(before.width + 64)
  // The top bar's divider follows the new edge.
  await expectBoundary(page, 1440)
})

for (const hostPlatform of ['web', 'desktop'] as const) {
  // Legacy 240px preferences clamp to the shared 243px floor; in-range widths are restored.
  for (const [rememberedWidth, appliedWidth] of [
    [240, 243],
    [272, 272],
    [448, 448],
  ] as const) {
    test(`source control selector and search stay reachable on ${hostPlatform} at remembered ${rememberedWidth}px`, async ({
      page,
    }) => {
      await page.addInitScript(
        ({ width, platform }) => {
          localStorage.setItem('adea:workspace-sidebar-width', String(width))
          Object.assign(window, {
            workspaceNavigationScmGeometry: true,
            workspaceNavigationScmPlatform: platform,
            __harnessNoDesktop: platform === 'web',
          })
        },
        { width: rememberedWidth, platform: hostPlatform }
      )
      await page.setViewportSize({ width: 1440, height: 900 })
      await openShellHarness(page)
      // A stored width is applied by the conventional sidebar controller. SCM
      // reuses that frame property; it does not initialize storage itself.
      await page.evaluate(() =>
        (
          window.workspaceNavigationPresentationHarness as { showAgent(): Promise<void> }
        ).showAgent()
      )
      await expect
        .poll(() =>
          page
            .locator('.workspace-frame')
            .evaluate((element) =>
              getComputedStyle(element).getPropertyValue('--conventional-sidebar-width').trim()
            )
        )
        .toBe(`${appliedWidth}px`)
      const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
      await rail.getByRole('button', { name: 'App Library', exact: true }).click()
      await page.getByRole('button', { name: 'Enable Source control', exact: true }).click()
      await page.getByRole('button', { name: 'Open Source control', exact: true }).click()
      await expect(page.getByRole('complementary', { name: 'Accounts and projects' })).toBeVisible()
      const toolbar = page.getByLabel('ADEA toolbar')
      const navigation = toolbar.locator('[data-slot="shell-top-bar-leading"]')
      const selector = navigation.locator('[data-slot="workspace-switcher"]')
      const sidebar = page.locator('.dev-scm .dev-sidebar')
      const toggle = toolbar.getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
      const searchGroup = toolbar.locator('[data-scm-search]')
      const search = searchGroup.getByRole('searchbox', {
        name: 'Search pull requests and branches',
      })
      await expect(navigation).not.toHaveAttribute('data-dev-actions')
      await expect
        .poll(() =>
          page
            .locator('.workspace-frame')
            .evaluate((element) =>
              getComputedStyle(element).getPropertyValue('--conventional-sidebar-width').trim()
            )
        )
        .toBe(`${appliedWidth}px`)
      for (const fontSize of ['100%', '200%']) {
        await page.evaluate((size) => {
          document.documentElement.style.fontSize = size
        }, fontSize)
        for (const open of [false, true]) {
          if ((await toggle.getAttribute('aria-expanded')) !== String(open)) await toggle.click()
          await expect(toggle).toHaveAttribute('aria-expanded', String(open))
          if (open) {
            await expect(sidebar).toHaveClass(/dev-sidebar--open/)
            // At the default text size the remembered width holds. Enlarged text raises the
            // sidebar minimum (workspace-nav/sidebar-minimum.ts) so the switcher keeps "Home"
            // whole: a narrower remembered width widens to it, a wider one keeps its width, and
            // the sidebar's box follows the frame's width either way.
            await expect
              .poll(() =>
                sidebar.evaluate((element) => {
                  const width = element.getBoundingClientRect().width
                  const frame = element.closest('.workspace-frame')!
                  const applied = Number.parseFloat(
                    getComputedStyle(frame).getPropertyValue('--conventional-sidebar-width')
                  )
                  return { width, follows: width === applied }
                })
              )
              .toEqual(
                fontSize === '100%'
                  ? { width: appliedWidth, follows: true }
                  : { width: expect.any(Number), follows: true }
              )
            if (fontSize !== '100%')
              expect(
                await sidebar.evaluate((element) => element.getBoundingClientRect().width)
              ).toBeGreaterThanOrEqual(appliedWidth)
          } else await expect(sidebar).not.toHaveClass(/dev-sidebar--open/)
          await page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
          })
          await navigation.evaluate((element) => {
            element.scrollLeft = 0
          })
          await expect
            .poll(
              () =>
                selector.evaluate((element) => {
                  const button = element.getBoundingClientRect()
                  const nav = element.closest('[data-slot="shell-top-bar-leading"]')!
                  const port = nav.getBoundingClientRect()
                  const divider = document
                    .querySelector('[data-slot="shell-top-bar-divider"]')!
                    .getBoundingClientRect()
                  const title = element
                    .closest('[data-slot="shell-top-bar"]')!
                    .querySelector('[data-topbar-title]')!
                    .getBoundingClientRect()
                  const mark = element
                    .querySelector('.workspace-identity-mark')!
                    .getBoundingClientRect()
                  const caret = element.querySelector(':scope > svg')!.getBoundingClientRect()
                  return (
                    nav.scrollLeft === 0 &&
                    button.left >= port.left &&
                    button.right <= Math.min(port.right, divider.left, title.left) &&
                    mark.left >= button.left &&
                    mark.right <= button.right &&
                    caret.left >= button.left &&
                    caret.right <= button.right &&
                    [0.05, 0.25, 0.5, 0.75, 0.95].every((fraction) => {
                      const hit = document.elementFromPoint(
                        button.x + button.width * fraction,
                        button.y + button.height / 2
                      )
                      return hit === element || element.contains(hit)
                    })
                  )
                }),
              {
                message: `Resting SCM selector, ${rememberedWidth}px stored / ${appliedWidth}px applied, ${fontSize}, sidebar ${open}`,
              }
            )
            .toBe(true)
          await expect(selector).toHaveAccessibleName(/^Switch workspace, current: .+/)
          // SCM owns the actual search in the view-actions Portal, after the
          // divider. When that group overflows, the shared focus bridge reveals it.
          const divider = await bounds(
            page.locator('[data-slot="shell-top-bar-divider"]'),
            'SCM divider'
          )
          const searchBox = await bounds(searchGroup, 'SCM search group')
          expect(searchBox.x).toBeGreaterThanOrEqual(divider.x + divider.width)
          await search.focus()
          await expect(search).toBeFocused()
          await expect
            .poll(
              () =>
                search.evaluate((element) => {
                  const box = element.getBoundingClientRect()
                  const port = element
                    .closest('[data-slot="shell-top-bar"]')!
                    .getBoundingClientRect()
                  const hit = document.elementFromPoint(
                    box.x + box.width / 2,
                    box.y + box.height / 2
                  )
                  return (
                    box.left >= port.left &&
                    box.right <= port.right &&
                    (hit === element || element.contains(hit))
                  )
                }),
              { message: 'The actual SCM search is reachable through the focus scroller' }
            )
            .toBe(true)
        }
      }
    })
  }
}
