// The permissions page in the web lane (#667, from the #471 record audit).
//
// The unit suite (`apps/desktop/tests/shell-permissions.test.ts`) pins the probe
// classifications; this drives the *surface*: the section opens, every row
// states a typed status rather than a guess, and asking the lane to do
// something it cannot do is reported to the user instead of failing silently. TCC itself is not drivable from a browser, so the browser lane is
// the truthful-degradation half — which is exactly the half the audit found
// untested.
import { expect, test, type Page } from './support/fixtures'
import { PERMISSION_GROUPS, rowMeta } from '../../../packages/dev-view/src/permissions/model'

async function openPermissions(page: Page) {
  const settings = page.getByRole('dialog', { name: 'Settings' })
  const pane = settings.getByRole('region', { name: 'macOS permissions' })
  await expect(async () => {
    // Idempotent on purpose (a test may ask again while the section is up), and
    // reached through the UI rather than the hash: the section is read from the
    // hash on mount, so a hash navigation from an already-loaded page is not a
    // path the app promises to honour — and re-navigating to the *same* URL
    // (what a naive retry does) is a no-op, not a reload.
    if (await pane.isVisible().catch(() => false)) return
    if (!(await settings.isVisible().catch(() => false))) {
      await page.getByRole('button', { name: 'User settings' }).click()
      await page.getByRole('menuitem', { name: 'Settings' }).click()
    }
    // Permissions & capabilities sits low in a rail that scrolls (a large UI font
    // pushes it below the dialog's fold), so reach it from the keyboard.
    // Pointer activation cannot: while the dialog's first focus is parked on
    // the selected tab (programmatic focus the tooltip gate treats as a
    // phantom), every pointer move releases it, the focus scope puts focus
    // back, and the tab list's focus-in handler scrolls the rail to the top
    // again — so Playwright's scroll-into-view is undone before each click
    // and a row above it keeps intercepting it. A user's Tab, End
    // and Enter are not pointer moves; `press` focuses the tab without one.
    await settings
      .getByRole('tab', { name: 'Permissions & capabilities', exact: true })
      .press('Enter')
    await expect(pane).toBeVisible()
  }).toPass({ timeout: 30_000 })
  return pane
}

/** A font-family trigger's accessible name carries its current choice ("UI font
 * family: System"); the menu it opens is labelled by it. */
function fontFamily(role: string) {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  return new RegExp(`^${role} font family: `)
}

async function setAppearanceFontRoles(page: Page) {
  const popup = page.getByRole('dialog', { name: 'Appearance', exact: true })
  await expect(async () => {
    if (await popup.isVisible().catch(() => false)) return
    await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
    await expect(popup).toBeVisible()
  }).toPass({ timeout: 60_000 })

  for (const [role, family, size] of [
    ['UI', 'Space Grotesk', '28'],
    ['Content', 'Geist', '18'],
    ['Code', 'JetBrains Mono', '16'],
  ] as const) {
    if (role === 'Code') await popup.getByRole('tab', { name: 'Code', exact: true }).click()
    await popup.getByRole('button', { name: fontFamily(role) }).click()
    const menu = page.getByRole('menu', { name: fontFamily(role) })
    await menu.getByRole('menuitemradio', { name: family, exact: true }).click()
    await expect(menu).toBeHidden()
    const input = popup.getByRole('spinbutton', {
      name: `${role} font size in pixels`,
    })
    await input.fill(size)
    await input.press('Tab')
    await expect
      .poll(() =>
        page.evaluate(
          (axis) => document.documentElement.style.getPropertyValue(`--font-${axis}-size`),
          role.toLowerCase()
        )
      )
      .toBe(`${size}px`)
  }

  await popup.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(popup).toBeHidden()
}

test.beforeEach(async ({ page }) => {
  await page.goto('/?view=agent')
  await expect(page.getByRole('main')).toBeVisible({ timeout: 20_000 })
})

