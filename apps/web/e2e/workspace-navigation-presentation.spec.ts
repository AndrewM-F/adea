import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'
import { expect, test } from './support/fixtures'
import type { Page } from '@playwright/test'
import { resolve } from 'node:path'

const path = '/__workspace-navigation-presentation-harness'

test('production WorkspaceNavigation reports its resolved Dev selection and clears on view change', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message))
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  // The module graph loads asynchronously; wait for the harness global.
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))

  const report = () => page.evaluate(() => window.workspaceNavigationPresentationHarness.report())
  const calls = async () => (await report()).calls
  // The open conversation is told apart in its own call, so its notifications stay quiet.
  const lastSession = async () =>
    (await calls()).findLast((call) => call.command !== 'desktop_conversation_presentation')
  // The fixture's "Runtime contracts" session runs in Example project's
  // checkout, so selecting that leaf selects it.
  const runtimeSession = page.getByRole('treeitem', {
    name: 'Local on This computer · main main',
    exact: true,
  })
  try {
    await expect(runtimeSession).toBeVisible()
  } catch (error) {
    // Keep Playwright's assertion type in JUnit; wrapper errors otherwise hide
    // the failed assertion from the qualification diagnostics.
    await test.info().attach('navigation mount page errors', {
      body: pageErrors.join('\n') || 'no pageerror',
      contentType: 'text/plain',
    })
    throw error
  }
  // The bell opens the notifications sheet (Home's Needs you) and closes it again; it never opens
  // Settings.
  const notifications = page.getByRole('button', { name: /^Notifications(,|$)/ })
  await expect(notifications).toBeEnabled()
  await notifications.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Open notifications')
  await notifications.click()
  const sheet = page.getByRole('dialog', { name: 'Notifications', exact: true })
  await expect(sheet).toBeVisible()
  await sheet.getByRole('button', { name: 'Close notifications', exact: true }).click()
  await expect(sheet).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0)
  await expect
    .poll(lastSession)
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'fixture-shell' })

  await runtimeSession.click()
  await expect
    .poll(lastSession)
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'fixture-runtime' })

  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showAgent())
  await expect.poll(lastSession).toEqual({ command: 'desktop_chat_presentation', sessionId: null })

  // The only other bridge traffic is the reads of the default editor and terminal at mount, which the
  // worktree menu's "Open in <editor>" and "Open in <terminal>" need; they carry no session.
  const others = ['default_editor_get', 'default_terminal_get', 'desktop_conversation_presentation']
  const recorded = (await calls()).filter((call) => !others.includes(call.command))
  expect(recorded.every((call) => call.command === 'desktop_chat_presentation')).toBe(true)
  expect(
    recorded.every((call) => Object.keys(call).toSorted().join(',') === 'command,sessionId')
  ).toBe(true)
})

test('WorkspaceNavigation releases the shared utility identity in Agent and Virtual view', async ({
  page,
}) => {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  // The module graph loads asynchronously; wait for the harness global.
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))
  const report = () => page.evaluate(() => window.workspaceNavigationPresentationHarness.report())

  await expect.poll(async () => (await report()).utility.view).toBe('dev')
  expect((await report()).utility.runtimeSessionId).toBeUndefined()
  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showAgent())
  await expect.poll(async () => (await report()).utility.view).toBe('workspace')
  expect((await report()).utility.runtimeSessionId).toBeUndefined()

  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showVirtual())
  await expect.poll(async () => (await report()).utility.view).toBe('workspace')
  expect((await report()).utility.runtimeSessionId).toBeUndefined()
})

test('the top bar draws only the sidebar toggles the open view composes', async ({ page }) => {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))
  await expect(
    page.getByRole('treeitem', { name: 'Local on This computer · main main', exact: true })
  ).toBeVisible()

  const sidebarToggle = page.getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
  const utilityToggle = page.getByRole('button', { name: /^(Expand|Collapse) utility sidebar$/ })
  const divider = page.locator('[data-topbar-sidebar-divider]')
  // Dev composes both sidebars, so both toggles and the trailing divider show.
  await expect(sidebarToggle).toHaveCount(1)
  await expect(utilityToggle).toHaveCount(1)
  await expect(divider).toHaveCount(1)

  // The App Library is a full-width page: no sidebar, so no toggle on either side.
  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'App Library', exact: true })
    .click()
  await expect(page.getByRole('searchbox', { name: 'Search apps' })).toBeVisible()
  await expect(sidebarToggle).toHaveCount(0)
  await expect(utilityToggle).toHaveCount(0)
  await expect(divider).toHaveCount(0)

  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'Dev view', exact: true })
    .click()
  await expect(sidebarToggle).toHaveCount(1)
  await expect(divider).toHaveCount(1)
})

test('Agent view puts Tasks in the right sidebar instead of the developer utilities', async ({
  page,
}) => {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))

  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showAgent())
  const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
  await expect(tasksPanel).toBeVisible()
  await expect(page.getByLabel('Shared developer utilities')).toHaveCount(0)
  await expect(tasksPanel.getByText('Open a workspace to see its tasks.')).toBeVisible()

  await page.getByRole('button', { name: 'Collapse tasks', exact: true }).click()
  await expect(tasksPanel).toHaveCount(0)
  const opener = page.getByRole('button', { name: 'Expand tasks', exact: true })
  await expect(opener).toBeFocused()
  await opener.click()
  await expect(tasksPanel).toBeVisible()
})

