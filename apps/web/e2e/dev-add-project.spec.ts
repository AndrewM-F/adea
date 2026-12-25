// The project picker (T3 Code's add-project palette, ported to Solid): one searchable menu
// of sources whose pick names the project. The real picker mounts in the page; only the
// Dev Runtime, the workspace service and the native folder panel are fakes.
import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { appAlert } from './support/fixtures'

import { expectInsideWindow, expectNoPageOverflow, MAC_WINDOWS } from './helpers/window-fit'

test.use({ headless: true })

const PROJECT_ID = '0d9e4f1a-1111-4000-8000-00000000c10d'

const pickerRequests = new WeakMap<Page, string[]>()

const mountHarness = async (page: Page) => {
  const requests: string[] = []
  pickerRequests.set(page, requests)
  page.on('request', (request) => {
    if (request.url().includes('/sidebar/project-picker.tsx')) requests.push(request.url())
  })
  await page.route('**/__dev-add-project', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto('/__dev-add-project')
  await page.evaluate(
    async (url) => {
      await import(url)
    },
    '/@fs' + resolve(process.cwd(), 'apps/web/e2e/helpers/dev-add-project-harness-app.tsx')
  )
  await expect(page.getByTestId('ready')).toHaveText('ready')
}

test.beforeEach(async ({ page }) => {
  await mountHarness(page)
})

const openNewProject = async (page: Page) => {
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add project' })
  await expect(dialog).toBeVisible()
  return dialog
}

const search = (page: Page) => page.getByRole('combobox').first()
/** An option whose name (title, then description) starts with `title`. */
const option = (page: Page, title: string) =>
  page.getByRole('option', {
    name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  })

test('an unopened picker loads nothing and asks the runtime nothing', async ({ page }) => {
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('operations')).toHaveText('[]')
  expect(pickerRequests.get(page)).toEqual([])
})

test('the sources list New project, Local folder, GitHub, GitLab and Git URL, and search narrows them', async ({
  page,
}) => {
  await openNewProject(page)
  const sources = page.getByRole('group', { name: 'Sources' }).getByRole('option')
  await expect(sources).toHaveText([
    /New project/,
    /Local folder/,
    /GitHub repository/,
    /GitLab repository/,
    /Git URL/,
  ])
  // Each hosted source is named by its forge's logo; Git URL is the any-host catch-all.
  await expect(option(page, 'GitHub repository').locator('svg path')).toHaveCount(1)
  await expect(option(page, 'GitLab repository').locator('svg path')).toHaveCount(1)
  // Authorized folders are offered as recent folders; a revoked one is not.
  await expect(option(page, 'platform')).toBeVisible()
  await expect(option(page, 'revoked')).toHaveCount(0)
  await search(page).fill('git')
  await expect(option(page, 'GitHub repository')).toBeVisible()
  await expect(option(page, 'GitLab repository')).toBeVisible()
  await expect(option(page, 'Git URL')).toBeVisible()
  await expect(option(page, 'Local folder')).toHaveCount(0)
})

// WCAG 3.3.1/3.3.2 and 2.5.8 (the Dev View keyboard certification, dev-view-a11y-certification):
// the picker opens, browses and reports errors with the keyboard alone.
test('keyboard alone opens the picker with a labelled search and an announced refusal', async ({
  page,
}) => {
  const opener = page.getByRole('button', { name: 'New project', exact: true })
  const openerBox = await opener.boundingBox()
  expect(openerBox!.height).toBeGreaterThanOrEqual(24)

  await opener.focus()
  await page.keyboard.press('Enter')
  const input = search(page)
  await expect(input).toBeFocused()
  await expect(input).toHaveAttribute('aria-label', /\S/)

  await input.fill('~/Documents/')
  await page.keyboard.press('Enter')
  await expect(appAlert(page)).toContainText('is not allowed to use that folder')
})

test('Local folder browses from home, Tab completes, and Enter adds the folder named after it', async ({
  page,
}) => {
  await openNewProject(page)
  await option(page, 'Local folder').click()
  await expect(search(page)).toHaveValue('~/')
  // Dot folders stay hidden until typed.
  await expect(option(page, 'Developer')).toBeVisible()
  await expect(option(page, '.config')).toHaveCount(0)
  await search(page).pressSequentially('Dev')
  await page.keyboard.press('Tab')
  await expect(search(page)).toHaveValue('~/Developer/')
  await expect(option(page, 'adea')).toBeVisible()
  await expect(option(page, '..')).toBeVisible()
  await search(page).pressSequentially('adea')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('created-names')).toHaveText('["adea"]')
  const created = JSON.parse((await page.getByTestId('created-ids').textContent()) ?? '[]')
  await expect(page.getByTestId('imports')).toHaveText(
    JSON.stringify([
      { projectId: created[0], rootBookmarkId: 'bookmark:/Users/fixture/Developer/adea' },
    ])
  )
  await expect(page.getByTestId('announcement')).toHaveText('Added adea.')
})

