import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { expect, test, type Page } from '@playwright/test'

import {
  headlessShellUnavailable,
  startHeadlessShell,
  type HeadlessShell,
} from './helpers/headless-shell'
import { expectInsideWindow, MAC_WINDOWS } from './helpers/window-fit'

// Flow tests against the REAL desktop runtime, not stubs: the shell's own entry runs Herdr Core,
// the Dev Runtime and the channel gateway, serves the built desktop client, and the page talks to
// it exactly as the app's window does. No account and no cloud are involved (the shell opens its
// device-local identity). The lane is opt-in because it needs the built desktop client and the
// staged Core; run it with
//
//   ADEA_REAL_RUNTIME=1 npx playwright test apps/web/e2e/desktop-real-runtime.spec.ts
//
// See helpers/headless-shell.ts for the prerequisites.
test.skip(
  process.env.ADEA_REAL_RUNTIME !== '1',
  'set ADEA_REAL_RUNTIME=1 to run the real-runtime lane'
)

let shell: HeadlessShell
let port = 4800

test.beforeEach(async () => {
  const missing = headlessShellUnavailable()
  if (missing) throw new Error(`the real-runtime lane cannot start: ${missing}`)
  port += 1
  shell = await startHeadlessShell(port)
})
test.afterEach(async () => {
  await shell?.stop()
})

async function openDev(page: Page) {
  await page.goto(`${shell.origin}/?view=dev`)
  // The runtime binds a moment after the page loads; Add project is the first thing it enables.
  await expect(page.getByRole('button', { name: 'Add project' }).first()).toBeEnabled({
    timeout: 60_000,
  })
}

/** Adds a project backed by the shell's git repository, authorizing the folder above it first. */
async function addProjectWithRepository(
  page: Page,
  name: string,
  options: { authorizeParent: boolean } = { authorizeParent: true }
) {
  await page.getByRole('button', { name: 'Add project' }).first().click()
  const dialog = page.getByRole('dialog', { name: /New project/ })
  await dialog.getByRole('textbox', { name: 'Project name' }).fill(name)
  await dialog.getByRole('button', { name: 'Create project' }).click()
  const folder = dialog.getByRole('textbox', { name: /folder/i })
  if (options.authorizeParent) {
    // Session worktrees live in a folder the owner authorized above the repository.
    await folder.fill(dirname(shell.repository))
    await dialog.getByRole('button', { name: 'Authorize folder' }).click()
    await expect(dialog).toContainText('will be added to this project')
  }
  await folder.fill(shell.repository)
  await dialog.getByRole('button', { name: 'Authorize folder' }).click()
  await expect(dialog).toContainText('repo will be added')
  await dialog.getByRole('button', { name: 'Add repository' }).click()
  await expect(dialog).toBeHidden()
}

/** Adds the shell's repository as a project and opens a terminal on a new session branch. */
async function openSessionTerminal(page: Page, branch: string) {
  await openDev(page)
  await addProjectWithRepository(page, 'Studio')
  await page
    .getByRole('treeitem', { name: /Studio/ })
    .first()
    .hover()
  await page.getByRole('button', { name: 'New session in Studio' }).click()
  const worktree = page.getByRole('dialog', { name: /New worktree in Studio/ })
  await worktree.getByRole('textbox', { name: 'Branch name' }).fill(branch)
  await worktree.getByRole('button', { name: 'Create worktree' }).click()
  await expect(worktree).toBeHidden()
  await page.getByRole('button', { name: 'New terminal' }).click()
  await expect(page.locator('.xterm-screen')).toBeVisible()
}

/** Polls for a file in any worktree the runtime made for the shell's repository. */
async function worktreeHas(file: string): Promise<boolean> {
  const base = join(dirname(shell.repository), 'adea-worktrees', 'repo')
  if (!existsSync(base)) return false
  return readdirSync(base).some((entry) => existsSync(join(base, entry, file)))
}

