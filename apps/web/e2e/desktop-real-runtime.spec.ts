import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

import { expect, test, type Locator, type Page } from '@playwright/test'

import {
  headlessShellUnavailable,
  prepareHeadlessShell,
  startHeadlessShell,
  type HeadlessShell,
  type HeadlessWorktrees,
} from './helpers/headless-shell'
import { openUtilitySidebar } from './helpers/dev-utility-sidebar'
import { expectInsideWindow, MAC_WINDOWS } from './helpers/window-fit'

// Flow tests against the REAL desktop runtime, not stubs: the shell's own entry runs Herdr Core,
// the Dev Runtime and the channel gateway, serves the built desktop client, and the page talks to
// it exactly as the app's window does. No account and no cloud are involved (the shell opens its
// device-local identity). It runs in the e2e lane: prepareHeadlessShell builds the desktop client
// and stages the pinned Core when the checkout has neither (helpers/headless-shell.ts).
test.skip(process.platform === 'win32', 'the headless shell is Linux and macOS only')
test.beforeAll(async () => {
  test.setTimeout(600_000)
  await prepareHeadlessShell()
})

let shell: HeadlessShell
let port = 4800

// These flows read the checkout and session rows in the sidebar tree, which the vertical session
// layout draws; the horizontal default lists projects only and shows sessions as tabs.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('adea.dev-sessions.layout.v1', 'vertical'))
})

/**
 * Each test in the calling block gets its own shell with the Worktrees switch set, so the flow under
 * test does not depend on whether this computer has GitButler (the app's Auto mode would turn
 * worktrees off where it does). The mode and the GitButler found are kept on the test's report.
 */
function onShell(worktrees: HeadlessWorktrees, options: { gitButlerVersion?: string } = {}) {
  test.beforeEach(async () => {
    const missing = headlessShellUnavailable()
    if (missing) throw new Error(`the real-runtime lane cannot start: ${missing}`)
    port += 1
    shell = await startHeadlessShell(port, { ...options, worktrees })
    const found = shell.gitButler
    test.info().annotations.push({
      type: 'shell',
      description: `worktrees ${shell.worktrees}; GitButler ${
        found.state === 'installed'
          ? `${found.version} at ${found.path}${found.supported ? '' : ' (unsupported)'}`
          : found.state
      }; harnesses ${shell.harnesses.join(', ') || 'none'}`,
    })
  })
  test.afterEach(async () => {
    await shell?.stop()
  })
}

async function openDev(page: Page) {
  await page.goto(`${shell.origin}/?view=dev`)
  // The runtime binds a moment after the page loads; Add project is the first thing it enables.
  await expect(page.getByRole('button', { name: 'Add project' }).first()).toBeEnabled({
    timeout: 60_000,
  })
}

/** The project the picker names after the shell's repository folder. */
const project = () => basename(shell.repository)

/** Adds the shell's git repository through the project picker's typed path. */
async function addProjectWithRepository(page: Page) {
  await page.getByRole('button', { name: 'Add project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add project' })
  const input = dialog.getByRole('combobox').first()
  await input.fill(`${shell.repository}/`)
  await expect(dialog.getByRole('button', { name: /^Add \(/ })).toBeEnabled()
  await input.press('Enter')
  await expect(dialog).toBeHidden()
  await answerGitButlerOffer(page)
  await expectFirstProjectTerminal(page)
}

/**
 * The device's first repository offers GitButler once. Where GitButler is missing (this Linux shell
 * has none) that is the "Hate worktrees?" card, and Skip closes it for good; where it is installed,
 * a toast says Adea uses it (or, for one too old, that it needs an update) and nothing waits on the
 * person.
 */
async function answerGitButlerOffer(page: Page) {
  const offer = page.getByRole('alertdialog', { name: /Hate worktrees\?/ })
  const inUse = page.getByText(/^Using your GitButler /)
  const outdated = page.getByText(/^GitButler \S+ needs an update$/)
  await expect(offer.or(inUse).or(outdated).first()).toBeVisible()
  if (!(await offer.isVisible())) return
  await expect(offer.getByRole('button', { name: 'Install GitButler' })).toBeEnabled()
  // No competing harness dialog should cover the repository's GitButler offer.
  await expect(harnessPicker(page)).toHaveCount(0)
  await offer.getByRole('button', { name: 'Skip' }).click()
  await expect(offer).toBeHidden()
}

const harnessPicker = (page: Page) =>
  page.getByRole('dialog', { name: 'Install a harness to start' })

/**
 * Adding the first repository starts its session immediately. With no harness the session still
 * has a real shell, and installations are offered in its launch menu, not a blocking modal.
 */
async function expectFirstProjectTerminal(page: Page, checkInstallMenu = false) {
  await expect(page.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 })
  await expect(harnessPicker(page)).toHaveCount(0)
  if (!checkInstallMenu || shell.harnesses.length > 0) return
  await page.getByRole('button', { name: /Launch an agent/ }).click()
  const menu = page.getByRole('menu')
  await expect(
    menu.getByRole('menuitem', { name: 'No agents found on this machine' })
  ).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Install Claude Code' })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
}

