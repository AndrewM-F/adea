import { expect, test } from '@playwright/test'

import {
  headlessKeyringAvailable,
  headlessShellUnavailable,
  startHeadlessShell,
  type HeadlessKeyring,
  type HeadlessShell,
} from './helpers/headless-shell'
import { expectInsideWindow } from './helpers/window-fit'

// The real shell on a Linux computer whose keyring cannot be used. Adea keeps its keys only in the
// system keyring, so it stops, and the Dev view must say in plain words which piece is missing and
// how to fix it, readable at every window size and without an account. Each variant is a real
// boot: a keyring program nobody unlocked, a session bus with no keyring program, no session bus.
test.skip(
  process.env.ADEA_REAL_RUNTIME !== '1',
  'set ADEA_REAL_RUNTIME=1 to run the real-runtime lane'
)
test.skip(!headlessKeyringAvailable(), 'needs dbus-run-session and gnome-keyring-daemon (Linux)')

const WINDOWS = [
  { name: 'narrow', width: 768, height: 1024 },
  { name: 'compact', width: 1280, height: 720 },
  { name: 'comfortable', width: 1512, height: 900 },
] as const

const VARIANTS: ReadonlyArray<{
  keyring: HeadlessKeyring
  problem: string
  missing: RegExp
  fix: RegExp
}> = [
  {
    keyring: 'locked',
    problem: 'keyring_locked',
    missing: /Your keyring is locked/,
    fix: /Unlock it, or create a default keyring/,
  },
  {
    keyring: 'no_service',
    problem: 'no_secret_service',
    missing: /No keyring program is running/,
    fix: /Install and start one that provides the Secret Service/,
  },
  {
    keyring: 'no_bus',
    problem: 'no_session_bus',
    missing: /There is no desktop session/,
    fix: /Start Adea from your desktop session/,
  },
]

let port = 5100
for (const variant of VARIANTS) {
  for (const window of WINDOWS) {
    test.describe(`${variant.keyring} keyring at a ${window.name} window`, () => {
      test.use({ viewport: { width: window.width, height: window.height } })
      let shell: HeadlessShell
      test.beforeEach(async () => {
        const missing = headlessShellUnavailable()
        if (missing) throw new Error(`the real-runtime lane cannot start: ${missing}`)
        port += 1
        shell = await startHeadlessShell(port, { keyring: variant.keyring })
      })
      test.afterEach(async () => {
        await shell?.stop()
      })

      test('the Dev view names the missing piece and how to fix it', async ({ page }) => {
        await page.goto(`${shell.origin}/?view=dev`)
        const notice = page.getByRole('alert').filter({ hasText: 'system keyring' })
        await expect(notice).toBeVisible({ timeout: 60_000 })
        await expect(notice).toHaveAttribute('data-keyring-problem', variant.problem)
        await expect(notice).toContainText('Adea needs your system keyring to keep keys')
        await expect(notice).toContainText(variant.missing)
        await expect(notice).toContainText(variant.fix)
        await expect(notice).toContainText('restart Adea')
        // Plain words: none of the platform's own error text.
        await expect(notice).not.toContainText(/org\.freedesktop|DBUS_|libsecret|auth_required/i)
        // It is all on screen: nothing cut off at the window's edge, no account asked for.
        await expectInsideWindow(page, notice, 8)
        await expect(page.getByRole('button', { name: /sign in/i })).toHaveCount(0)
      })
    })
  }
}
