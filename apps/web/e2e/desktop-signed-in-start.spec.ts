import { expect, test, type Page } from '@playwright/test'

import { emptyWorkspace, serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

// A computer that kept its sign-in opens its local workspace first and moves to the signed-in one
// behind it. That closes one whole workspace shell and opens another, and nothing else in the suite
// did both with the real shell: on Dec 24 a cleanup in it threw, only in Solid's development build,
// and the window stayed on the local workspace. The page comes from the development server, so
// Solid's own checks are on. The app is the real one; only the shell's bridge and the cloud's
// answers are stand-ins.

const CLOUD_WORKSPACE = {
  ...emptyWorkspace,
  id: '00000000-0000-4000-8000-000000000004',
  name: 'Signed-in workspace',
}

const NEW_WORKSPACE = {
  ...CLOUD_WORKSPACE,
  id: '00000000-0000-4000-8000-000000000006',
  name: 'Second workspace',
}

declare global {
  interface Window {
    signedInStart: {
      /** Answers the refresh of the saved sign-in, as the shell does a moment after the window opens. */
      restoreSignIn(): void
      /** The last workspace the page asked the shell to open. */
      scope(): 'none' | 'local' | 'cloud'
    }
  }
}

/** The desktop shell of a computer with a saved sign-in. Runs in the page, before the app. */
function installShell(cloudWorkspaceId: string) {
  const local = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const session = {
    credential: 'synthetic-fixture-credential-for-the-signed-in-start',
    expiresAt: '2099-01-01T00:00:00.000Z',
    sessionId: '00000000-0000-4000-8000-000000000005',
  }
  const restored = Promise.withResolvers<void>()
  let selected = cloudWorkspaceId
  let opened: 'none' | 'local' | 'cloud' = 'none'
  window.signedInStart = { restoreSignIn: () => restored.resolve(), scope: () => opened }
  window.__adeaDesktop = {
    async invoke(command, args) {
      switch (command) {
        case 'desktop_user_session_load':
          return session
        case 'desktop_user_session_refresh':
          await restored.promise
          return { status: 'authenticated', session }
        case 'desktop_identity_startup_scope':
        case 'desktop_identity_use_device_local':
          opened = 'local'
          return { scope: local, kind: 'device' }
        case 'desktop_identity_select_workspace':
          opened = 'cloud'
          selected = (args as { workspaceId?: string } | undefined)?.workspaceId ?? cloudWorkspaceId
          return { scope: { ...local, workspaceId: selected }, kind: 'device' }
        case 'desktop_identity_scope':
          return opened === 'cloud' ? { ...local, workspaceId: selected } : local
        case 'desktop_identity_workspace_cleanup_pending':
        case 'app_packages_loadable':
          return []
        case 'desktop_auth_take_callback':
        case 'desktop_prompt_link_take':
        case 'desktop_startup_marks':
        case 'desktop_temporary_workspace_load':
        case 'desktop_user_session_save':
        case 'local_content_authorize_workspace':
        case 'terminal_appearance_set':
          return null
        case 'adea_app_version':
          return '0.0.0-fixture'
        case 'system_theme_snapshot':
          return { source: 'none', name: null, appearance: null, palette: null }
        case 'desktop_preferences_snapshot':
          return { revision: '00000000-0000-4000-8000-000000000001', preferences: null }
        default:
          // The rest of the computer (terminals, voice, updates) is not there; the app copes.
          throw new Error('unavailable in this fixture')
      }
    },
    listen: async () => () => undefined,
    devExecute: async () => {
      throw new Error('unavailable in this fixture')
    },
  }
}

async function openSignedInDesktop(page: Page) {
  await page.addInitScript(installShell, CLOUD_WORKSPACE.id)
  await serveEmptyWorkspaceApi(page, {
    workspace: CLOUD_WORKSPACE,
    principal: { displayName: 'Fixture account', temporary: false, userId: 'fixture-user' },
  })
  // The web development server has no cloud origin for a desktop build. Nothing here uses it, but
  // the runtime refuses to start without one.
  await page.route('**/src/lib/desktop-runtime.ts*', async (route) => {
    const response = await route.fetch()
    const source = await response.text()
    const body = source.replace(
      /(function desktopCloudOrigin\(value = )[^)]*\)/,
      '$1location.origin)'
    )
    expect(body).not.toBe(source)
    await route.fulfill({ response, body })
  })
}

