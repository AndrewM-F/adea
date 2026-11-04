import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'
import { expect, test, type Page } from '@playwright/test'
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
  // The fixture's "Runtime contracts" session runs in Example project's
  // checkout, so selecting that leaf selects it.
  const runtimeSession = page.getByRole('treeitem', { name: 'main', exact: true })
  try {
    await expect(runtimeSession).toBeVisible()
  } catch (error) {
    throw new Error(
      `Production navigation failed to mount: ${pageErrors.join('\n') || 'no pageerror'}`,
      { cause: error }
    )
  }
  const notifications = page.getByRole('button', { name: 'Notifications', exact: true })
  await expect(notifications).toBeDisabled()
  await expect(notifications).toHaveAttribute(
    'aria-description',
    'Notifications are not available yet.'
  )
  await notifications.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Notifications are not available yet.')
  await notifications.focus()
  await notifications.press('Enter')
  await notifications.press('Space')
  const notificationBounds = await notifications.boundingBox()
  expect(notificationBounds).not.toBeNull()
  if (!notificationBounds) throw new Error('Notifications button has no visible bounds')
  await page.mouse.click(
    notificationBounds.x + notificationBounds.width / 2,
    notificationBounds.y + notificationBounds.height / 2
  )
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0)
  await expect
    .poll(async () => (await calls()).at(-1))
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'fixture-shell' })

  await runtimeSession.click()
  await expect
    .poll(async () => (await calls()).at(-1))
    .toEqual({ command: 'desktop_chat_presentation', sessionId: 'fixture-runtime' })

  await page.evaluate(() => window.workspaceNavigationPresentationHarness.showAgent())
  await expect
    .poll(async () => (await calls()).at(-1))
    .toEqual({ command: 'desktop_chat_presentation', sessionId: null })

  // The only other bridge traffic is the reads of the default editor and terminal at mount, which the
  // worktree menu's "Open in <editor>" and "Open in <terminal>" need; they carry no session.
  const recorded = (await calls()).filter(
    (call) => call.command !== 'default_editor_get' && call.command !== 'default_terminal_get'
  )
  expect(recorded.every((call) => call.command === 'desktop_chat_presentation')).toBe(true)
  expect(
    recorded.every((call) => Object.keys(call).toSorted().join(',') === 'command,sessionId')
  ).toBe(true)
  expect(pageErrors).toEqual([])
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

test('Agent view puts Threads in the right sidebar instead of the developer utilities', async ({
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
  const threads = page.getByRole('complementary', { name: 'Threads' })
  await expect(threads).toBeVisible()
  await expect(page.getByLabel('Shared developer utilities')).toHaveCount(0)
  await expect(threads.getByText('Open a conversation to see its threads.')).toBeVisible()

  await threads.getByRole('button', { name: 'Collapse threads', exact: true }).click()
  await expect(threads).toHaveCount(0)
  const opener = page.getByRole('button', { name: 'Expand threads', exact: true })
  await expect(opener).toBeFocused()
  await opener.click()
  await expect(threads).toBeVisible()
})

/** Mounts the production navigation on a bare `/?view=dev` entry: no fixture
 *  projects and nothing seeded in the store, so the Dev view runs its host
 *  wiring. `noDesktop` boots without the shell bridge (a plain web host). */
const mountProductionDev = async (page: Page, options?: { noDesktop?: boolean }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message))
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
  return { report, pageErrors }
}

/** The workspace header's "New project": names the cloud project, then lands
 *  on the repository step whose authorize pane offers the path input. */
const openNewProjectDialog = async (page: Page) => {
  await page.getByRole('button', { name: 'Add project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New project in Workspace' })
  await dialog.getByRole('textbox', { name: 'Project name' }).fill('Cloud project')
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click()
  return dialog
}

test('the Dev add surface fills its path from the desktop host folder picker', async ({ page }) => {
  const { report, pageErrors } = await mountProductionDev(page)
  const dialog = await openNewProjectDialog(page)

  const pathInput = dialog.getByRole('textbox', { name: 'Folder path to authorize' })
  await expect(pathInput).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Choose folder…' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Choose folder…' }).click()
  // The shell's picker answers through the bridge and the picked folder lands
  // in the typed input the authorize step still gates.
  await expect(pathInput).toHaveValue('/srv/checkout')
  expect((await report()).calls.some((call) => call.command === 'desktop_folder_pick')).toBe(true)
  expect(pageErrors).toEqual([])
})

test('a project is added on this Mac when the workspace service cannot create it', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as unknown as { harnessCreateProjectFails?: boolean }).harnessCreateProjectFails = true
  })
  const { pageErrors } = await mountProductionDev(page)
  const dialog = await openNewProjectDialog(page)

  // The failed create no longer ends on an error: the dialog goes to the local folder step.
  await expect(dialog.getByText('could not be created')).toHaveCount(0)
  await expect(dialog.getByRole('textbox', { name: 'Folder path to authorize' })).toBeVisible()
  await expect(dialog.getByText('added on this Mac')).toBeVisible()
  expect(pageErrors).toEqual([])
})

test('a web host keeps the typed path input as the only way into the add surface', async ({
  page,
}) => {
  const { report, pageErrors } = await mountProductionDev(page, { noDesktop: true })
  const dialog = await openNewProjectDialog(page)

  await expect(dialog.getByRole('textbox', { name: 'Folder path to authorize' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Choose folder…' })).toHaveCount(0)
  expect((await report()).calls).toEqual([])
  expect(pageErrors).toEqual([])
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
  await expect(page.getByText('Source control needs the Adea desktop runtime')).toHaveCount(0)
  await expect(page.locator('.dev-scm').first()).toBeVisible()
  await expect(page.locator('[aria-label^="Notifications ("]')).toHaveCount(1)
})

// This suite exercises explicitly enabled optional views in an existing profile.
test.beforeEach(async ({ page }) => {
  await retainOptionalWorkspaceViews(page)
})