test('the unavailable resources refresh action explains its disabled state', async ({ page }) => {
  await page.getByRole('button', { name: 'Runtime resources', exact: true }).click()
  // The refresh action lives in the sheet's pinned title band, outside the
  // scrolling body region.
  const sheet = page.getByRole('dialog', { name: 'Runtime resources' })
  const resources = sheet.getByRole('region', { name: 'Runtime resources' })
  await expect(resources.getByText('Runtime unavailable', { exact: true })).toBeVisible()
  const refresh = sheet.getByRole('button', { name: 'Refresh resources', exact: true })
  await expect(refresh).toBeDisabled()
  await refresh.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Connect a runtime to refresh resources')
  await refresh.focus()
  await refresh.press('Enter')
  await expect(resources.getByText('Runtime unavailable', { exact: true })).toBeVisible()
})

test('the permissions section is reachable and states typed statuses, never guesses', async ({
  page,
}) => {
  const pane = await openPermissions(page)

  // The refresh affordance is always there; the notice is not a standing
  // element — it is the bridge-unreachable banner, so asserting it here would
  // have been asserting an accident of one lane's service.
  await expect(pane.getByRole('button', { name: /refresh|check/i }).first()).toBeVisible()

  // Rows exist, each with a status chip and the reason it cannot be checked.
  await expect(pane.getByRole('group').first()).toBeVisible()
  const statuses = pane.getByText('Cannot check', { exact: true })
  await expect(statuses.first()).toBeVisible()
  expect(await statuses.count()).toBeGreaterThan(1)
  await expect(pane.getByText(/cannot check this permission from here/i).first()).toBeVisible()
})

test('a lane with no desktop shell offers no System Settings button that could not work', async ({
  page,
}) => {
  const pane = await openPermissions(page)

  // The browser lane has no native bridge and is not a Mac, so there is no System Settings to
  // open: rows say they cannot be checked and carry no action (macOS rows are covered by the
  // permissions model test, which pins Request / Open System Settings for a macOS host).
  await expect(pane.getByText('Cannot check').first()).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Open System Settings' })).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Request' })).toHaveCount(0)
  await expect(pane.getByText(/System Settings/)).toHaveCount(0)
})

test('appearance font roles change computed typography in Resources and Permissions', async ({
  page,
}) => {
  await setAppearanceFontRoles(page)

  await page.getByRole('button', { name: 'Runtime resources', exact: true }).click()
  // The title lives in the sheet's pinned title band; the body region scrolls
  // beneath it.
  const sheet = page.getByRole('dialog', { name: 'Runtime resources' })
  const resources = sheet.getByRole('region', { name: 'Runtime resources' })
  await expect(resources).toBeVisible()
  const resourceUi = sheet.getByRole('heading', { name: 'Runtime resources' })
  const resourceContent = resources.getByText('Runtime unavailable', { exact: true })
  await expect(resourceContent).toBeVisible()
  await expect(resourceUi).toHaveCSS('font-size', '32px')
  await expect(resourceUi).toHaveCSS('font-family', /Space Grotesk/)
  await expect(resourceContent).toHaveCSS('font-size', '18px')
  await expect(resourceContent).toHaveCSS('font-family', /Geist/)
  // Fonts are loaded on demand: check the actual UI/content consumers after
  // opening Resources. Real terminal and browser tests cover code consumers.
  await expect
    .poll(() =>
      page.evaluate(() =>
        ['Space Grotesk', 'Geist'].every((family) =>
          [...document.fonts].some(
            (face) => face.family.includes(family) && face.status === 'loaded'
          )
        )
      )
    )
    .toBe(true)
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.documentElement.style.getPropertyValue('--font-code-size').trim()
      )
    )
    .toBe('16px')

  // The shared sheet is modal, so the top-bar trigger no longer toggles it
  // closed — dismissal is the sheet's own close affordance.
  await page.getByRole('button', { name: 'Close runtime resources' }).click()
  const permissions = await openPermissions(page)
  const permissionTitle = permissions.getByRole('heading', { level: 2 }).first()
  const firstPermission = rowMeta(PERMISSION_GROUPS[0]!.permissionIds[0]!).title
  const permissionLabel = permissions.getByText(firstPermission, { exact: true }).first()
  await expect(permissionTitle).toHaveCSS('font-family', /Space Grotesk/)
  await expect(permissionLabel).toHaveCSS('font-family', /Space Grotesk/)
})
