import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'

import {
  expectInsideWindow,
  expectNoPageOverflow,
  expectPressable,
  expectReachableByScrolling,
  MAC_WINDOWS,
} from './helpers/window-fit'

test.use({ headless: true })

const formRequests = new WeakMap<Page, string[]>()

/** Mount the fixture app; `scanPackages` is how many workspace packages a scan reports. */
const mountHarness = async (page: Page, scanPackages = 1) => {
  const requests: string[] = []
  formRequests.set(page, requests)
  page.on('request', (request) => {
    if (request.url().includes('/sidebar/add-project-form.tsx')) requests.push(request.url())
  })
  await page.route('**/__dev-add-project', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto('/__dev-add-project')
  await page.evaluate((count) => {
    ;(window as unknown as { fixtureScanPackages: number }).fixtureScanPackages = count
  }, scanPackages)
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

const openDialog = (page: Page) =>
  page.getByRole('button', { name: 'Add repository…', exact: true }).click()

test('an unopened Add repository leaves its form and runtime requests unloaded', async ({
  page,
}) => {
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('operations')).toHaveText('[]')
  await expect(
    page.getByRole('combobox', { name: 'Authorized root to scan', includeHidden: true })
  ).toHaveCount(0)
  expect(formRequests.get(page)).toEqual([])
})

test('the dialog loads once and adds the scanned folder under the project id', async ({ page }) => {
  await openDialog(page)
  const dialog = page.getByRole('dialog', { name: 'Add a repository to Fixture project' })
  await expect(dialog).toBeVisible()
  const root = dialog.getByRole('combobox', {
    name: 'Authorized root to scan',
    includeHidden: true,
  })
  await expect(root).toBeVisible()
  expect(formRequests.get(page)).toHaveLength(1)
  await expect(page.getByTestId('operations')).toHaveText('["dev.project.bookmarks"]')
  // Nothing can be added until a folder has been scanned.
  await expect(dialog.getByRole('button', { name: 'Add repository', exact: true })).toBeDisabled()
  await root.selectOption('root')
  await expect(dialog.getByRole('list', { name: 'Detected packages' })).toBeVisible()
  // Projects are bound by cloud project id; the form offers no group choice.
  await expect(page.getByRole('textbox', { name: 'New group name' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Add repository', exact: true }).click()
  await expect(page.getByTestId('announcement')).toHaveText('Added the repository to this project.')
  await expect(page.getByTestId('imports')).toHaveText('1')
  await expect(page.getByTestId('imported-ids')).toHaveText(
    '["0d9e4f1a-1111-4000-8000-00000000c10d"]'
  )
  await expect(page.getByTestId('operations')).toHaveText(
    '["dev.project.bookmarks","dev.project.scan","dev.project.import"]'
  )
  // A successful import closes the dialog; reopening reuses the loaded form.
  await expect(dialog).toHaveCount(0)
  await openDialog(page)
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(formRequests.get(page)).toHaveLength(1)
})

for (const windowSize of MAC_WINDOWS) {
  test.describe(`at a ${windowSize.name} Mac window`, () => {
    test.use({ viewport: { width: windowSize.width, height: windowSize.height } })

    test('adding a monorepo stays inside the window, scrolls, and keeps its actions in reach', async ({
      page,
    }) => {
      // A real monorepo reports dozens of workspace packages; the dialog used
      // to grow with them past the window with nothing to scroll.
      await page.reload()
      await mountHarness(page, 60)
      await openDialog(page)
      const dialog = page.getByRole('dialog', { name: 'Add a repository to Fixture project' })
      await expectInsideWindow(page, dialog)
      await expectPressable(page, dialog.getByRole('button', { name: 'Cancel' }))
      await expectPressable(page, dialog.getByRole('button', { name: 'Add repository' }))

      await dialog.getByRole('textbox', { name: 'Folder path to authorize' }).fill('/srv/checkout')
      await expectPressable(page, dialog.getByRole('button', { name: 'Authorize folder' }))
      await dialog.getByRole('button', { name: 'Authorize folder' }).click()
      const packages = dialog.getByRole('list', { name: 'Detected packages' })
      await expect(packages).toBeVisible()
      // The scan summary is short; every package is one click away, not a wall.
      await expect(packages.getByRole('listitem')).toHaveCount(5)
      await expectInsideWindow(page, dialog)

      // Showing all 60 grows the body, never the dialog: it scrolls instead.
      await dialog.getByRole('button', { name: 'Show all 60 packages' }).click()
      await expect(packages.getByRole('listitem')).toHaveCount(60)
      await expectInsideWindow(page, dialog)
      await expectNoPageOverflow(page)
      await expectReachableByScrolling(page, packages.getByRole('listitem').last())
      // The actions are not part of the scrolled content: still pressable.
      await expectPressable(page, dialog.getByRole('button', { name: 'Cancel' }))
      const add = dialog.getByRole('button', { name: 'Add repository', exact: true })
      await expectPressable(page, add)
      await expect(add).toBeEnabled()
      await add.click()
      await expect(page.getByTestId('imports')).toHaveText('1')
      // One folder is one import, however many packages it holds.
      await expect(page.getByTestId('imported-ids')).toHaveText(
        '["0d9e4f1a-1111-4000-8000-00000000c10d"]'
      )
      await expect(dialog).toHaveCount(0)
    })

    test('the new project flow fits its window on every tab', async ({ page }) => {
      await page.reload()
      await mountHarness(page, 60)
      await page.getByRole('button', { name: 'New project', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'New project in Fixture workspace' })
      await expectInsideWindow(page, dialog)
      await dialog.getByRole('textbox', { name: 'Project name' }).fill('Cloud project')
      await expectPressable(page, dialog.getByRole('button', { name: 'Create project' }))
      await dialog.getByRole('button', { name: 'Create project', exact: true }).click()
      await expectInsideWindow(page, dialog)
      await expectPressable(page, dialog.getByRole('button', { name: 'Skip for now' }))
      await dialog.getByRole('tab', { name: 'From GitHub' }).click()
      await expectInsideWindow(page, dialog)
      await expectPressable(page, dialog.getByRole('button', { name: 'Skip for now' }))
      await dialog.getByRole('tab', { name: 'On this Mac' }).click()
      await expectInsideWindow(page, dialog)
      await expectPressable(page, dialog.getByRole('button', { name: 'Choose folder…' }))
      await expectPressable(page, dialog.getByRole('button', { name: 'Add repository' }))
    })
  })
}

test('authorizing a folder mints a root, lists it, and scans it', async ({ page }) => {
  await openDialog(page)
  const path = page.getByRole('textbox', { name: 'Folder path to authorize' })
  await expect(path).toBeVisible()
  await path.fill('/srv/checkout')
  await page.getByRole('button', { name: 'Authorize folder' }).click()
  await expect(page.getByTestId('announcement')).toHaveText(
    'Authorized Checkout. Scanning it for projects…'
  )
  // The authorize command ran, the bookmark list refreshed, and the new root
  // was selected and scanned without a second manual step.
  await expect(page.getByTestId('operations')).toHaveText(
    '["dev.project.bookmarks","dev.project.authorizeRoot","dev.project.bookmarks","dev.project.scan"]'
  )
  const root = page.getByRole('combobox', { name: 'Authorized root to scan', includeHidden: true })
  await expect(root).toBeVisible()
  await expect(root).toHaveValue('authorized')
  await expect(page.getByRole('list', { name: 'Detected packages' })).toContainText(
    'Fixture project'
  )
})

test('a refused authorization explains itself and keeps the draft path', async ({ page }) => {
  await openDialog(page)
  const path = page.getByRole('textbox', { name: 'Folder path to authorize' })
  await path.fill('/etc/disallowed')
  await page.getByRole('button', { name: 'Authorize folder' }).click()
  await expect(page.getByRole('alert')).toHaveText('/etc/disallowed is not authorized for import')
  await expect(path).toHaveValue('/etc/disallowed')
  await expect(page.getByTestId('operations')).toHaveText(
    '["dev.project.bookmarks","dev.project.authorizeRoot"]'
  )
})

const createProject = async (page: Page) => {
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New project in Fixture workspace' })
  await dialog.getByRole('textbox', { name: 'Project name' }).fill('Cloud project')
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.getByTestId('created-names')).toHaveText('["Cloud project"]')
  return dialog
}

test('the shared detailed flow can create a project without binding a repository', async ({
  page,
}) => {
  const dialog = await createProject(page)
  await expect(dialog.getByRole('tab', { name: 'On this Mac' })).toBeVisible()
  await expect(dialog.getByRole('tab', { name: 'From GitHub' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Skip for now' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('imports')).toHaveText('0')
  await expect(page.getByTestId('refreshes')).toHaveText('2')
  await expect(page.getByTestId('operations')).toHaveText('["dev.project.bookmarks"]')
})

test('the native picker fills the local path while authorization and the Add button still gate import', async ({
  page,
}) => {
  const dialog = await createProject(page)
  const path = dialog.getByRole('textbox', { name: 'Folder path to authorize' })
  await dialog.getByRole('button', { name: 'Choose folder…' }).click()
  await expect(path).toHaveValue('/srv/checkout')
  await expect(page.getByTestId('picker-calls')).toHaveText('1')
  await expect(page.getByTestId('operations')).toHaveText('["dev.project.bookmarks"]')
  await dialog.getByRole('button', { name: 'Authorize folder' }).click()
  await expect(dialog.getByRole('list', { name: 'Detected packages' })).toBeVisible()
  // Scanning previews the folder; only Add repository binds it.
  await expect(page.getByTestId('imports')).toHaveText('0')
  await dialog.getByRole('button', { name: 'Add repository', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('imported-ids')).toHaveText(
    '["0d9e4f1a-1111-4000-8000-00000000c10d"]'
  )
})

test('the unified project dialog retains GitHub import and the cloud project identity', async ({
  page,
}) => {
  const dialog = await createProject(page)
  await dialog.getByRole('tab', { name: 'From GitHub' }).click()
  await expect(dialog.getByRole('button', { name: 'Choose folder…' })).toHaveCount(0)
  await dialog.getByRole('searchbox', { name: 'Filter GitHub repositories' }).fill('repository')
  await dialog.getByRole('button', { name: /^fixture\/repository/ }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('clone-bodies')).toHaveText(
    JSON.stringify([
      {
        projectId: '0d9e4f1a-1111-4000-8000-00000000c10d',
        mode: 'managed',
        remote: {
          provider: 'github',
          host: 'github.com',
          ownerPath: 'fixture',
          repository: 'repository',
        },
      },
    ])
  )
  await expect(page.getByTestId('announcement')).toHaveText(
    'Cloned fixture/repository into this project.'
  )
})

test('GitHub import lists organization repositories and imports one under its owner', async ({
  page,
}) => {
  const dialog = await createProject(page)
  await dialog.getByRole('tab', { name: 'From GitHub' }).click()
  const list = dialog.getByRole('list', { name: 'GitHub repositories' })
  // Personal and organization repositories both appear, newest first.
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(list.getByRole('listitem').first()).toContainText('fixture-org/platform')
  await dialog.getByRole('button', { name: /^fixture-org\/platform/ }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('clone-bodies')).toContainText('"ownerPath":"fixture-org"')
  await expect(page.getByTestId('announcement')).toHaveText(
    'Cloned fixture-org/platform into this project.'
  )
})

test('GitHub import explains an account with no repositories instead of a filter miss', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as unknown as { githubRepositories: unknown[] }).githubRepositories = []
  })
  const dialog = await createProject(page)
  await dialog.getByRole('tab', { name: 'From GitHub' }).click()
  await expect(dialog.getByText('No repositories were found for the GitHub account')).toBeVisible()
  await expect(dialog.getByText('No repository matches this filter')).toHaveCount(0)
})

test('cancelling the native picker keeps the typed path and issues no authorization', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as unknown as { cancelPicker: boolean }).cancelPicker = true
  })
  const dialog = await createProject(page)
  const path = dialog.getByRole('textbox', { name: 'Folder path to authorize' })
  await path.fill('/srv/typed')
  await dialog.getByRole('button', { name: 'Choose folder…' }).click()
  await expect(page.getByTestId('picker-calls')).toHaveText('1')
  await expect(path).toHaveValue('/srv/typed')
  await expect(page.getByTestId('operations')).toHaveText('["dev.project.bookmarks"]')
})