test('an accent and name saved in Settings are used without a restart', async ({ page }) => {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  await page.evaluate(() => {
    Object.assign(window, {
      __harnessInitialEntry: '/?view=agent&scene=home',
      workspaceNavigationHosted: true,
    })
  })
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))
  const accent = () => page.evaluate(() => document.body.style.getPropertyValue('--primary'))
  await expect.poll(accent).toBe('')
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.getByRole('tab', { name: 'General', exact: true }).click()
  await settings.getByRole('radio', { name: 'Violet' }).press('Space')
  await expect.poll(accent).not.toBe('')
  const name = settings.getByRole('textbox', { name: 'Workspace name' })
  await name.fill('Renamed workspace')
  await name.press('Enter')
  await settings.getByRole('tab', { name: 'Machines', exact: true }).click()
  await expect(settings.getByText('The machines Renamed workspace uses.')).toBeVisible()
})

/** Mounts the production navigation on a bare `/?view=dev` entry: no fixture
 *  projects and nothing seeded in the store, so the Dev view runs its host
 *  wiring. `noDesktop` boots without the shell bridge (a plain web host). */
const mountProductionDev = async (page: Page, options?: { noDesktop?: boolean }) => {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  await page.evaluate((noDesktop) => {
    const harness = window as unknown as {
      __harnessInitialEntry?: string
      __harnessNoDesktop?: boolean
    }
    harness.__harnessInitialEntry = '/?view=dev'
    if (noDesktop) harness.__harnessNoDesktop = true
  }, Boolean(options?.noDesktop))
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  // The module graph loads asynchronously; wait for the harness global.
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))
  const report = () => page.evaluate(() => window.workspaceNavigationPresentationHarness.report())
  return { report }
}

/** The workspace header's "Add project" opens the project picker (T3 Code's add-project palette). */
const openProjectPicker = async (page: Page) => {
  await page.getByRole('button', { name: 'Add project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add project' })
  await expect(dialog).toBeVisible()
  return dialog
}

test('the project picker adds the folder the desktop host picks, named after it', async ({
  page,
}) => {
  const { report } = await mountProductionDev(page)
  const dialog = await openProjectPicker(page)
  await dialog.getByRole('button', { name: /^Open (in Finder|folder…)$/ }).click()
  // The shell's picker answers through the bridge; the picked folder still goes through
  // dev.project.authorizeRoot before it is imported under the new project's id.
  await expect(dialog).toHaveCount(0)
  const { calls, devCommands } = await report()
  expect(calls.some((call) => call.command === 'desktop_folder_pick')).toBe(true)
  const authorize = devCommands.find((command) => command.operation === 'dev.project.authorizeRoot')
  expect(authorize?.body).toEqual({ absolutePath: '/srv/checkout' })
  const imported = devCommands.find((command) => command.operation === 'dev.project.import')
  expect(imported?.body.rootBookmarkId).toBe('bookmark:/srv/checkout')
})

test('a project is added on this Mac when the workspace service cannot create it', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as unknown as { harnessCreateProjectFails?: boolean }).harnessCreateProjectFails = true
  })
  const { report } = await mountProductionDev(page)
  const dialog = await openProjectPicker(page)
  const input = dialog.getByRole('combobox').first()
  await input.fill('~/checkout/')
  await input.press('Enter')
  await expect(dialog).toHaveCount(0)
  const imported = (await report()).devCommands.find(
    (command) => command.operation === 'dev.project.import'
  )
  expect(imported?.body.rootBookmarkId).toBe('bookmark:/srv/checkout')
})

test('a web host browses by typed path and offers no native folder panel', async ({ page }) => {
  const { report } = await mountProductionDev(page, { noDesktop: true })
  const dialog = await openProjectPicker(page)

  await expect(dialog.getByRole('button', { name: /^Open (in Finder|folder…)$/ })).toHaveCount(0)
  await dialog.getByRole('option', { name: /^Local folder/ }).click()
  await expect(dialog.getByRole('option', { name: /^checkout/ })).toBeVisible()
  expect((await report()).calls).toEqual([])
})

test('the embedded source-control app sends its notices to the frame stack, not a second one', async ({
  page,
}) => {
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><div id="harness-root"></div></body></html>',
    })
  )
  // Source Control is off by default and opens from the App Library; the person has enabled it, so the
  // rail preference is seeded before the harness loads.
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'adea:rail-preferences:v1',
      JSON.stringify({
        version: 1,
        order: ['virtual', 'agent', 'dev', 'source-control'],
        hidden: [],
      })
    )
  })
  await page.goto(path)
  const app = resolve(
    process.cwd(),
    'apps/web/e2e/helpers/workspace-navigation-presentation-harness-app.tsx'
  )
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + app}'` })
  await page.waitForFunction(() => Boolean(window.workspaceNavigationPresentationHarness))

  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showSourceControl())
  // The fixture's runtime is ready, so the embedded app is connected: its stack would mount here if it
  // had one of its own. The frame's default stack is the only notification region on the page.
  await expect(page.getByText('Source control needs ADEA Desktop')).toHaveCount(0)
  await expect(page.locator('.dev-scm').first()).toBeVisible()
  // Every stack is in the page from mount; it is named (and a landmark) only while it holds a toast.
  await expect(page.locator('[data-slot="toast-region"]')).toHaveCount(1)
})

// This suite exercises explicitly enabled optional views in an existing profile.
test.beforeEach(async ({ page }) => {
  await retainOptionalWorkspaceViews(page)
})