/**
 * Creates the worktree; session worktrees live in a folder the owner authorized above the
 * repository, so the first one asks for that folder and the shell's picker answers.
 */
async function createWorktree(worktree: Locator) {
  await worktree.getByRole('button', { name: 'Create worktree' }).click()
  const choose = worktree.getByRole('button', { name: 'Choose the folder…' })
  await expect
    .poll(async () => (await choose.isVisible()) || !(await worktree.isVisible()))
    .toBe(true)
  if (await choose.isVisible()) await choose.click()
  await expect(worktree).toBeHidden()
}

/** Adds the shell's repository as a project and opens a terminal on a new session branch. */
async function openSessionTerminal(page: Page, branch: string) {
  await openDev(page)
  await addProjectWithRepository(page)
  await page
    .getByRole('treeitem', { name: new RegExp(project()) })
    .first()
    .hover()
  await newWorktreeRow(page).click()
  const worktree = page.getByRole('dialog', { name: new RegExp(`New worktree in ${project()}`) })
  await worktree.getByRole('textbox', { name: 'Branch name' }).fill(branch)
  await createWorktree(worktree)
  // The new session's first terminal opens on its own.
  await expect(page.locator('.xterm-screen')).toBeVisible()
}

/**
 * Finds the exact checkout Git registered for this branch in the project's own `.adea/worktrees`,
 * where new worktrees go by default (Settings › Machines › Execution › Worktree location).
 */
function projectWorktreeFor(branch: string): string | undefined {
  const storage = join(realpathSync(shell.repository), '.adea', 'worktrees')
  const list = execFileSync(
    'git',
    ['-C', shell.repository, 'worktree', 'list', '--porcelain', '-z'],
    {
      encoding: 'utf8',
    }
  )
  for (const entry of list.split('\0\0')) {
    const [root, ...fields] = entry.split('\0')
    if (!root?.startsWith('worktree ') || !fields.includes(`branch refs/heads/${branch}`)) continue
    const checkout = root.slice('worktree '.length)
    if (existsSync(checkout) && realpathSync(checkout).startsWith(storage + sep)) return checkout
  }
  return undefined
}

function worktreeHas(branch: string, file: string): boolean {
  const checkout = projectWorktreeFor(branch)
  return checkout !== undefined && existsSync(join(checkout, file))
}