test('a project-list refresh preserves an open detailed dialog and its typed draft', async ({
  page,
}) => {
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New project in Fixture workspace' })
  await dialog.getByRole('textbox', { name: 'Project name' }).fill('Draft project')
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click()
  const path = dialog.getByRole('textbox', { name: 'Folder path to authorize' })
  await path.fill('/srv/typed-draft')
  await page.evaluate(() => window.dispatchEvent(new Event('project-list-refresh')))
  await expect(page.getByTestId('known-names')).toHaveText('["Another project"]')
  await expect(path).toHaveValue('/srv/typed-draft')
  await expect(dialog.getByRole('button', { name: 'Choose folder…' })).toBeVisible()
  await expect(page.getByTestId('created-names')).toHaveText('["Draft project"]')
  await expect(page.getByTestId('operations')).toHaveText('["dev.project.bookmarks"]')
})

test('project naming respects the metadata limit before any service call', async ({ page }) => {
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New project in Fixture workspace' })
  const input = dialog.getByRole('textbox', { name: 'Project name' })
  await expect(input).toHaveAttribute('maxlength', '80')
  // Programmatic input can bypass the native HTML length limit. Submission must
  // still retain the naming step, not pretend the workspace service is offline.
  await input.evaluate((element) => {
    const field = element as HTMLInputElement
    field.value = 'x'.repeat(81)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await dialog.locator('form').evaluate((form) => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await expect(dialog.getByRole('alert')).toContainText('80 characters or fewer')
  await expect(page.getByTestId('created-names')).toHaveText('[]')
  await expect(input).toBeVisible()
  await input.fill('x'.repeat(80))
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.getByTestId('created-names')).toHaveText(JSON.stringify(['x'.repeat(80)]))
  await expect(dialog.getByRole('button', { name: 'Skip for now' })).toBeVisible()
})
