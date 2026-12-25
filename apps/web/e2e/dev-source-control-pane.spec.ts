// The Dev view's Source control pane over an in-memory repository: one Changes list with a stage
// box per row and one for the list, Commit from the message box, Discard behind a dialog, and the
// list keys. The pane is mounted at the files sidebar's default width.
import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

test.use({ headless: true })

const harnessPath = '/__dev-source-control-pane'
const paneWidth = 240

async function mountPane(page: Page, query = '') {
  await page.setViewportSize({ width: 960, height: 720 })
  await page.route(`**${harnessPath}*`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: [
        '<!doctype html>',
        '<html><head><meta charset="utf-8"><title>Source control pane harness</title>',
        '<style>html, body { margin: 0; width: 100%; height: 100%; }',
        `#harness-root { display: flex; flex-direction: column; height: 640px; width: ${paneWidth}px; }</style>`,
        '</head><body><div id="harness-root"></div></body></html>',
      ].join(''),
    })
  )
  await page.goto(harnessPath + query)
  await page.evaluate(
    async (url) => import(url),
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/dev-source-control-pane-harness-app.tsx')
  )
  const pane = page.getByRole('region', { name: 'Source control' })
  const list = pane.getByRole('list', { name: 'Changed files' })
  await expect(list.getByRole('listitem')).toHaveCount(5)
  return { pane, list }
}

const calls = (page: Page) => page.evaluate(() => window.devSourceControlHarness.calls())

test('each changed file is one row with its stage state', async ({ page }) => {
  const { pane, list } = await mountPane(page)
  await expect(pane.getByText('feat/dev-files-sidebar-source-control')).toBeVisible()
  // Staged in full, in part, and not at all.
  await expect(list.getByRole('checkbox', { name: 'Unstage README.md' })).toBeChecked()
  await expect(
    list.getByRole('checkbox', { name: 'Stage packages/dev-view/src/files/files-pane.css' })
  ).toHaveJSProperty('indeterminate', true)
  await expect(
    list.getByRole('checkbox', { name: 'Stage docs/guides/removed.md' })
  ).not.toBeChecked()
  await expect(pane.getByRole('checkbox', { name: 'Stage all changes' })).toHaveJSProperty(
    'indeterminate',
    true
  )
  // Nothing in the pane runs wider than the sidebar's default width.
  const overflow = await pane.evaluate((element) => element.scrollWidth - element.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  const rowHeights = await list
    .getByRole('listitem')
    .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height))
  expect(new Set(rowHeights)).toEqual(new Set([28]))
})

test('the stage boxes stage and unstage a file or the whole list', async ({ page }) => {
  // The stage box's native input is visually hidden; a person clicks the painted box around it.
  const { pane, list } = await mountPane(page)
  await list.getByRole('checkbox', { name: 'Stage docs/guides/removed.md' }).locator('..').click()
  await expect(list.getByRole('checkbox', { name: 'Unstage docs/guides/removed.md' })).toBeChecked()
  await list.getByRole('checkbox', { name: 'Unstage README.md' }).locator('..').click()
  await expect(list.getByRole('checkbox', { name: 'Stage README.md' })).not.toBeChecked()

  await pane.getByRole('checkbox', { name: 'Stage all changes' }).locator('..').click()
  await expect(pane.getByRole('checkbox', { name: 'Unstage all changes' })).toBeChecked()
  await expect(list.getByRole('checkbox', { checked: true })).toHaveCount(5)
  await pane.getByRole('checkbox', { name: 'Unstage all changes' }).locator('..').click()
  await expect(list.getByRole('checkbox', { checked: true })).toHaveCount(0)
  expect((await calls(page)).map((call) => call.operation)).toEqual([
    'dev.git.stage',
    'dev.git.unstage',
    'dev.git.stage',
    'dev.git.unstage',
  ])
})

test('Commit waits for staged files and a message, then commits from the box', async ({ page }) => {
  const { pane, list } = await mountPane(page)
  const commit = pane.getByRole('button', { name: 'Commit', exact: true })
  await expect(commit).toBeDisabled()
  const message = pane.getByRole('textbox', { name: 'Commit message' })
  await message.fill('feat: one changes list')
  await expect(commit).toBeEnabled()
  await message.press('ControlOrMeta+Enter')
  await expect(message).toHaveValue('')
  // The fully staged path left the list; the half-staged one keeps its later edits.
  await expect(list.getByRole('listitem')).toHaveCount(4)
  await expect(pane.getByRole('list', { name: 'Recent commits' })).toContainText(
    'feat: one changes list'
  )
  expect((await calls(page)).at(-1)).toEqual({
    operation: 'dev.git.commit',
    message: 'feat: one changes list',
  })
})

test('Discard asks first, and a row opens its diff', async ({ page }) => {
  const { pane, list } = await mountPane(page)
  const row = list.getByRole('listitem').filter({ hasText: 'removed.md' })
  await row.hover()
  await row.getByRole('button', { name: 'Discard changes to docs/guides/removed.md' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Discard changes?' })
  await expect(dialog).toContainText('docs/guides/removed.md')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(5)
  expect(await calls(page)).toEqual([])

  await row.hover()
  await row.getByRole('button', { name: 'Discard changes to docs/guides/removed.md' }).click()
  await dialog.getByRole('button', { name: 'Discard' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(4)

  await list.getByRole('button', { name: /source-control-pane\.tsx/ }).click()
  const diff = pane.getByLabel(
    'Diff for packages/dev-view/src/source-control/source-control-pane.tsx'
  )
  await expect(diff).toContainText('+const count = staged.length')
  await pane.getByRole('button', { name: 'Close diff' }).click()
  await expect(diff).toHaveCount(0)
})

test('the list keys walk the rows, stage with S and discard with D', async ({ page }) => {
  const { list } = await mountPane(page)
  const rows = list.locator('[data-sc-row]')
  await rows.first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect(rows.first()).toBeFocused()
  await page.keyboard.press('s')
  await expect(list.getByRole('checkbox').first()).toBeChecked()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('d')
  await expect(page.getByRole('alertdialog', { name: 'Discard changes?' })).toContainText(
    'files-pane.css'
  )
})

// A box disabled while git works, and a staged hunk's button, both used to drop focus on the page.
test('staging by keyboard keeps its place while git works', async ({ page }) => {
  const { pane, list } = await mountPane(page, '?slow=1')
  await list.getByRole('checkbox', { name: 'Stage docs/guides/removed.md' }).focus()
  await page.keyboard.press('Space')
  const staged = list.getByRole('checkbox', { name: 'Unstage docs/guides/removed.md' })
  await expect(staged).toBeChecked()
  await expect(staged).toBeFocused()

  await list.locator('[data-sc-row]').nth(1).focus()
  await page.keyboard.press('Enter')
  await pane.getByRole('button', { name: /^Stage hunk/ }).press('Enter')
  await expect
    .poll(async () => (await calls(page)).map((call) => call.operation))
    .toContain('dev.git.hunkStagingCommit')
  await expect(pane.getByRole('button', { name: /^Stage hunk/ })).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Close diff' })).toBeFocused()
})