// Feedback (Nov 27): picking a folder adds it and closes the picker; opening one to look inside
// is the row's chevron (or Tab).
test('clicking a listed folder adds it and closes the picker', async ({ page }) => {
  await openNewProject(page)
  await search(page).fill('~/Developer/')
  await option(page, 'cortana').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('created-names')).toHaveText('["cortana"]')
})

test("a folder's chevron opens it, and the Add button adds the folder being browsed", async ({
  page,
}) => {
  await openNewProject(page)
  await search(page).fill('~/Developer/')
  await page.getByRole('button', { name: 'Open cortana' }).click()
  await expect(search(page)).toHaveValue('~/Developer/cortana/')
  await page.getByRole('button', { name: /^Add \(/ }).click()
  await expect(page.getByTestId('created-names')).toHaveText('["cortana"]')
})

test('a refused folder explains itself and keeps the picker open', async ({ page }) => {
  await openNewProject(page)
  await search(page).fill('~/Documents/')
  await page.keyboard.press('Enter')
  await expect(appAlert(page)).toContainText('is not allowed to use that folder')
  await expect(page.getByRole('dialog', { name: 'Add project' })).toBeVisible()
})

test('a recent folder is found by search and added in one step', async ({ page }) => {
  await openNewProject(page)
  await search(page).fill('plat')
  await option(page, 'platform').click()
  await expect(page.getByTestId('created-names')).toHaveText('["platform"]')
  const operations = JSON.parse((await page.getByTestId('operations').textContent()) ?? '[]')
  expect(operations).not.toContain('dev.project.authorizeRoot')
})

test('GitHub lists the account repositories and clones one named after the repo', async ({
  page,
}) => {
  await openNewProject(page)
  await option(page, 'GitHub repository').click()
  await expect(option(page, 'platform')).toBeVisible()
  await search(page).fill('repo')
  await expect(option(page, 'platform')).toHaveCount(0)
  await option(page, 'repository').click()
  await expect(page.getByTestId('created-names')).toHaveText('["repository"]')
  const clones = JSON.parse((await page.getByTestId('clones').textContent()) ?? '[]')
  expect(clones[0]).toMatchObject({
    mode: 'managed',
    remote: {
      provider: 'github',
      host: 'github.com',
      ownerPath: 'fixture',
      repository: 'repository',
    },
  })
})

test('GitLab lists the account projects and clones one with its nested group path', async ({
  page,
}) => {
  await openNewProject(page)
  await option(page, 'GitLab repository').click()
  await expect(search(page)).toHaveAttribute('placeholder', 'Search your GitLab projects…')
  await expect(option(page, 'widgets')).toBeVisible()
  await option(page, 'widgets').click()
  await expect(page.getByTestId('created-names')).toHaveText('["widgets"]')
  const clones = JSON.parse((await page.getByTestId('clones').textContent()) ?? '[]')
  expect(clones[0]).toMatchObject({
    mode: 'managed',
    remote: {
      provider: 'gitlab',
      host: 'gitlab.com',
      ownerPath: 'fixture-group/platform',
      repository: 'widgets',
    },
  })
})

test('Backspace on an empty input goes back to the sources', async ({ page }) => {
  await openNewProject(page)
  await option(page, 'GitHub repository').click()
  await expect(search(page)).toHaveAttribute('placeholder', 'Search your GitHub repositories…')
  await page.keyboard.press('Backspace')
  await expect(option(page, 'Local folder')).toBeVisible()
})

test('a pasted Git URL clones through redacted parts, never the raw URL', async ({ page }) => {
  await openNewProject(page)
  await search(page).fill('git@gitlab.com:adea-ai/ade/adea.git')
  await option(page, 'adea').click()
  const clones = JSON.parse((await page.getByTestId('clones').textContent()) ?? '[]')
  expect(clones[0].remote).toEqual({
    provider: 'gitlab',
    host: 'gitlab.com',
    ownerPath: 'adea-ai/ade',
    repository: 'adea',
  })
  await expect(page.getByTestId('created-names')).toHaveText('["adea"]')
})

test('New project starts a Git repository on the host, named after the typed name', async ({
  page,
}) => {
  await openNewProject(page)
  await option(page, 'New project').click()
  await search(page).fill('Scratch')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('created-names')).toHaveText('["Scratch"]')
  const created = JSON.parse((await page.getByTestId('created-ids').textContent()) ?? '[]')
  await expect(page.getByTestId('new-repositories')).toHaveText(
    JSON.stringify([{ projectId: created[0], name: 'Scratch' }])
  )
  await expect(page.getByTestId('imports')).toHaveText('[]')
  await expect(page.getByTestId('announcement')).toHaveText(
    'Created Scratch in /Users/fixture/Adea/Projects/scratch.'
  )
})