for (const window of MAC_WINDOWS) {
  test.describe(`at a ${window.name} Mac window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })
    onShell('on')

    test('a person adds a project and its repository and sees the branch by name', async ({
      page,
    }) => {
      await openDev(page)
      await page.getByRole('button', { name: 'Add project' }).first().click()
      const dialog = page.getByRole('dialog', { name: 'Add project' })
      await expectInsideWindow(page, dialog, 8)
      const input = dialog.getByRole('combobox').first()
      await input.fill(`${shell.repository}/`)
      await expectInsideWindow(page, dialog, 8)
      await input.press('Enter')
      await expect(dialog).toBeHidden()
      await answerGitButlerOffer(page)
      await expectFirstProjectTerminal(page, true)

      const tree = page.getByRole('tree', { name: 'Home projects', exact: true })
      await expect(tree.getByText(project(), { exact: true })).toBeVisible()
      await expect(tree.getByText('main', { exact: true })).toBeVisible()
      await expect(page.locator('body')).not.toContainText('refs/heads/')
      await expect(page.locator('body')).not.toContainText('runtime is not running yet')
    })

    test('a repository with no authorized parent makes its worktree in the project without asking for a folder', async ({
      page,
    }) => {
      await openDev(page)
      await addProjectWithRepository(page)

      await page
        .getByRole('treeitem', { name: new RegExp(project()) })
        .first()
        .hover()
      await newWorktreeRow(page).click()
      const worktree = page.getByRole('dialog', {
        name: new RegExp(`New worktree in ${project()}`),
      })
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/hello')
      await worktree.getByRole('button', { name: 'Create worktree' }).click()

      await expect(worktree).toBeHidden()
      await expect(
        page
          .getByRole('tree', { name: 'Home projects', exact: true })
          .getByText('feature/hello', { exact: true })
      ).toBeVisible()
      await expect.poll(() => worktreeHas('feature/hello', 'README.md')).toBe(true)
    })

    test('the Browser pane keeps a usable address field beside Files', async ({ page }) => {
      await openDev(page)
      await openUtilitySidebar(page, 'left')
      await openUtilitySidebar(page, 'right')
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
      await addProjectWithRepository(page)
      await page
        .getByRole('treeitem', { name: new RegExp(project()) })
        .first()
        .hover()
      await newWorktreeRow(page).click()
      const worktree = page.getByRole('dialog', {
        name: new RegExp(`New worktree in ${project()}`),
      })
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/devices')
      await createWorktree(worktree)
      await openUtilitySidebar(page, 'right')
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
      await addProjectWithRepository(page)
      await page
        .getByRole('treeitem', { name: new RegExp(project()) })
        .first()
        .hover()
      await newWorktreeRow(page).click()
      const worktree = page.getByRole('dialog', {
        name: new RegExp(`New worktree in ${project()}`),
      })
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/panes')
      await createWorktree(worktree)

      // A GitHub origin, added once the session is open (starting one updates its base from
      // origin), so Source control has a forge to name: with no origin there is none, and the
      // pane hides its remote section instead of saying GitHub isn't connected.
      execFileSync('git', [
        '-C',
        shell.repository,
        'remote',
        'add',
        'origin',
        'https://github.com/adea-e2e/repo.git',
      ])

      // Files lists the project's files, not git's own bookkeeping.
      await openUtilitySidebar(page, 'left')
      await expect(page.getByText('README.md', { exact: true })).toBeVisible()
      await expect(page.getByText('.git', { exact: true })).toHaveCount(0)

      // Source control without GitHub says so in words; it never shows the CLI's own text.
      await page.getByRole('button', { name: 'Git (source control)', exact: true }).click()
      const remote = page.locator('[data-slot="toast-list"]').getByText(/GitHub isn’t connected/)
      await expect(remote).toBeVisible()
      await expect(page.locator('body')).not.toContainText('gh auth login Alternatively')
      await expectInsideWindow(page, remote, 0)

      // The Agents pane keeps its notes on the same left edge as its headings.
      await openUtilitySidebar(page, 'right')
      await page.getByRole('button', { name: 'Agents', exact: true }).click()
      const machines = page.getByRole('region', { name: 'Machines', exact: true })
      const heading = machines.getByText('Machines', { exact: true })
      const note = machines.getByText('No machines yet.', { exact: true })
      await expect(note).toBeVisible()
      const headingBox = await heading.boundingBox()
      const noteBox = await note.boundingBox()
      expect(Math.abs((noteBox?.x ?? 0) - (headingBox?.x ?? 99))).toBeLessThanOrEqual(2)

      // Add machine opens its sheet over the window, not a form inside the narrow pane: every way
      // to add a machine and the sheet's close button are on screen, and closing it returns here.
      await page.getByRole('button', { name: 'Add machine' }).click()
      const sheet = page.getByRole('dialog', { name: 'Add machine' })
      await expect(sheet).toBeVisible()
      const ways = sheet.getByRole('list', { name: 'Ways to add a machine' }).getByRole('button')
      await expect(ways.first()).toBeVisible()
      for (const way of await ways.all()) await expectInsideWindow(page, way, 0)
      const close = sheet.getByRole('button', { name: 'Close add machine' })
      await expectInsideWindow(page, close, 0)
      await close.click()
      await expect(sheet).toBeHidden()
      await expect(note).toBeVisible()
    })

    test('a rename onto a taken name keeps the tree in place and Overwrite in the pane', async ({
      page,
    }) => {
      await openSessionTerminal(page, 'feature/rename')
      await openUtilitySidebar(page, 'left')
      const tree = page.locator('[data-files-tree]')
      await tree.getByRole('treeitem', { name: /README\.md/ }).focus()
      await page.getByRole('button', { name: 'New file', exact: true }).click()
      const created = page.getByRole('textbox', { name: 'New file name' })
      await created.fill('TAKEN.md')
      await created.press('Enter')
      await expect(tree.getByRole('treeitem', { name: /TAKEN\.md/ })).toBeVisible()
      await tree.getByRole('treeitem', { name: /README\.md/ }).click({ button: 'right' })
      await page.getByRole('menuitem', { name: /^Rename/ }).click()
      const rename = page.getByRole('textbox', { name: 'Rename README.md' })
      await expect(rename).toBeFocused()
      await rename.fill('TAKEN.md')
      await rename.press('Enter')
      const overwrite = page.getByRole('button', { name: 'Confirm overwrite TAKEN.md' })
      await expect(overwrite).toBeVisible()
      const pane = (await tree.boundingBox())!
      const button = (await overwrite.boundingBox())!
      expect(button.x + button.width).toBeLessThanOrEqual(pane.x + pane.width + 1)
      expect(await tree.evaluate((element) => element.scrollLeft)).toBe(0)
    })

    test('the terminal toolbar and its menus stay inside the window beside two panes', async ({
      page,
    }) => {
      await openSessionTerminal(page, 'feature/toolbar')
      // The bottom toolbar's terminal icon opens upward; its menu stays on screen.
      await page.locator('[data-terminal-launch-menu]').first().click()
      await expectInsideWindow(page, page.locator('[role="menu"][data-expanded]'), 0)
      await page.keyboard.press('Escape')

      // A second pane, with both utility sidebars open: every control is on screen, and the two
      // terminals share the centre evenly, each filling its pane. The right pane resizes freely
      // and the centre gives way to it (`.dev-utility--right` in dev-view.css), so the panes owe
      // no fixed width at this window; they owe an even split with no dead space.
      // Splitting a terminal opens a second terminal beside it, running the default shell.
      await page.getByRole('button', { name: 'Split right' }).first().click()
      await openUtilitySidebar(page, 'left')
      await openUtilitySidebar(page, 'right')
      await expect(page.locator('.xterm-screen')).toHaveCount(2)
      for (const control of await page
        .getByRole('button', { name: /^(Toolbar settings|Close terminal pane)$/ })
        .all())
        await expectInsideWindow(page, control, 0)
      const panes = page.getByRole('region', { name: 'terminal pane' })
      await expect(panes).toHaveCount(2)
      const widths: number[] = []
      for (const pane of await panes.all()) {
        const paneWidth = (await pane.boundingBox())?.width ?? 0
        const screenWidth = (await pane.locator('.xterm-screen').boundingBox())?.width ?? 0
        // The terminal grid fills its pane, short only of the pane's padding and a part column.
        expect(paneWidth - screenWidth).toBeLessThanOrEqual(40)
        widths.push(paneWidth)
      }
      expect(Math.abs(widths[0]! - widths[1]!)).toBeLessThanOrEqual(2)
    })

    test('the message box sends to the terminal and a reload finds the terminal still running', async ({
      page,
    }) => {
      await openSessionTerminal(page, 'feature/compose')
      // The command input sends on Enter (Adea view; Shell view types straight into the terminal).
      // It shows once the shell wrapper reports the shell, a moment after the terminal paints; until
      // then the grid's own hidden textarea is the only textbox, so name the command input itself.
      const commandInput = page.getByRole('textbox', { name: 'Command input' }).last()
      await expect(commandInput).toBeVisible()
      await commandInput.fill('touch sent-from-the-box')
      await commandInput.press('Enter')
      await expect
        .poll(() => worktreeHas('feature/compose', 'sent-from-the-box'), { timeout: 20_000 })
        .toBe(true)

      // The terminal belongs to Herdr Core, not to the page: after a reload the same shell is
      // still there, so a variable set before the reload is still set.
      await page.locator('.xterm-screen').click()
      await page.keyboard.type('export KEPT=still-here; touch before-reload')
      await page.keyboard.press('Enter')
      await expect
        .poll(() => worktreeHas('feature/compose', 'before-reload'), { timeout: 20_000 })
        .toBe(true)
      await page.reload()
      await expect(page.getByRole('button', { name: 'Add project' }).first()).toBeEnabled({
        timeout: 60_000,
      })
      await page.getByRole('treeitem', { name: /feature\/compose/ }).click()
      await expect(page.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 })
      await page.locator('.xterm-screen').click()
      await page.keyboard.type('touch "$KEPT"')
      await page.keyboard.press('Enter')
      await expect
        .poll(() => worktreeHas('feature/compose', 'still-here'), { timeout: 20_000 })
        .toBe(true)
    })

    test('a person starts a session on a new branch and the terminal runs their commands', async ({
      page,
    }) => {
      await openDev(page)
      await addProjectWithRepository(page)

      await page
        .getByRole('treeitem', { name: new RegExp(project()) })
        .first()
        .hover()
      await newWorktreeRow(page).click()
      const worktree = page.getByRole('dialog', {
        name: new RegExp(`New worktree in ${project()}`),
      })
      await expectInsideWindow(page, worktree, 8)
      await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/hello')
      await createWorktree(worktree)
      await expect(
        page
          .getByRole('tree', { name: 'Home projects', exact: true })
          .getByText('feature/hello', { exact: true })
      ).toBeVisible()

      // The first terminal opens on its own: no chooser claiming that nothing has started.
      await expect(page.locator('.xterm-screen')).toBeVisible()
      await expect(page.getByText('nothing starts until you choose one')).toHaveCount(0)
      await page.locator('.xterm-screen').click()
      await page.keyboard.type('touch typed-in-the-terminal')
      await page.keyboard.press('Enter')
      await expect
        .poll(() => worktreeHas('feature/hello', 'typed-in-the-terminal'), { timeout: 20_000 })
        .toBe(true)
    })
  })
}

/** The project's main checkout has `file`: with worktrees off, sessions work in it. */
const sessionRows = (page: Page) => page.getByRole('tree').getByRole('treeitem', { level: 2 })
const checkoutHas = (file: string) => existsSync(join(shell.repository, file))

// Worktrees OFF: the project is its checkout. "New session" starts a session there at once (the
// runtime puts it on a branch of its own), no worktree folder is asked for, and the person's
// commands run in the repository they added.
for (const window of MAC_WINDOWS) {
  test.describe(`with worktrees off, at a ${window.name} Mac window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })
    onShell('off')

    test('adding the repository opens a terminal in the main checkout', async ({ page }) => {
      await openDev(page)
      await addProjectWithRepository(page)
      const row = page.getByRole('treeitem', { name: new RegExp(project()) }).first()
      await row.hover()
      // Worktrees off: the project offers New session and no New worktree.
      await expect(newWorktreeRow(page)).toHaveCount(0)
      await expect(page.getByRole('button', { name: `New session in ${project()}` })).toBeVisible()

      // Nothing asks for a worktree folder, and nothing says the checkout is missing.
      await expect(page.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 })
      await expect(page.locator('body')).not.toContainText('is not listed by the runtime')
      await expect(page.getByRole('button', { name: 'Choose the folder…' })).toHaveCount(0)
      // The session's row sits under the project row; there is no "main" row.
      const sessions = page.getByRole('tree').getByRole('treeitem', { level: 2 })
      await expect(sessions).toHaveCount(1)

      await page.locator('.xterm-screen').click()
      await page.keyboard.type('touch typed-in-the-checkout')
      await page.keyboard.press('Enter')
      await expect.poll(() => checkoutHas('typed-in-the-checkout'), { timeout: 20_000 }).toBe(true)
      expect(existsSync(join(dirname(shell.repository), 'adea-worktrees'))).toBe(false)
    })

    test('a second session joins the first in the same checkout', async ({ page }) => {
      await openDev(page)
      await addProjectWithRepository(page)
      const create = page.getByRole('button', { name: `New session in ${project()}` })
      await page
        .getByRole('treeitem', { name: new RegExp(project()) })
        .first()
        .hover()
      // The first session already opened when the repository was added.
      await expect(page.getByRole('tree').getByRole('treeitem', { level: 2 })).toHaveCount(1)
      await create.click()
      // One row per live session under the project row, and no "main" row.
      await expect(page.getByRole('tree').getByRole('treeitem', { level: 2 })).toHaveCount(2)
      await expect(page.getByRole('tree').getByText('main', { exact: true })).toHaveCount(0)
      await expect(page.locator('body')).not.toContainText('is not listed by the runtime')
    })

    // Live Dev View 2026-12-25: a session started in one window of the app never showed in the other.
    test('a session started in another window shows on the way back to this one', async ({
      page,
    }) => {
      await openDev(page)
      await addProjectWithRepository(page)
      await expect(sessionRows(page)).toHaveCount(1)
      const other = await page.context().newPage()
      await other.goto(page.url())
      await expect(sessionRows(other)).toHaveCount(1)
      await other.keyboard.press('Control+Shift+T')
      await expect(sessionRows(other)).toHaveCount(2)
      await other.close()
      // The browser keeps every page focused under test: say what the window hears on a real return.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(sessionRows(page)).toHaveCount(2)
    })

    // Live Dev View 2026-12-25: a second New session while the first was still opening its terminal
    // left both on "No terminal open".
    test('New session pressed twice opens a terminal in both sessions', async ({ page }) => {
      await openDev(page)
      await addProjectWithRepository(page)
      const sessions = page.getByRole('tree').getByRole('treeitem', { level: 2 })
      await expect(sessions).toHaveCount(1)
      // The tab bar's + (⌘T, Ctrl+Shift+T here) starts one session per press.
      await page.keyboard.press('Control+Shift+T')
      await expect(sessions).toHaveCount(2)
      const before = new Set(
        await sessions.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-leaf-id')))
      )
      await page.keyboard.press('Control+Shift+T')
      await expect(sessions).toHaveCount(3)
      // The last one shows first: a session listed before its own start ends would take the view
      // back from a row picked meanwhile. Rows are followed by id, since they sort by name.
      const selected = page.locator('[role="treeitem"][aria-level="2"][aria-selected="true"]')
      await expect
        .poll(async () => before.has(await selected.getAttribute('data-leaf-id')))
        .toBe(false)
      const ids = await sessions.evaluateAll((rows) =>
        rows.map((row) => row.getAttribute('data-leaf-id'))
      )
      for (const id of ids) {
        const row = page.locator(`[role="treeitem"][data-leaf-id="${id}"]`)
        await row.click()
        await expect(row).toHaveAttribute('aria-selected', 'true')
        await expect(page.locator('.xterm-screen')).toBeVisible()
        await expect(page.getByText('No terminal open')).toHaveCount(0)
      }
    })
  })
}

