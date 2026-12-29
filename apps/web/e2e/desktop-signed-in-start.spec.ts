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
      /** Another window refreshed the sign-in: the store holds this credential from now on. */
      rotate(credential: string): void
      /** Adea ends the sign-in: the next refresh is refused. */
      end(): void
    }
  }
}

/** The desktop shell of a computer with a saved sign-in. Runs in the page, before the app. */
function installShell({
  cloudWorkspaceId,
  startsOnAccount,
}: {
  cloudWorkspaceId: string
  startsOnAccount: boolean
}) {
  const local = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  let session = {
    credential: 'synthetic-fixture-credential-for-the-signed-in-start',
    expiresAt: '2099-01-01T00:00:00.000Z',
    sessionId: '00000000-0000-4000-8000-000000000005',
  }
  const restored = Promise.withResolvers<void>()
  let selected = cloudWorkspaceId
  let opened: 'none' | 'local' | 'cloud' = startsOnAccount ? 'cloud' : 'none'
  let ended = false
  window.signedInStart = {
    restoreSignIn: () => restored.resolve(),
    scope: () => opened,
    rotate: (credential) => void (session = { ...session, credential }),
    end: () => void (ended = true),
  }
  window.__adeaDesktop = {
    async invoke(command, args) {
      switch (command) {
        case 'desktop_user_session_load':
          return session
        case 'desktop_user_session_refresh':
          await restored.promise
          if (ended) return { status: 'refused', reason: 'revoked' }
          return { status: 'authenticated', session }
        case 'desktop_identity_startup_scope':
          // The shell's scope as it stands: opening the window again never moves it off a workspace.
          if (opened === 'cloud')
            return { scope: { ...local, workspaceId: selected }, kind: 'device' }
          opened = 'local'
          return { scope: local, kind: 'device' }
        case 'desktop_identity_use_device_local':
          opened = 'local'
          return { scope: local, kind: 'guest' }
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
        case 'desktop_user_session_clear':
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

/** `startsOnAccount`: the shell still holds the workspace the account had open last time. */
async function openSignedInDesktop(page: Page, { startsOnAccount = false } = {}) {
  await page.addInitScript(installShell, {
    cloudWorkspaceId: CLOUD_WORKSPACE.id,
    startsOnAccount,
  })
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

// The window kept its first list, so an archived workspace stayed open: no name in the switcher,
// and every read of it refused.
test('archiving the open workspace in the desktop goes back to Home', async ({ page }) => {
  const home = { ...CLOUD_WORKSPACE, isPersonal: true }
  const second = { ...NEW_WORKSPACE, isPersonal: false, canArchive: true }
  let workspaces: unknown[] = [home, second]
  await openSignedInDesktop(page)
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      json: {
        activeWorkspace: home,
        principal: { displayName: 'Fixture account', temporary: false, userId: 'fixture-user' },
        workspaces,
      },
    })
  )
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: workspaces }))
  await page.route(`**/api/v1/workspaces/${second.id}/members`, (route) =>
    route.fulfill({ json: { members: [{ userId: 'fixture-user', role: 'owner' }] } })
  )
  await page.route(`**/api/workspaces/${second.id}/archive`, (route) => {
    workspaces = [home]
    return route.fulfill({ json: { archived: true, workspaceId: second.id } })
  })
  await page.goto('/')
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })
  await workspace.click()
  await page.getByRole('menuitemradio', { name: /Second workspace/ }).click()
  await expect(workspace).toHaveAccessibleName(/current: Second workspace/)

  await workspace.click()
  await page.getByRole('menuitem', { name: 'Workspace settings…' }).click()
  const archive = page.getByRole('button', { name: 'Archive workspace', exact: true })
  await archive.click()
  await expect(page.getByText('Archive Second workspace?')).toBeVisible()
  await archive.click()
  await expect(page.locator('[data-slot="workspace-switcher"]')).toContainText(
    'Signed-in workspace'
  )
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

/** Adea from now on: it accepts one desktop credential, or none. Counts what it refused. */
async function acceptOnly(page: Page, credential?: string) {
  const refused: string[] = []
  await page.route('**/api/**', (route) => {
    const sent = route.request().headers().authorization
    if (!sent?.startsWith('Desktop ') || sent === `Desktop ${credential}`) return route.fallback()
    refused.push(new URL(route.request().url()).pathname)
    return route.fulfill({
      status: 401,
      json: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
    })
  })
  return refused
}

// The start keeps the workspace the shell held, so an ended sign-in left the window on the account's.
test('a sign-in refused at the start opens Home on this computer', async ({ page }) => {
  await openSignedInDesktop(page, { startsOnAccount: true })
  await page.goto('/')
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toBeVisible({ timeout: 60_000 })
  expect(await page.evaluate(() => window.signedInStart.scope())).toBe('cloud')

  await page.evaluate(() => {
    window.signedInStart.end()
    window.signedInStart.restoreSignIn()
  })
  await expect.poll(() => page.evaluate(() => window.signedInStart.scope())).toBe('local')
  await expect(workspace).toHaveAccessibleName(/current: Home/)
})

