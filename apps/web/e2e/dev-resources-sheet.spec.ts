import { expect } from '@playwright/test'

import {
  BROWSER_PANE_HARNESS_PATH,
  browserPaneHarnessHtml,
  browserPaneHarnessModuleSource,
} from './helpers/dev-browser-pane-harness'
import { test } from './helpers/app-harness-test'

test.use({ headless: true })

async function mountResourcesPane(page: import('@playwright/test').Page, query = '') {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(`${BROWSER_PANE_HARNESS_PATH}?pane=resources${query}`)
  await page.addScriptTag({ type: 'module', content: browserPaneHarnessModuleSource() })
  const pane = page.getByRole('region', { name: 'Runtime resources' })
  await expect(pane).toBeVisible()
  return pane
}

/** Opens Junk & leftovers and its review of everything found (collapsed by default). */
async function openJunkReview(region: import('@playwright/test').Locator) {
  await region.getByRole('tab', { name: 'Junk & leftovers' }).click()
  await region.getByRole('button', { name: 'Review everything found' }).click()
}

test.describe('resources sheet structure', () => {
  test('the title band and the clean-up footer pin the scrolling body', async ({ page }) => {
    await mountResourcesPane(page)
    const dialog = page.locator('[role="dialog"][data-variant]')
    const header = dialog.locator('[data-slot="sheet-header"]')
    const body = dialog.locator('[data-slot="sheet-body"]')
    const footer = dialog.locator('[data-slot="sheet-footer"]')

    // The published sheet parts carry the two-toned bands (#1082): the title
    // band holds the title and the refresh/settings actions; the action band
    // holds the clean-up decision.
    await expect(header).toBeVisible()
    await expect(header.getByRole('heading', { name: 'Runtime resources' })).toHaveText(
      'Runtime resources'
    )
    await expect(header.getByRole('button', { name: 'Refresh resources' })).toBeVisible()
    await expect(body).toBeVisible()
    await expect(footer).toBeVisible()
    await expect(footer.getByRole('button', { name: 'Clean up' })).toBeVisible()

    // Pinned anatomy: the region scrolls inside the body and both bands are
    // its siblings, so nothing scrolls them away.
    const structure = await page.evaluate(() => {
      const panel = document.querySelector('[role="dialog"][data-variant]')
      const headerBand = panel?.querySelector(':scope > [data-slot="sheet-header"]')
      const scrollBody = panel?.querySelector(':scope > [data-slot="sheet-body"]')
      const footerBand = panel?.querySelector(':scope > [data-slot="sheet-footer"]')
      const region = document.querySelector('[role="region"][aria-label="Runtime resources"]')
      return Boolean(
        headerBand && scrollBody && footerBand && region && scrollBody.contains(region)
      )
    })
    expect(structure).toBe(true)

    // The body is the scroll container between the bands.
    expect(await body.evaluate((node) => getComputedStyle(node).overflowY)).toBe('auto')
  })

  test('sections over eight rows collapse with Show more and Show less', async ({ page }) => {
    await mountResourcesPane(page, '&resources=many-foreign')
    const section = page
      .getByRole('region', { name: 'Runtime resources' })
      .locator('section[aria-label="Elsewhere on this machine"]')

    // Collapsed: the first 8 rows plus the control naming the remainder.
    const rows = section.locator('.dev-resources__server')
    await expect(rows).toHaveCount(8)
    const more = section.getByRole('button', { name: 'Show 4 more' })
    await expect(more).toBeVisible()

    // Expanded: every row, and a Show less that restores the window.
    await more.click()
    await expect(rows).toHaveCount(12)
    const less = section.getByRole('button', { name: 'Show less' })
    await expect(less).toBeVisible()
    await less.click()
    await expect(rows).toHaveCount(8)
    await expect(section.getByRole('button', { name: 'Show 4 more' })).toBeVisible()
  })

  test("another app's row gives its name more room than its port", async ({ page }) => {
    await mountResourcesPane(page, '&resources=many-foreign')
    const row = page
      .getByRole('region', { name: 'Runtime resources' })
      .locator('section[aria-label="Elsewhere on this machine"] .dev-resources__server')
      .first()
    const width = (selector: string) =>
      row.locator(selector).evaluate((node) => node.getBoundingClientRect().width)
    expect(await width('.dev-resources__row-main')).toBeGreaterThan(
      await width('.dev-resources__server-port')
    )
  })

  test('sections at or under eight rows never show a show-more control', async ({ page }) => {
    await mountResourcesPane(page)
    const region = page.getByRole('region', { name: 'Runtime resources' })
    await expect(region.locator('section[aria-label="Elsewhere on this machine"]')).toHaveCount(0)
    await expect(region.getByRole('button', { name: /Show \d+ more/ })).toHaveCount(0)
  })
})