test('a saved sign-in moves the open desktop from the local workspace to the signed-in one', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await openSignedInDesktop(page)

  await page.goto('/')
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Home/, { timeout: 60_000 })
  expect(await page.evaluate(() => window.signedInStart.scope())).toBe('local')
  expect(errors).toEqual([])

  await page.evaluate(() => window.signedInStart.restoreSignIn())
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/)
  expect(await page.evaluate(() => window.signedInStart.scope())).toBe('cloud')
  await expect(page.getByRole('heading', { name: 'Signed-in workspace', level: 1 })).toBeVisible()
  expect(errors).toEqual([])
})

// The desktop keeps the workspace list it opened with. A workspace made after that was not in it,
// so each switch to it fell straight back to the one already open.
test('a workspace created in the desktop opens and stays open', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await openSignedInDesktop(page)
  let created = false
  await page.route('**/api/workspaces', (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: created ? [CLOUD_WORKSPACE, NEW_WORKSPACE] : [CLOUD_WORKSPACE] })
    created = true
    return route.fulfill({ json: { workspace: NEW_WORKSPACE } })
  })
  page.setDefaultTimeout(15_000)
  await page.goto('/')
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })

  await workspace.click()
  await page.getByRole('menuitem', { name: 'New workspace' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill(NEW_WORKSPACE.name)
  await dialog.getByRole('button', { name: /^Create/ }).click()
  await expect(workspace).toHaveAccessibleName(/current: Second workspace/)
  await expect(page.getByRole('heading', { name: 'Second workspace', level: 1 })).toBeVisible()
  expect(errors).toEqual([])
})

// Virtual kept the world and the character the window started with: a world chosen in Settings did
// not show until a reload, and one workspace's character followed the person into the next.
test('Virtual follows the chosen world, and a character stays in its workspace', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await openSignedInDesktop(page)
  let scene = 'work'
  await page.route('**/api/workspaces', (route) =>
    route.fulfill({ json: [{ ...CLOUD_WORKSPACE, scene }, NEW_WORKSPACE] })
  )
  await page.route(`**/api/workspaces/${CLOUD_WORKSPACE.id}`, (route) => {
    if (route.request().method() === 'PATCH') scene = route.request().postDataJSON().scene
    return route.fulfill({ json: { workspace: { ...CLOUD_WORKSPACE, scene } } })
  })
  await page.goto('/?character=avatar-id#settings/workspace-general')
  page.setDefaultTimeout(15_000)
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })
  const param = (name: string) => new URL(page.url()).searchParams.get(name)
  await expect.poll(() => param('scene')).toBe('work')

  const world = page.getByRole('group', { name: 'Virtual world' })
  await world.getByText('Home', { exact: true }).click()
  await expect.poll(() => param('scene')).toBe('home')
  expect(param('character')).toBe('avatar-id')
  await page.keyboard.press('Escape')

  await workspace.click()
  await page.getByRole('menuitemradio', { name: 'Second workspace' }).click()
  await expect(workspace).toHaveAccessibleName(/current: Second workspace/)
  await expect.poll(() => param('character')).toBeNull()
  expect(errors).toEqual([])
})

// Adea reloaded on Virtual opens the local workspace there first, Agent Sim included. Closing that
// one threw in a cleanup, so the window stayed on the start screen for good.
test('a saved sign-in opens from Virtual with Agent Sim showing', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await openSignedInDesktop(page)
  await page.addInitScript(() =>
    localStorage.setItem(
      'adea:rail-preferences:v1',
      JSON.stringify({ version: 1, order: ['virtual', 'agent', 'dev', 'kanban'], hidden: [] })
    )
  )
  await page.route('**/sim/config', (route) =>
    route.fulfill({ json: { frameOrigin: 'https://sim.example', allowLoopbackHttp: false } })
  )
  await page.goto('/?view=virtual')
  page.setDefaultTimeout(15_000)
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Home/, { timeout: 60_000 })
  await expect(page.locator('[data-agent-sim-hosted]')).toBeAttached()

  await page.evaluate(() => window.signedInStart.restoreSignIn())
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/)
  await expect(page.locator('[data-agent-sim-hosted]')).toBeAttached()
  expect(errors).toEqual([])
})