test('a sign-in ended while the app is open is said, and the workspace stays', async ({ page }) => {
  await openSignedInDesktop(page)
  await page.goto('/')
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })
  const refused = await acceptOnly(page)
  await page.evaluate(() => window.signedInStart.end())

  await expect.poll(() => refused.length, { timeout: 60_000 }).toBeGreaterThan(0)
  const notice = page.getByText(
    'Signed out: this sign-in was ended on another device or the website.'
  )
  await expect(notice).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true }).first()).toBeVisible()
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/)
})

test('a sign-in refreshed for another window keeps this one working', async ({ page }) => {
  await openSignedInDesktop(page)
  await page.goto('/')
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })
  const next = 'synthetic-fixture-credential-after-another-window'
  const refused = await acceptOnly(page, next)
  await page.evaluate((credential) => window.signedInStart.rotate(credential), next)

  const accepted = page.waitForResponse(
    async (response) =>
      response.ok() && (await response.request().allHeaders()).authorization === `Desktop ${next}`,
    { timeout: 60_000 }
  )
  await accepted
  expect(refused.length).toBeGreaterThan(0)
  await expect(page.getByText(/^Signed out/)).toHaveCount(0)
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/)
})

test("signing out returns to this computer's own Home and keeps none of the account's state", async ({
  page,
}) => {
  await openSignedInDesktop(page)
  await page.route('**/api/auth/desktop/logout', (route) => route.fulfill({ status: 204 }))
  await page.goto('/')
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })
  expect(await page.evaluate(() => window.signedInStart.scope())).toBe('cloud')
  const accountRecords = () =>
    page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('fixture-user')))
  await expect.poll(async () => (await accountRecords()).length).toBeGreaterThan(0)

  await page.evaluate(() => {
    window.location.hash = '#settings/account'
  })
  const signOut = page.getByRole('button', { name: 'Sign out' }).first()
  const warning = page.getByRole('alertdialog', { name: 'Sign out?' })
  await signOut.click()
  await warning.getByRole('button', { name: 'Cancel' }).click()
  await expect(warning).toHaveCount(0)
  expect(await page.evaluate(() => window.signedInStart.scope())).toBe('cloud')
  await signOut.click()
  await warning.getByRole('button', { name: 'Sign out' }).click()
  await expect(workspace).toHaveAccessibleName(/current: Home/)
  expect(await page.evaluate(() => window.signedInStart.scope())).toBe('local')
  // The views closed by signing out save what they held as they close; none of it may stay.
  expect(await accountRecords()).toEqual([])
})

// The desktop checks a workspace with the cloud before it opens it. A second choice made meanwhile
// was dropped.
test('the workspace picked last opens while an earlier one is still being authorised', async ({
  page,
}) => {
  const slow = { ...NEW_WORKSPACE, name: 'Slow workspace' }
  const last = { ...NEW_WORKSPACE, id: '00000000-0000-4000-8000-000000000007', name: 'Last one' }
  const workspaces = [CLOUD_WORKSPACE, slow, last]
  await openSignedInDesktop(page)
  await page.addInitScript((slowId) => {
    const shell = window.__adeaDesktop!
    const invoke = shell.invoke.bind(shell)
    const released = Promise.withResolvers<void>()
    Object.assign(window, { releaseSlowWorkspace: () => released.resolve() })
    shell.invoke = async (command, args) => {
      const target = (args as { workspaceId?: string } | undefined)?.workspaceId
      if (command === 'desktop_identity_select_workspace' && target === slowId)
        await released.promise
      return invoke(command, args)
    }
  }, slow.id)
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      json: {
        activeWorkspace: CLOUD_WORKSPACE,
        principal: { displayName: 'Fixture account', temporary: false, userId: 'fixture-user' },
        workspaces,
      },
    })
  )
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: workspaces }))
  await page.goto('/')
  await page.evaluate(() => window.signedInStart.restoreSignIn())
  const workspace = page.getByRole('button', { name: /^Switch workspace, current:/ })
  await expect(workspace).toHaveAccessibleName(/current: Signed-in workspace/, { timeout: 60_000 })
  await workspace.click()
  await page.getByRole('menuitemradio', { name: /Slow workspace/ }).click()
  await expect(page.getByRole('status', { name: 'Switching workspace' })).toBeVisible()
  await workspace.click()
  await page.getByRole('menuitemradio', { name: /Last one/ }).click()
  await expect(workspace).toHaveAccessibleName(/current: Last one/)
  await page.evaluate(() =>
    (window as unknown as { releaseSlowWorkspace(): void }).releaseSlowWorkspace()
  )
  await expect(workspace).toHaveAccessibleName(/current: Last one/)
})

// The sentence was only on the start surface, which an open workspace hides: Sign in did nothing.
test('a sign-in that cannot start says so over the open workspace', async ({ page }) => {
  await openSignedInDesktop(page)
  await page.goto('/#settings/account')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click({ timeout: 60_000 })
  await expect(
    page.getByText('Couldn’t open sign-in. Nothing changed.', { exact: true }).last()
  ).toBeVisible()
})