test.describe('machine-wide janitor', () => {
  test('one click cleans the rebuildable junk for good; the rest waits in the review', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await region.getByRole('tab', { name: 'Junk & leftovers' }).click()

    // The headline sums caches, developer caches and Derived Data only.
    const quick = region.locator('[data-janitor-quick]')
    await expect(quick).toContainText('junk ready to clean')
    const parts = quick.getByRole('list', { name: 'Junk ready to clean' })
    await expect(parts.locator('li').first()).toContainText('Developer tool caches')
    await expect(parts).toContainText('App caches')
    await expect(parts).toContainText('Xcode Derived Data')
    await expect(parts).not.toContainText('worktree')

    // The detailed list stays folded away until asked for.
    const review = region.getByRole('button', { name: 'Review everything found' })
    await expect(review).toHaveAttribute('aria-expanded', 'false')
    await expect(region.locator('section[aria-label="Git worktrees"]')).toBeHidden()

    await quick.getByRole('button', { name: 'Clean' }).click()
    await expect(
      page.locator('[data-slot="toast-list"]').getByText(/Freed 1\.\d+ GB/)
    ).toBeVisible()
    // Worktrees, stale dependencies and the Trash are untouched.
    await review.click()
    await expect(region.locator('section[aria-label="Git worktrees"]')).toBeVisible()
    await expect(region.locator('section[aria-label="Caches"]')).toHaveCount(0)
  })
  test('the janitor tab discovers junk, sizes it async, and collapses big sections', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)

    // Sections in display order; the ten-entry Caches section collapses to 8.
    const derived = region.locator('section[aria-label="Xcode Derived Data"]')
    await expect(derived.getByText('MyApp-abc123', { exact: true })).toBeVisible()
    await expect(derived.getByText('50 MB').first()).toBeVisible()
    const caches = region.locator('section[aria-label="Caches"]')
    await expect(caches.locator('.dev-resources__check-row')).toHaveCount(8)
    await expect(caches.getByRole('button', { name: 'Show 2 more' })).toBeVisible()
    await caches.getByRole('button', { name: 'Show 2 more' }).click()
    await expect(caches.locator('.dev-resources__check-row')).toHaveCount(10)
    await expect(caches.getByRole('button', { name: 'Show less' })).toBeVisible()
  })

  test('cleanup is an explicit plan confirmation naming what goes and the total', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)
    const derived = region.locator('section[aria-label="Xcode Derived Data"]')

    // Nothing runs without a selection.
    await expect(region.getByRole('button', { name: /Clean up \d+ item/ })).toBeDisabled()
    await derived.getByText('MyApp-abc123', { exact: true }).click()

    const planButton = region.getByRole('button', { name: 'Clean up 1 item…' })
    await expect(planButton).toBeEnabled()
    await planButton.click()

    // The confirmation names the path, the disposal, and the total size.
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Clean up 1 item?')).toBeVisible()
    await expect(
      dialog.getByText('~/Library/Developer/Xcode/DerivedData/MyApp-abc123')
    ).toBeVisible()
    await expect(dialog.getByText(/Total: about 50 MB/)).toBeVisible()

    await dialog.getByRole('button', { name: 'Clean up 1 item' }).click()
    await expect(
      page.locator('[data-slot="toast-list"]').getByText('Cleaned 1 of 1 item.', { exact: true })
    ).toBeVisible()
    await expect(dialog).toBeHidden()
  })

  test('worktrees Adea never made lead the list, with a preview of what each holds', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)

    // Worktrees come first, titled repository · branch, wherever they live.
    const sections = region.locator('section[aria-label]').filter({ has: page.locator('h3') })
    await expect(sections.first()).toHaveAttribute('aria-label', 'Git worktrees')
    const worktrees = region.locator('section[aria-label="Git worktrees"]')
    const dirty = worktrees.locator('.dev-resources__check-row', {
      hasText: 'proj-a · feature/login',
    })
    await expect(dirty).toContainText('~/Developer/.worktrees/login-fix/proj-a')
    await expect(
      worktrees.locator('.dev-resources__check-row', { hasText: 'proj-b · scratch' })
    ).toContainText('~/.codex/worktrees/a1b2/proj-b')

    // The preview arrives with the size: unsaved work and unpushed commits are
    // named, and a worktree with neither says it is clean.
    await expect(dirty.getByText('Uncommitted changes')).toBeVisible()
    await expect(dirty.getByText('2 unpushed commits')).toBeVisible()
    await expect(dirty.getByText('Moves to Trash and unregisters from Git')).toBeVisible()
    const clean = worktrees.locator('.dev-resources__check-row', { hasText: 'proj-b · scratch' })
    await expect(clean.getByText('Clean', { exact: true })).toBeVisible()

    // A stale Git entry is a prune, not a Trash move.
    await expect(
      worktrees.locator('.dev-resources__check-row', { hasText: 'old-spike' })
    ).toContainText('Prunes Git’s stale registry entry')

    // Developer-tool caches are junk too, and the search says how far it looked.
    await expect(
      region.locator('section[aria-label="Developer tool caches"]').getByText('npm cache')
    ).toBeVisible()
    await expect(region.locator('[data-janitor-discovery]')).toContainText(
      'Looked through 7 Git repositories'
    )
  })

  test('flow: select every worktree, review the risk, cancel, then confirm and rescan', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)
    const worktrees = region.locator('section[aria-label="Git worktrees"]')
    await expect(worktrees.getByText('2 unpushed commits')).toBeVisible()

    await worktrees.getByRole('button', { name: 'Select all' }).click()
    await expect(worktrees.getByRole('button', { name: 'Clear' })).toBeVisible()
    const plan = region.getByRole('button', { name: 'Clean up 3 items…' })
    await expect(plan).toBeEnabled()

    // The confirmation names every path and its disposal, warns about the
    // worktree that holds unsaved work, and totals the measured sizes.
    await plan.click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog.getByText('Clean up 3 items?')).toBeVisible()
    await expect(dialog.getByText('~/Developer/.worktrees/login-fix/proj-a')).toBeVisible()
    await expect(dialog.getByText('~/.codex/worktrees/a1b2/proj-b')).toBeVisible()
    await expect(dialog.getByText('~/Developer/.worktrees/old-spike')).toBeVisible()
    await expect(dialog.getByText('Prunes Git’s stale registry entry')).toBeVisible()
    await expect(dialog.locator('[data-janitor-risk]')).toContainText(
      '1 worktree has uncommitted changes or commits no remote has'
    )
    await expect(dialog.getByText(/Total: about 900 MB/)).toBeVisible()

    // Cancel runs nothing: every row is still listed and still selected.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await expect(worktrees.locator('.dev-resources__check-row')).toHaveCount(3)
    await expect(region.getByRole('button', { name: 'Clean up 3 items…' })).toBeEnabled()

    // Confirm: the outcome is reported and the rescan no longer lists them.
    await region.getByRole('button', { name: 'Clean up 3 items…' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Clean up 3 items' }).click()
    await expect(
      page.locator('[data-slot="toast-list"]').getByText('Cleaned 3 of 3 items.', { exact: true })
    ).toBeVisible()
    await expect(region.locator('section[aria-label="Git worktrees"]')).toHaveCount(0)
    await expect(
      region.locator('section[aria-label="Developer tool caches"]').getByText('npm cache')
    ).toBeVisible()
    await expect(region.getByRole('button', { name: /Clean up \d+ item/ })).toBeDisabled()
  })

  test('stale dependency and build folders show their size and last-used age', async ({ page }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)
    const stale = region.locator('section[aria-label="Stale dependencies & build output"]')
    await expect(stale).toBeVisible()
    const modules = stale.locator('.dev-resources__check-row', { hasText: 'node_modules' })
    await expect(modules).toContainText('~/Developer/old-proj/node_modules')
    await expect(modules).toContainText(/last used .* ago/)
    await expect(modules).toContainText('2.00 GB')
    await expect(stale.locator('.dev-resources__check-row', { hasText: 'dist' })).toContainText(
      '5.0 MB'
    )
    await expect(region.getByText('Select items to move to the Trash.')).toBeVisible()
  })

  test('flow: clean a stale folder through the same preview and confirmation', async ({ page }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)
    const stale = region.locator('section[aria-label="Stale dependencies & build output"]')
    await stale.getByText('Developer/old-proj · node_modules', { exact: true }).click()
    await region.getByRole('button', { name: 'Clean up 1 item…' }).click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog.getByText('~/Developer/old-proj/node_modules')).toBeVisible()
    await expect(dialog.getByText('Moves to Trash')).toBeVisible()
    await expect(dialog.getByText(/Total: about 2.00 GB/)).toBeVisible()
    await dialog.getByRole('button', { name: 'Clean up 1 item' }).click()
    await expect(
      page.locator('[data-slot="toast-list"]').getByText('Cleaned 1 of 1 item.', { exact: true })
    ).toBeVisible()
    await expect(stale.getByText('Developer/old-proj · node_modules', { exact: true })).toHaveCount(
      0
    )
    await expect(stale.getByText('Developer/old-proj · dist', { exact: true })).toBeVisible()
  })

  test('flow: add a folder to search, see what it surfaces, then stop searching it', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture')
    await openJunkReview(region)
    const folders = region.locator('section[aria-label="Folders to search"]')
    const worktrees = region.locator('section[aria-label="Git worktrees"]')
    await expect(worktrees.getByText('proj-c · wip')).toHaveCount(0)
    await expect(region.locator('[data-janitor-discovery]')).toContainText('7 Git repositories')

    // Typing a path adds it; the search runs again and the new worktree appears.
    await folders.getByLabel('Add a folder').fill('~/Documents')
    await folders.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(folders.getByText('~/Documents', { exact: true })).toBeVisible()
    await expect(worktrees.getByText('proj-c · wip')).toBeVisible()
    await expect(region.locator('[data-janitor-discovery]')).toContainText('8 Git repositories')

    // Removing it stops the search of that folder and its worktree leaves.
    await folders.getByRole('button', { name: 'Stop searching ~/Documents' }).click()
    await expect(folders.getByText('~/Documents', { exact: true })).toHaveCount(0)
    await expect(worktrees.getByText('proj-c · wip')).toHaveCount(0)
  })

  test('flow: junk shows at once, the repository search is stoppable, partial results stay', async ({
    page,
  }) => {
    const region = await mountResourcesPane(page, '&janitor=fixture&janitorSearch=slow')
    await openJunkReview(region)

    // The first phase is usable while worktrees are still being looked for.
    const derived = region.locator('section[aria-label="Xcode Derived Data"]')
    await expect(derived.getByText('MyApp-abc123', { exact: true })).toBeVisible()
    await expect(region.locator('section[aria-label="Git worktrees"]')).toHaveCount(0)
    const searching = region.locator('[data-janitor-searching="repositories"]')
    await expect(
      searching.getByRole('status', { name: 'Still scanning', exact: true })
    ).toBeVisible()

    // Selecting and sizing keep working while the search runs.
    await derived.getByText('MyApp-abc123', { exact: true }).click()
    const planButton = region.getByRole('button', { name: 'Clean up 1 item…' })
    await expect(planButton).toBeEnabled()

    await searching.getByRole('button', { name: 'Stop the search' }).click()
    await expect(region.locator('[data-janitor-searching]')).toHaveCount(0)
    await expect(region.locator('[data-janitor-discovery]')).toContainText('stopped early')
    // The selection made before the stop survives the list refresh.
    await expect(planButton).toBeEnabled()
  })

  test('the host folder picker fills the list when the host has one', async ({ page }) => {
    const plain = await mountResourcesPane(page, '&janitor=fixture')
    await plain.getByRole('tab', { name: 'Junk & leftovers' }).click()
    await expect(plain.getByRole('button', { name: 'Browse for a folder' })).toHaveCount(0)
    await page.reload()
    const region = await mountResourcesPane(page, '&janitor=fixture&pick=1')
    await openJunkReview(region)
    await region.getByRole('button', { name: 'Browse for a folder' }).click()
    const folders = region.locator('section[aria-label="Folders to search"]')
    await expect(folders.getByText('/Users/fixture/Documents', { exact: true })).toBeVisible()
  })
})