for (const window of MAC_WINDOWS) {
  test.describe(`at a ${window.name} Mac window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })

    test('a person adds a project and its repository and sees the branch by name', async ({
      page,
    }) => {
      await openDev(page)
      await page.getByRole('button', { name: 'Add project' }).first().click()
      const dialog = page.getByRole('dialog', { name: /New project/ })
      await expectInsideWindow(page, dialog, 8)

      await dialog.getByRole('textbox', { name: 'Project name' }).fill('Studio')
      await dialog.getByRole('button', { name: 'Create project' }).click()

      await dialog.getByRole('textbox', { name: /folder/i }).fill(shell.repository)
      await dialog.getByRole('button', { name: 'Authorize folder' }).click()
      await expect(dialog).toContainText('will be added to this project')
      await expectInsideWindow(page, dialog, 8)
      await dialog.getByRole('button', { name: 'Add repository' }).click()
      await expect(dialog).toBeHidden()

      const tree = page.getByRole('tree')
      await expect(tree.getByText('Studio')).toBeVisible()
      await expect(tree.getByText('main', { exact: true })).toBeVisible()
      await expect(page.locator('body')).not.toContainText('refs/heads/')
      await expect(page.locator('body')).not.toContainText('runtime is not running yet')
    })

    test('a session on a repository with no authorized folder above it offers to authorize one', async ({
      page,
    }) => {
      await openDev(page)
      await addProjectWithRepository(page, 'Studio', { authorizeParent: false })

      await page
        .getByRole('treeitem', { name: /Studio/ })
        .first()
        .hover()
      await page.getByRole('button', { name: 'New session in Studio' }).click()
      const worktree = page.getByRole('dialog', { name: /New worktree in Studio/ })
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/hello')
      await worktree.getByRole('button', { name: 'Create worktree' }).click()

      // Not a dead end: the refusal says what is needed and offers it.
      await expect(worktree).toContainText('Choose that folder to continue')
      await expect(worktree).not.toContainText('authorized parent root')
      await expectInsideWindow(page, worktree, 8)
      await worktree.getByRole('button', { name: 'Choose the folder…' }).click()
      await expect(worktree).toBeHidden()
      await expect(page.getByRole('tree').getByText('feature/hello')).toBeVisible()
    })

    test('the Browser pane keeps a usable address field beside Files', async ({ page }) => {
      await openDev(page)
      await page.getByRole('button', { name: 'Expand left utility sidebar' }).click()
      await page.getByRole('button', { name: 'Expand utility sidebar' }).click()
      const url = page.getByRole('textbox', { name: 'URL' })
      await expect(url).toBeVisible()
      await expectInsideWindow(page, url, 0)
      const box = await url.boundingBox()
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(140)
      for (const button of await page
        .getByRole('toolbar', { name: 'Browser navigation' })
        .getByRole('button')
        .all())
        await expectInsideWindow(page, button, 0)
    })

    test('the Devices pane wraps long hints instead of running off the pane', async ({ page }) => {
      await openDev(page)
      await addProjectWithRepository(page, 'Studio')
      await page
        .getByRole('treeitem', { name: /Studio/ })
        .first()
        .hover()
      await page.getByRole('button', { name: 'New session in Studio' }).click()
      const worktree = page.getByRole('dialog', { name: /New worktree in Studio/ })
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/devices')
      await worktree.getByRole('button', { name: 'Create worktree' }).click()
      await expect(worktree).toBeHidden()
      await page.getByRole('button', { name: 'Expand utility sidebar' }).click()
      await page.getByRole('button', { name: 'Devices', exact: true }).click()
      const section = page.locator('section.dev-browser[aria-label="Devices"]')
      await expect(section).toContainText('Start responsive session')
      const clipped = await section.evaluate((root) =>
        [...root.querySelectorAll<HTMLElement>('*')]
          .filter(
            (element) => element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0
          )
          .map((element) => `${element.tagName}.${element.className}`)
      )
      expect(clipped).toEqual([])
    })

    test('Files, Source control and Agents read plainly with no sign-in anywhere', async ({
      page,
    }) => {
      await openDev(page)
      await addProjectWithRepository(page, 'Studio')
      await page
        .getByRole('treeitem', { name: /Studio/ })
        .first()
        .hover()
      await page.getByRole('button', { name: 'New session in Studio' }).click()
      const worktree = page.getByRole('dialog', { name: /New worktree in Studio/ })
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/panes')
      await worktree.getByRole('button', { name: 'Create worktree' }).click()
      await expect(worktree).toBeHidden()

      // Files lists the project's files, not git's own bookkeeping.
      await page.getByRole('button', { name: 'Expand left utility sidebar' }).click()
      await expect(page.getByText('README.md', { exact: true })).toBeVisible()
      await expect(page.getByText('.git', { exact: true })).toHaveCount(0)

      // Source control without GitHub says so in words; it never shows the CLI's own text.
      await page.getByRole('button', { name: 'Source control', exact: true }).click()
      const remote = page.getByRole('alert').filter({ hasText: 'GitHub is not connected' })
      await expect(remote).toBeVisible()
      await expect(page.locator('body')).not.toContainText('gh auth login Alternatively')
      await expectInsideWindow(page, remote, 0)

      // The Agents pane keeps its notes on the same left edge as its headings.
      await page.getByRole('button', { name: 'Expand utility sidebar' }).click()
      await page.getByRole('button', { name: 'Agents', exact: true }).click()
      const heading = page.getByText('Machines', { exact: true })
      const note = page.getByText('No harness activity for this scope.')
      await expect(note).toBeVisible()
      const headingBox = await heading.boundingBox()
      const noteBox = await note.boundingBox()
      expect(Math.abs((noteBox?.x ?? 0) - (headingBox?.x ?? 99))).toBeLessThanOrEqual(2)

      // The Add machine form is longer than the pane at this size; the pane scrolls to its end.
      await page.getByRole('button', { name: 'Add machine' }).click()
      const cancel = page.getByRole('button', { name: 'Cancel' })
      await expect(cancel).toBeVisible()
      await page.mouse.move((headingBox?.x ?? 1040) + 20, (headingBox?.y ?? 400) + 80)
      await page.mouse.wheel(0, 1500)
      await expect(async () => {
        await expectInsideWindow(page, cancel, 0)
      }).toPass()
    })

    test('the terminal toolbar and its menus stay inside the window beside two panes', async ({
      page,
    }) => {
      await openSessionTerminal(page, 'feature/toolbar')
      await page.getByRole('button', { name: 'Customize toolbar' }).click()
      await expectInsideWindow(page, page.locator('[role="menu"][data-expanded]'), 0)
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: 'Open shell menu' }).click()
      await expectInsideWindow(page, page.locator('[role="menu"][data-expanded]'), 0)
      await page.keyboard.press('Escape')

      // A second pane, with both utility sidebars open: every control is on screen and each
      // terminal keeps a width a person can read.
      await page.getByRole('button', { name: 'Split pane' }).click()
      await page.getByRole('button', { name: 'New terminal' }).click()
      await page.getByRole('button', { name: 'Expand left utility sidebar' }).click()
      await page.getByRole('button', { name: 'Expand utility sidebar' }).click()
      await expect(page.locator('.xterm-screen')).toHaveCount(2)
      for (const control of await page
        .getByRole('button', { name: /^(Send to active terminal|Raw mode|Close terminal pane)$/ })
        .all())
        await expectInsideWindow(page, control, 0)
      for (const screen of await page.locator('.xterm-screen').all())
        expect((await screen.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(240)
    })

    test('the message box sends to the terminal and a reload finds the terminal still running', async ({
      page,
    }) => {
      await openSessionTerminal(page, 'feature/compose')
      await page
        .getByRole('textbox', { name: /message|command|terminal/i })
        .last()
        .fill('touch sent-from-the-box')
      await page.getByRole('button', { name: 'Send to active terminal' }).click()
      await expect.poll(() => worktreeHas('sent-from-the-box'), { timeout: 20_000 }).toBe(true)

      // The terminal belongs to Herdr Core, not to the page: after a reload the same shell is
      // still there, so a variable set before the reload is still set.
      await page.locator('.xterm-screen').click()
      await page.keyboard.type('export KEPT=still-here; touch before-reload')
      await page.keyboard.press('Enter')
      await expect.poll(() => worktreeHas('before-reload'), { timeout: 20_000 }).toBe(true)
      await page.reload()
      await expect(page.getByRole('button', { name: 'Add project' }).first()).toBeEnabled({
        timeout: 60_000,
      })
      await page.getByRole('treeitem', { name: /feature\/compose/ }).click()
      await expect(page.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 })
      await page.locator('.xterm-screen').click()
      await page.keyboard.type('touch "$KEPT"')
      await page.keyboard.press('Enter')
      await expect.poll(() => worktreeHas('still-here'), { timeout: 20_000 }).toBe(true)
    })

    test('a person starts a session on a new branch and the terminal runs their commands', async ({
      page,
    }) => {
      await openDev(page)
      await addProjectWithRepository(page, 'Studio')

      await page
        .getByRole('treeitem', { name: /Studio/ })
        .first()
        .hover()
      await page.getByRole('button', { name: 'New session in Studio' }).click()
      const worktree = page.getByRole('dialog', { name: /New worktree in Studio/ })
      await expect(worktree).toContainText('Creates a branch from main')
      await expectInsideWindow(page, worktree, 8)
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/hello')
      await worktree.getByRole('button', { name: 'Create worktree' }).click()
      await expect(worktree).toBeHidden()
      await expect(page.getByRole('tree').getByText('feature/hello')).toBeVisible()

      await page.getByRole('button', { name: 'New terminal' }).click()
      // The shell is already running: no chooser claiming that nothing has started.
      await expect(page.locator('.xterm-screen')).toBeVisible()
      await expect(page.getByText('nothing starts until you choose one')).toHaveCount(0)
      await page.locator('.xterm-screen').click()
      await page.keyboard.type('touch typed-in-the-terminal')
      await page.keyboard.press('Enter')
      await expect.poll(() => worktreeHas('typed-in-the-terminal'), { timeout: 20_000 }).toBe(true)
    })
  })
}

// Settings against the real runtime, at the two Mac windows and a 768 px tablet width: every page
// fits its dialog across, and its last control can be scrolled to with the wheel (a clipped page
// that cannot scroll is the failure this catches).
const SETTINGS_WINDOWS = [{ name: 'narrow', width: 768, height: 1024 }, ...MAC_WINDOWS]
for (const window of SETTINGS_WINDOWS) {
  test.describe(`settings at a ${window.name} window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })

    test('every page fits across and scrolls to its last control, with no raw ids', async ({
      page,
    }) => {
      test.setTimeout(150_000)
      await openDev(page)
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      const open = async () => {
        if (await dialog.count()) return
        await page.getByRole('button', { name: 'User settings' }).click()
        await page.getByRole('menuitem', { name: /^Settings/ }).click()
        await expect(dialog).toBeVisible()
      }
      await open()
      const tabs = await dialog.getByRole('tab').allInnerTexts()
      expect(tabs.length).toBeGreaterThan(8)
      for (const name of tabs) {
        // Appearance is its own panel, covered by the appearance baselines.
        if (name === 'Appearance') continue
        await open()
        await dialog.getByRole('tab', { name, exact: true }).first().click()
        const panel = dialog.getByRole('tabpanel')
        await expect(panel).toBeVisible()
        await expectInsideWindow(page, dialog, 0)
        const box = await dialog.boundingBox()
        const wide = await panel.evaluate((root) =>
          [...root.querySelectorAll<HTMLElement>('*')]
            .filter(
              (element) =>
                // Icon wrappers (a few rem wide) round their glyph box; only boxes that hold text count.
                element.clientWidth > 40 &&
                element.scrollWidth > element.clientWidth + 1 &&
                getComputedStyle(element).overflowX !== 'visible' &&
                !element.classList.contains('sr-only') &&
                element.getBoundingClientRect().height > 8
            )
            .map((element) => `${element.tagName}.${String(element.className).slice(0, 40)}`)
        )
        expect(wide, `${name}: content wider than its box`).toEqual([])
        // Wheel to the end of the page: no control may be left below the dialog's bottom edge
        // (controls scrolled past above it are fine).
        await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) * 0.7, (box?.y ?? 0) + 200)
        await page.mouse.wheel(0, 5000)
        await page.waitForTimeout(150)
        const stuckBelow = await panel.evaluate((root) => {
          const dialogBox = root.closest('[role="dialog"]')!.getBoundingClientRect()
          return (
            [
              ...root.querySelectorAll<HTMLElement>(
                'button:not([disabled]),input:not([disabled]),select,textarea,a[href],[role="switch"]'
              ),
            ]
              // Visually hidden switch inputs are 1px; only boxes a person can see count.
              .filter((element) => element.getBoundingClientRect().height > 4)
              .filter((element) => element.getBoundingClientRect().width > 4)
              .filter((element) => element.getBoundingClientRect().bottom > dialogBox.bottom + 1)
              .map(
                (element) =>
                  `${element.tagName} ${element.getAttribute('aria-label') ?? ''} ${(element.textContent ?? '').trim().slice(0, 30)} bottom=${Math.round(element.getBoundingClientRect().bottom)} dialog=${Math.round(dialogBox.bottom)}`
              )
          )
        })
        expect(stuckBelow, `${name}: controls out of reach below the dialog`).toEqual([])
      }
      await open()
      await dialog.getByRole('tab', { name: 'Integrations & capabilities', exact: true }).click()
      await expect(dialog.getByRole('tabpanel')).toContainText('Octy')
      await expect(dialog.getByRole('tabpanel')).not.toContainText(/prf_|pfv_|vpfv_/)

      // System Settings only exists on a Mac: elsewhere the Permissions page must not offer it.
      await open()
      await dialog.getByRole('tab', { name: 'Permissions', exact: true }).click()
      const systemSettings = dialog
        .getByRole('tabpanel')
        .getByRole('button', { name: 'Open System Settings' })
      if (process.platform === 'darwin') await expect(systemSettings.first()).toBeVisible()
      else await expect(systemSettings).toHaveCount(0)

      // The desktop app is already installed: dictation copy must not tell people to install it.
      await open()
      await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
      await expect(dialog.getByRole('tabpanel')).not.toContainText('Install Adea Desktop')
    })
  })
}