// A GitButler older than ADEA supports, with the Worktrees switch on Auto: ADEA must not claim to
// use it, and worktrees stay on. Where this computer also has a supported GitButler, the shell
// picks that one instead, and the test checks the supported flow it then runs.
async function addFolder(page: Page, folder: string) {
  await page.getByRole('button', { name: 'Add project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add project' })
  const input = dialog.getByRole('combobox').first()
  await input.fill(`${folder}/`)
  await expect(dialog.getByRole('button', { name: /^Add \(/ })).toBeEnabled()
  await input.press('Enter')
  await expect(dialog).toBeHidden()
}

async function typeInTerminal(page: Page, command: string) {
  await page.locator('.xterm-screen').click()
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}

// adea#524: a package of a monorepo and a folder of notes are projects too.
test.describe('a project folder that is no repository of its own, with worktrees on', () => {
  test.use({ viewport: { width: 1440, height: 900 } })
  onShell('on')

  test('a folder inside a repository: sessions, Files and Git are the folder', async ({ page }) => {
    const folder = join(shell.repository, 'packages', 'app')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'inside.txt'), 'inside\n')
    writeFileSync(join(shell.repository, 'outside.txt'), 'outside\n')
    await openDev(page)
    await addFolder(page, folder)
    await expectFirstProjectTerminal(page)
    await typeInTerminal(page, 'touch from-the-session.txt')
    await expect
      .poll(() => existsSync(join(folder, 'from-the-session.txt')), { timeout: 20_000 })
      .toBe(true)
    await expect(page.getByRole('tree').getByText('main', { exact: true })).toBeVisible()

    await openUtilitySidebar(page, 'left')
    await expect(page.getByText('inside.txt', { exact: true })).toBeVisible()
    await expect(page.getByText('README.md', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Git (source control)', exact: true }).click()
    const rows = page.locator('[data-sc-row]')
    await expect(rows).toHaveCount(2)
    await expect(rows.filter({ hasText: 'inside.txt' })).toBeVisible()
    await expect(page.locator('body')).not.toContainText('outside.txt')
  })

  test('a folder without Git: sessions and Files, and Git once a repository is started', async ({
    page,
  }) => {
    const folder = join(dirname(shell.repository), 'notes')
    mkdirSync(folder)
    writeFileSync(join(folder, 'todo.txt'), 'todo\n')
    await openDev(page)
    await addFolder(page, folder)
    await expectFirstProjectTerminal(page)
    await typeInTerminal(page, 'touch from-the-session.txt')
    await expect
      .poll(() => existsSync(join(folder, 'from-the-session.txt')), { timeout: 20_000 })
      .toBe(true)

    // The row under the project has no branch to show: it is named after the folder, once.
    const row = page.getByRole('tree').getByRole('treeitem', { level: 2 })
    await expect(row).toHaveCount(1)
    await expect(row.getByText('notes', { exact: true })).toHaveCount(1)

    // New session runs in the folder too, though worktrees are on.
    await page.getByRole('treeitem', { name: /notes/ }).first().hover()
    await page.getByRole('button', { name: 'New session in notes' }).click()
    await expect(page.locator('.xterm-screen')).toBeVisible()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)

    await openUtilitySidebar(page, 'left')
    await expect(page.getByText('todo.txt', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Git (source control)', exact: true }).click()
    await expect(page.getByText('This folder has no Git repository.')).toBeVisible()
    expect(existsSync(join(folder, '.git'))).toBe(false)
    await page.getByRole('button', { name: 'Start a Git repository' }).click()
    await expect(page.locator('[data-sc-row]').filter({ hasText: 'todo.txt' })).toBeVisible()
    expect(existsSync(join(folder, '.git'))).toBe(true)
  })
})

test.describe('with an older GitButler on PATH and worktrees on Auto', () => {
  onShell('auto', { gitButlerVersion: '0.22.4' })

  test('the first repository says it needs an update and keeps worktrees on', async ({ page }) => {
    const found = shell.gitButler
    expect(found.state).toBe('installed')
    const supported = found.state === 'installed' && found.supported
    await openDev(page)
    await addProjectWithRepository(page)
    await page
      .getByRole('treeitem', { name: new RegExp(project()) })
      .first()
      .hover()
    if (supported) {
      // A supported GitButler elsewhere on this computer wins over the old one on PATH.
      await expect(page.getByText(/^Using your GitButler /)).toBeVisible()
      await expect(page.getByRole('button', { name: `New session in ${project()}` })).toBeVisible()
      await expect(newWorktreeRow(page)).toHaveCount(0)
      return
    }
    // The toast says it; the live-region announcer repeats the same words for screen readers while
    // it speaks, so the text is matched in the toast, where a person reads it.
    await expect(
      page
        .getByRole('region', { name: 'Notifications' })
        .getByText('GitButler 0.22.4 needs an update', { exact: true })
    ).toBeVisible()
    await expect(page.getByText(/^Using your GitButler /)).toHaveCount(0)
    await expect(page.getByRole('alertdialog', { name: /Hate worktrees\?/ })).toHaveCount(0)
    // Auto keeps worktrees on for a GitButler ADEA cannot drive.
    await expect(newWorktreeRow(page)).toBeVisible()
  })
})

/** The New worktree row above the projects: the only button that opens the New worktree popover. */
function newWorktreeRow(page: Page) {
  return page.locator('[data-slot="dev-new-worktree-row"]')
}

/** Settings › Source control, opened the way a person opens it. */
async function openSourceControlSettings(page: Page) {
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('tab', { name: 'Source control', exact: true }).click()
  return dialog
}

// A GitButler ADEA can drive, with the Worktrees switch on Auto: GitButler mode. The project is its
// checkout and sessions share it. Machines › Execution can switch the same machine back to worktrees.
test.describe('with a supported GitButler on PATH and worktrees on Auto', () => {
  onShell('auto', { gitButlerVersion: '0.23.2' })

  test('ADEA uses it: sessions share the checkout and Settings says it is ready', async ({
    page,
  }) => {
    expect(shell.gitButler).toMatchObject({
      state: 'installed',
      version: '0.23.2',
      supported: true,
    })
    await openDev(page)
    await addProjectWithRepository(page)
    await expect(page.getByText('Using your GitButler 0.23.2', { exact: true })).toBeVisible()
    await expect(page.getByRole('alertdialog', { name: /Hate worktrees\?/ })).toHaveCount(0)

    await page
      .getByRole('treeitem', { name: new RegExp(project()) })
      .first()
      .hover()
    await expect(newWorktreeRow(page)).toHaveCount(0)
    await page.getByRole('button', { name: `New session in ${project()}` }).click()
    await expect(page.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 })
    await page.locator('.xterm-screen').click()
    await page.keyboard.type('touch typed-with-gitbutler')
    await page.keyboard.press('Enter')
    await expect.poll(() => checkoutHas('typed-with-gitbutler'), { timeout: 20_000 }).toBe(true)

    const dialog = await openSourceControlSettings(page)
    const panel = dialog.getByRole('tabpanel')
    await expect(panel.getByText('0.23.2', { exact: true })).toBeVisible()
    await expect(panel.getByText('Ready', { exact: true })).toBeVisible()
    await expect(panel.getByText('Local. Set per machine in Machines › Execution.')).toBeVisible()
    await expectInsideWindow(page, dialog, 0)
  })

  test('turning Worktrees on in Settings brings New worktree back', async ({ page }) => {
    await openDev(page)
    await addProjectWithRepository(page)
    const dialog = await openSourceControlSettings(page)
    await dialog.getByRole('button', { name: 'Open Execution', exact: true }).click()
    const defaults = dialog.getByRole('group', { name: 'Default execution mode', exact: true })
    const local = defaults.getByRole('button', { name: 'Local', exact: true })
    const worktreeMode = defaults.getByRole('button', { name: 'Worktree', exact: true })
    await expect(local).toHaveAttribute('aria-pressed', 'true')
    await expect(worktreeMode).toHaveAttribute('aria-pressed', 'false')
    await worktreeMode.press('Space')
    await expect(worktreeMode).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // The sidebar follows the switch: the New worktree row comes back above the projects.
    await expect(page.getByRole('button', { name: 'New worktree', exact: true })).toBeVisible()
    await page
      .getByRole('treeitem', { name: new RegExp(project()) })
      .first()
      .hover()
    await newWorktreeRow(page).click()
    const worktree = page.getByRole('dialog', { name: new RegExp(`New worktree in ${project()}`) })
    await worktree.getByRole('textbox', { name: 'Branch name' }).fill('feature/back-on')
    await createWorktree(worktree)
    await expect(
      page
        .getByRole('tree', { name: 'Home projects', exact: true })
        .getByText('feature/back-on', { exact: true })
    ).toBeVisible()
  })
})

// Settings against the real runtime, at the two Mac windows and a 768 px tablet width: every page
// fits its dialog across, and its last control can be scrolled to with the wheel (a clipped page
// that cannot scroll is the failure this catches).
/** The Settings tabs that open the Appearance panel on their tab instead of a page. */
const APPEARANCE_PANEL_TABS = ['Appearance', 'Terminal', 'Code']
const SETTINGS_WINDOWS = [{ name: 'narrow', width: 768, height: 1024 }, ...MAC_WINDOWS]
for (const window of SETTINGS_WINDOWS) {
  test.describe(`settings at a ${window.name} window`, () => {
    test.use({ viewport: { width: window.width, height: window.height } })
    onShell('on')

    test('every page fits across and scrolls to its last control, with no raw ids', async ({
      page,
    }) => {
      test.setTimeout(150_000)
      // These Settings checks do not need the project picker, which lives in the
      // contextual sidebar that starts collapsed at narrow widths.
      await page.goto(`${shell.origin}/?view=dev`)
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
        // Appearance, Terminal and Code open the Appearance panel on their own tab, not a page of
        // this dialog; the panel is covered by the appearance baselines.
        if (APPEARANCE_PANEL_TABS.includes(name)) {
          await open()
          await dialog.getByRole('tab', { name, exact: true }).first().click()
          const panel = page.getByRole('dialog', { name: 'Appearance', exact: true })
          await expect(panel).toBeVisible()
          // Terminal and Code open the panel on their own tab; Appearance opens it on its first.
          if (name !== 'Appearance')
            await expect(panel.getByRole('tab', { name, exact: true })).toHaveAttribute(
              'aria-selected',
              'true'
            )
          await expectInsideWindow(page, panel, 0)
          await page.keyboard.press('Escape')
          await expect(panel).toBeHidden()
          continue
        }
        await open()
        await dialog.getByRole('tab', { name, exact: true }).first().click()
        const panel = dialog.getByRole('tabpanel')
        await expect(panel).toBeVisible()
        if (name === 'Octy') {
          // Octy's page holds the agent models. A settled model query can add an actionable Retry
          // row below its loading layout. Measure and wheel after those queries have settled, not
          // while the panel is growing.
          await expect(panel.getByRole('button', { name: 'Refresh models' })).toBeEnabled()
        }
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
                // A one-line caption that ends in an ellipsis is cut on purpose, not clipped.
                getComputedStyle(element).textOverflow !== 'ellipsis' &&
                !element.classList.contains('sr-only') &&
                element.getBoundingClientRect().height > 8
            )
            .map((element) => `${element.tagName}.${String(element.className).slice(0, 40)}`)
        )
        expect(wide, `${name}: content wider than its box`).toEqual([])
        // Keep wheeling like a person would. A single wheel plus a fixed sleep races both the
        // browser scroll and controls that arrive after the panel begins rendering.
        await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) * 0.7, (box?.y ?? 0) + 200)
        const stuckBelow = () =>
          panel.evaluate((root) => {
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
        await expect
          .poll(
            async () => {
              await page.mouse.wheel(0, 5000)
              return await stuckBelow()
            },
            { message: `${name}: controls out of reach below the dialog` }
          )
          .toEqual([])
      }
      await open()
      // The Integrations page is gone: agent profiles are listed on Agents, with no raw ids.
      await expect(dialog.getByRole('tab', { name: 'Integrations & capabilities' })).toHaveCount(0)
      await dialog.getByRole('tab', { name: 'Agents', exact: true }).click()
      await expect(dialog.getByRole('tabpanel')).toContainText('Octy')
      await expect(dialog.getByRole('tabpanel')).not.toContainText(/prf_|pfv_|vpfv_/)

      // System Settings only exists on a Mac: elsewhere the Permissions page must not offer it.
      await open()
      await dialog.getByRole('tab', { name: 'Permissions & capabilities', exact: true }).click()
      const systemSettings = dialog
        .getByRole('tabpanel')
        .getByRole('button', { name: 'Open System Settings' })
      if (process.platform === 'darwin') await expect(systemSettings.first()).toBeVisible()
      else await expect(systemSettings).toHaveCount(0)

      // The desktop app is already installed: dictation copy must not tell people to install it.
      await open()
      await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
      await expect(dialog.getByRole('tabpanel')).not.toContainText('Install ADEA Desktop')
    })
  })
}

