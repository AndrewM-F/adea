import { expect, test, type Page } from '@playwright/test'

import { emptyWorkspace, serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

// The window's half of a browser sign-in (docs/specs/desktop-auth.md, "The callback"), with the app
// itself and a stand-in for the shell and the cloud: Sign in in Settings, a callback that arrives
// at an awkward moment, and what the person sees after it.

const CLOUD_WORKSPACE = {
  ...emptyWorkspace,
  id: '00000000-0000-4000-8000-000000000004',
  name: 'Signed-in workspace',
}

type ShellOptions = Readonly<{
  cloudWorkspaceId: string
  /** The credential store refuses every write, as a Linux computer with no keyring does. */
  vaultUnavailable?: boolean
  /** The program that opens the browser keeps running until `handoff.browserExits()`. */
  browserStaysOpen?: boolean
  /** A denied callback is already waiting when the window opens (the callback started the app). */
  deniedAtStart?: boolean
}>

declare global {
  interface Window {
    handoff: {
      /** The sign-in pages the shell was asked to open. */
      opened: string[]
      /** The browser hands back the callback for the last sign-in, as the shell queues it. */
      callback(): void
      /** The shell announces an event to the page. */
      emit(event: string, payload: unknown): void
      browserExits(): void
    }
  }
}

/** The desktop shell of a computer that is not signed in. Runs in the page, before the app. */
function installShell(options: ShellOptions) {
  const local = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>()
  const browser = Promise.withResolvers<void>()
  let scope = local
  let queued: string | null = null
  let attempt: Record<string, unknown> | null = null
  if (options.deniedAtStart) {
    const nonce = 'n'.repeat(43)
    const state = 's'.repeat(43)
    attempt = {
      codeChallenge: 'c'.repeat(43),
      codeVerifier: 'v'.repeat(64),
      expiresAt: Date.now() + 60_000,
      nonce,
      redirectUri: 'adea://auth/callback',
      state,
      used: false,
    }
    queued = `adea://auth/callback?error=early_access&nonce=${nonce}&state=${state}`
  }
  const emit = (event: string, payload: unknown) => {
    for (const handler of listeners.get(event) ?? []) handler({ payload })
  }
  window.handoff = {
    opened: [],
    emit,
    callback() {
      const url = new URL('adea://auth/callback')
      url.searchParams.set('code', 'c'.repeat(43))
      url.searchParams.set('nonce', String(attempt?.nonce))
      url.searchParams.set('state', String(attempt?.state))
      queued = url.toString()
      emit('desktop-auth-callback-ready', null)
    },
    browserExits: () => browser.resolve(),
  }
  window.__adeaDesktop = {
    async invoke(command, args) {
      switch (command) {
        case 'desktop_auth_attempt_save':
          if (options.vaultUnavailable)
            throw new Error('credential store unavailable (unavailable_executable)')
          attempt = (args as { attempt: Record<string, unknown> }).attempt
          return null
        case 'desktop_auth_attempt_load':
          return attempt
        case 'desktop_auth_attempt_clear':
          if (options.vaultUnavailable)
            throw new Error('credential store unavailable (unavailable_executable)')
          attempt = null
          return null
        case 'desktop_auth_start':
          window.handoff.opened.push((args as { authorizationUrl: string }).authorizationUrl)
          if (options.browserStaysOpen) await browser.promise
          return null
        case 'desktop_auth_take_callback': {
          const taken = queued
          queued = null
          return taken
        }
        case 'desktop_identity_startup_scope':
        case 'desktop_identity_use_device_local':
          // The shell's own workspace is `guest`; `device` is one an account had open.
          scope = local
          return { scope, kind: 'guest' }
        case 'desktop_identity_select_workspace':
          scope = { ...local, workspaceId: options.cloudWorkspaceId }
          return { scope, kind: 'device' }
        case 'desktop_identity_scope':
          return scope
        case 'desktop_identity_workspace_cleanup_pending':
        case 'app_packages_loadable':
          return []
        case 'desktop_auth_note_failure':
        case 'desktop_prompt_link_take':
        case 'desktop_startup_marks':
        case 'desktop_temporary_workspace_load':
        case 'desktop_user_session_load':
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
    listen: async (event, handler) => {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(handler)
      listeners.set(event, handlers)
      return () => void handlers.delete(handler)
    },
    devExecute: async () => {
      throw new Error('unavailable in this fixture')
    },
  }
}

async function openSignedOutDesktop(
  page: Page,
  options: Omit<ShellOptions, 'cloudWorkspaceId'> = {}
) {
  await page.addInitScript(installShell, { ...options, cloudWorkspaceId: CLOUD_WORKSPACE.id })
  await serveEmptyWorkspaceApi(page, {
    workspace: CLOUD_WORKSPACE,
    principal: { displayName: 'Fixture account', temporary: false, userId: 'fixture-user' },
  })
  await page.route('**/api/auth/desktop/exchange', (route) =>
    route.fulfill({
      json: {
        credential: 'synthetic-fixture-credential-for-the-sign-in-handoff',
        expiresAt: '2099-01-01T00:00:00.000Z',
        sessionId: '00000000-0000-4000-8000-000000000005',
      },
    })
  )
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
  await page.goto('/')
}

const workspace = (page: Page) => page.getByRole('button', { name: /^Switch workspace, current:/ })
const usedLink = (page: Page) => page.getByText('This sign-in link was already used.')

/** Presses Sign in in Settings › Account. */
async function signIn(page: Page) {
  await expect(workspace(page)).toHaveAccessibleName(/current: Home/, { timeout: 60_000 })
  await page.evaluate(() => {
    window.location.hash = '#settings/account'
  })
  await page.getByRole('dialog').getByRole('button', { name: 'Sign in', exact: true }).click()
}

const openedPages = (page: Page) => page.evaluate(() => window.handoff.opened.length)

test('Sign in says so when this computer cannot keep the sign-in', async ({ page }) => {
  await openSignedOutDesktop(page, { vaultUnavailable: true })
  await signIn(page)
  await expect(
    page.getByText('ADEA couldn’t use your system keyring to sign in.').first()
  ).toBeVisible()
  expect(await openedPages(page)).toBe(0)
})

test('pressing Open ADEA twice in the browser still signs in', async ({ page }) => {
  await openSignedOutDesktop(page)
  await signIn(page)
  await expect.poll(() => openedPages(page)).toBe(1)
  await page.evaluate(() => {
    window.handoff.callback()
    window.handoff.emit('desktop-auth-callback-refused', { reason: 'replay' })
  })
  await expect(workspace(page)).toHaveAccessibleName(/current: Signed-in workspace/)

  // And once more later, to get back to ADEA from the browser's tab: in this run of the shell, and
  // after a restart that forgot which links it took.
  await page.evaluate(() => {
    window.handoff.emit('desktop-auth-callback-refused', { reason: 'replay' })
    window.handoff.emit('desktop-auth-callback-refused', { reason: 'no-pending-attempt' })
  })
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  )
  await expect(usedLink(page)).toHaveCount(0)
})

test('an old sign-in link opened again leaves a waiting sign-in alone', async ({ page }) => {
  await openSignedOutDesktop(page)
  await signIn(page)
  await expect.poll(() => openedPages(page)).toBe(1)
  await page.evaluate(() =>
    window.handoff.emit('desktop-auth-callback-refused', { reason: 'replay' })
  )
  await page.evaluate(() => window.handoff.callback())
  await expect(workspace(page)).toHaveAccessibleName(/current: Signed-in workspace/)
  await expect(usedLink(page)).toHaveCount(0)
})

test('a sign-in that finishes before the browser opener exits is not waited for again', async ({
  page,
}) => {
  await page.clock.install()
  await openSignedOutDesktop(page, { browserStaysOpen: true })
  await signIn(page)
  await expect.poll(() => openedPages(page)).toBe(1)
  await page.evaluate(() => window.handoff.callback())
  await expect(workspace(page)).toHaveAccessibleName(/current: Signed-in workspace/)
  await page.evaluate(() => window.handoff.browserExits())
  await page.clock.fastForward('06:00')
  await expect(page.getByText('Sign-in didn’t finish in time.')).toHaveCount(0)
  await expect(workspace(page)).toHaveAccessibleName(/current: Signed-in workspace/)
})

test('a refused sign-in that started ADEA still opens the workspace on this computer', async ({
  page,
}) => {
  await openSignedOutDesktop(page, { deniedAtStart: true })
  await expect(page.getByText('ADEA is in early access.').first()).toBeVisible({ timeout: 60_000 })
  await expect(workspace(page)).toHaveAccessibleName(/current: Home/)
})