// Dictation recognizes speech on this Mac, so only a shell with its helper offers it. The headless
// shell here is not a Mac and has none: Settings says so plainly. A stubbed helper answer (the
// bridge's `dictation_*` commands, which a Mac shell answers from the bundled helper) turns the row
// on end to end through the real renderer. The live microphone check is a Mac check.
async function openInputSettings(page: Page) {
  await openDev(page)
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
  return dialog.getByRole('tabpanel')
}

test.describe('dictation in Settings', () => {
  test('a shell without the helper says dictation is not available', async ({ page }) => {
    test.skip(process.platform === 'darwin', 'a Mac shell has the helper; see the release list')
    const panel = await openInputSettings(page)
    await expect(panel).toContainText('Dictation is not available in this version of Adea.')
    await expect(panel.getByRole('button', { name: 'Check microphone' })).toBeDisabled()
  })

  test('a shell that reports dictation offers it and asks for the microphone', async ({ page }) => {
    await page.addInitScript(() => {
      const calls: string[] = []
      Reflect.set(window, '__dictationCalls', calls)
      // The shell defines its bridge once, frozen; wrap the definition to answer the dictation
      // commands the way a Mac shell with the helper does, and pass everything else through.
      const define = Object.defineProperty
      Object.defineProperty = ((
        target: object,
        key: PropertyKey,
        descriptor: PropertyDescriptor
      ) => {
        if (key === '__adeaDesktop' && descriptor.value) {
          const real = descriptor.value
          descriptor = {
            ...descriptor,
            value: Object.freeze({
              ...real,
              invoke: (cmd: string, args?: unknown) => {
                if (cmd === 'dictation_status')
                  return Promise.resolve({ available: true, label: 'on-device dictation' })
                if (cmd === 'dictation_permission') {
                  calls.push(cmd)
                  return Promise.resolve('granted')
                }
                return real.invoke(cmd, args)
              },
            }),
          }
        }
        return define(target, key, descriptor)
      }) as typeof Object.defineProperty
    })
    const panel = await openInputSettings(page)
    await expect(panel).toContainText('on-device dictation')
    await expect(panel).not.toContainText('not available')
    const check = panel.getByRole('button', { name: 'Check microphone' })
    await expect(check).toBeEnabled()
    await check.click()
    await expect(panel.getByRole('button', { name: 'granted' })).toBeVisible()
    expect(await page.evaluate(() => Reflect.get(window, '__dictationCalls'))).toEqual([
      'dictation_permission',
    ])
  })
})