// Dictation and read aloud run on the shell's `voice` command (the framework voice services over
// the bundled Voice helpers). Settings › Voice renders the framework panel through the real renderer
// whatever this shell can do; a stubbed `voice.permission` answer checks the microphone row end to
// end. The live microphone check is a Mac check.
async function openVoiceSettings(page: Page) {
  await openDev(page)
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: /^Settings/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('tab', { name: 'Voice', exact: true }).click()
  return dialog.getByRole('tabpanel')
}

test.describe('voice in Settings', () => {
  onShell('on')
  test('the Voice section renders over the shell and Input & notifications has no dictation', async ({
    page,
  }) => {
    const panel = await openVoiceSettings(page)
    await expect(panel).toContainText('Send after dictating')
    await expect(panel).toContainText('Read aloud')
    await expect(panel).not.toContainText('available in ADEA Desktop')
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    await dialog.getByRole('tab', { name: 'Input & notifications', exact: true }).click()
    await expect(dialog.getByRole('tabpanel')).not.toContainText('Dictation language')
  })

  test('checking the microphone asks the shell through the voice command', async ({ page }) => {
    await page.addInitScript(() => {
      const calls: unknown[] = []
      Reflect.set(window, '__voiceCalls', calls)
      // The shell defines its bridge once, frozen; wrap the definition to answer the permission
      // service the way a Mac shell does, and pass everything else through.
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
              invoke: (cmd: string, args?: { service?: unknown; input?: unknown }) => {
                const granted = { state: 'granted', microphone: 'granted', speech: 'granted' }
                if (cmd === 'voice' && args?.service === 'voice.permission') {
                  calls.push(args.input)
                  return Promise.resolve({ ok: true, value: granted })
                }
                const reply = real.invoke(cmd, args)
                // The check reads the capabilities again, which name the same grant.
                if (cmd !== 'voice' || args?.service !== 'voice.capabilities' || !calls.length)
                  return reply
                return reply.then((answer: { ok?: boolean; value?: object }) =>
                  answer.ok
                    ? { ...answer, value: { ...answer.value, permission: granted } }
                    : answer
                )
              },
            }),
          }
        }
        return define(target, key, descriptor)
      }) as typeof Object.defineProperty
    })
    const panel = await openVoiceSettings(page)
    await panel.locator('[data-voice-action="check-microphone"]').click()
    await expect(panel.locator('[data-voice-permission="granted"]')).toBeVisible()
    expect(await page.evaluate(() => Reflect.get(window, '__voiceCalls'))).toContainEqual({
      request: true,
    })
  })
})