test('without the workspace service a folder is still added on this device', async ({ page }) => {
  await page.evaluate(() => (window.fixture = { failCreate: true }))
  await openNewProject(page)
  await search(page).fill('~/Developer/agent-sim/')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('created-names')).toHaveText('[]')
  // The id the device minted for the binding is the project that opens next.
  const imports = JSON.parse((await page.getByTestId('imports').textContent()) ?? '[]') as {
    projectId: string
  }[]
  await expect(page.getByTestId('imported-ids')).toHaveText(
    JSON.stringify(imports.map((entry) => entry.projectId))
  )
})

test('Open in Finder adds the picked folder; a cancelled pick sends nothing', async ({ page }) => {
  await page.evaluate(() => (window.fixture = { cancelPicker: true }))
  await openNewProject(page)
  const finder = page.getByRole('button', { name: /^Open (in Finder|folder…)$/ })
  await finder.click()
  await expect(page.getByTestId('picker-calls')).toHaveText('1')
  await expect(page.getByRole('dialog', { name: 'Add project' })).toBeVisible()
  let operations = JSON.parse((await page.getByTestId('operations').textContent()) ?? '[]')
  expect(operations).not.toContain('dev.project.authorizeRoot')
  await page.evaluate(() => (window.fixture = {}))
  await finder.click()
  await expect(page.getByTestId('created-names')).toHaveText('["cortana"]')
  operations = JSON.parse((await page.getByTestId('operations').textContent()) ?? '[]')
  expect(operations).toContain('dev.project.authorizeRoot')
})

test('a native pick that answers after the picker closed adds nothing', async ({ page }) => {
  await page.evaluate(() => (window.fixture = { deferPicker: true }))
  await openNewProject(page)
  await page.getByRole('button', { name: /^Open (in Finder|folder…)$/ }).click()
  await expect(page.getByTestId('picker-calls')).toHaveText('1')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await openNewProject(page)
  await page.evaluate(() => window.answerPicker?.('/Users/fixture/Developer/cortana'))
  await expect(page.getByRole('dialog', { name: 'Add project' })).toBeVisible()
  const operations = JSON.parse((await page.getByTestId('operations').textContent()) ?? '[]')
  expect(operations).not.toContain('dev.project.authorizeRoot')
  await expect(page.getByTestId('created-names')).toHaveText('[]')
})

test('a retry after a failed bind binds the project it already created', async ({ page }) => {
  await openNewProject(page)
  await search(page).fill('~/Documents/')
  await page.keyboard.press('Enter')
  await expect(appAlert(page)).toContainText('is not allowed to use that folder')
  const created = JSON.parse((await page.getByTestId('created-ids').textContent()) ?? '[]')
  expect(created).toHaveLength(1)
  await search(page).fill('~/Developer/adea/')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('imported-ids')).toHaveText(JSON.stringify(created))
  await expect(page.getByTestId('created-ids')).toHaveText(JSON.stringify(created))
})

test('Add repository binds the existing project and creates none', async ({ page }) => {
  await page.getByRole('button', { name: 'Add repository…', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Add code to Fixture project' })).toBeVisible()
  await expect(option(page, 'New project')).toHaveCount(0)
  await search(page).fill('~/Developer/adea/')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('imported-ids')).toHaveText(JSON.stringify([PROJECT_ID]))
  await expect(page.getByTestId('created-names')).toHaveText('[]')
})

for (const windowSize of MAC_WINDOWS) {
  test.describe(`at a ${windowSize.name} Mac window`, () => {
    test.use({ viewport: { width: windowSize.width, height: windowSize.height } })

    test('the picker stays inside the window while browsing', async ({ page }) => {
      const dialog = await openNewProject(page)
      await expectInsideWindow(page, dialog)
      await option(page, 'Local folder').click()
      await expect(option(page, 'Developer')).toBeVisible()
      await expectInsideWindow(page, dialog)
      await expectNoPageOverflow(page)
    })
  })
}
