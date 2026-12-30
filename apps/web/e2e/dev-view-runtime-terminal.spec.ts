import type { Page } from '@playwright/test'

import { expect, test } from './helpers/app-harness-test'
import { noWebglLaunchOptions, refuseWebgl } from './helpers/no-webgl'
import { reopenPane } from './support/chords'

import {
  DEV_WORKSPACE_RUNTIME_TERMINAL_PATH,
  devWorkspaceRuntimeTerminalHtml,
  devWorkspaceRuntimeTerminalModuleSource,
} from './helpers/dev-workspace-runtime-terminal'

test.use({ launchOptions: noWebglLaunchOptions })
test.beforeEach(async ({ page, browserName }) => {
  await refuseWebgl(page, browserName)
})

declare global {
  interface Window {
    devWorkspaceRuntimeTerminalHarness: {
      report(): Promise<{
        commands: Array<{
          operation: string
          sessionId?: string
          worktreeId?: string
          terminalId?: string
          generation?: number
          direction?: string
          fromSequence?: string
        }>
        attachments: Array<{
          terminalId: string
          direction: string
          generation: number
          fromSequence: string
        }>
        agentLaunches: Array<Record<string, unknown>>
        primaryListHeld: boolean
      }>
      endAgents(): void
      releasePrimaryList(): Promise<void>
      selectSession(runtimeSessionId: string): void
    }
  }
}

async function openHarness(page: Page, scenario: string) {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route(new RegExp(`${DEV_WORKSPACE_RUNTIME_TERMINAL_PATH}(?:\\?.*)?$`), (route) =>
    route.fulfill({
      contentType: 'text/html',
      // Only the no-project scenario reads theme tokens (its assertions pin
      // computed colors); the tokenless page keeps the runtime scenarios on
      // the text metrics their timing was written against.
      body: devWorkspaceRuntimeTerminalHtml({ themeTokens: scenario === 'no-session' }),
    })
  )
  await page.goto(`${DEV_WORKSPACE_RUNTIME_TERMINAL_PATH}?scenario=${scenario}`)
  await page.addScriptTag({
    type: 'module',
    content: devWorkspaceRuntimeTerminalModuleSource('dev-workspace-runtime-terminal-app.tsx'),
  })
  await expect
    .poll(() => page.evaluate(() => Boolean(window.devWorkspaceRuntimeTerminalHarness)), {
      timeout: 30_000,
    })
    .toBe(true)
  await expect(page.getByRole('region', { name: 'Developer workspace panes' })).toBeVisible({
    timeout: 30_000,
  })
}

async function report(page: Page) {
  return page.evaluate(() => window.devWorkspaceRuntimeTerminalHarness.report())
}

// The pane lists one session's terminals. The sidebar's reads name no session: they count the
// workspace's running agents.
async function paneTerminalLists(page: Page) {
  return (await report(page)).commands.filter(
    (item) => item.operation === 'dev.terminal.list' && item.sessionId
  )
}

test('production entry binds the selected session terminal and retires a stale list result', async ({
  page,
}) => {
  await openHarness(page, 'race')
  await expect.poll(async () => (await report(page)).primaryListHeld).toBe(true)

  // The default horizontal layout represents session-derived leaves as tabs.
  await page
    .locator('[data-dev-session-tabs]')
    .getByRole('tab')
    .filter({ has: page.getByText('Worktree on This computer · other', { exact: true }) })
    .click()
  const pane = page.locator('[data-pane-id="dev-terminal"] .dev-terminal-pane')
  await expect(pane).toHaveAttribute('data-attach-from', '0', { timeout: 30_000 })
  await expect(pane.locator('.dev-terminal-pane-status')).toHaveAttribute('data-state', 'open')
  await expect(pane.locator('.xterm-rows')).toContainText('selected terminal 44444444')

  const beforeRelease = await report(page)
  expect(beforeRelease.commands.filter((item) => item.operation === 'dev.terminal.attach')).toEqual(
    [
      expect.objectContaining({
        sessionId: undefined,
        worktreeId: undefined,
        terminalId: '44444444-4444-4444-8444-444444444444',
        generation: 9,
        direction: 'read',
      }),
    ]
  )

  await page.evaluate(async () => window.devWorkspaceRuntimeTerminalHarness.releasePrimaryList())
  const afterRelease = await report(page)
  expect(
    afterRelease.commands
      .filter((item) => item.operation === 'dev.terminal.attach')
      .map((item) => item.terminalId)
  ).toEqual(['44444444-4444-4444-8444-444444444444'])
  expect(afterRelease.attachments.map((item) => item.terminalId)).toEqual([
    '44444444-4444-4444-8444-444444444444',
    '44444444-4444-4444-8444-444444444444',
  ])
})

test('stored explicit terminal leaves win; only the first unbound leaf uses the primary', async ({
  page,
}) => {
  await openHarness(page, 'explicit')
  const primaryLeaf = page.locator('[data-pane-id="primary-terminal"] .dev-terminal-pane')
  const explicitLeaf = page.locator('[data-pane-id="explicit-terminal"] .dev-terminal-pane')
  await expect(primaryLeaf.locator('.dev-terminal-pane-status')).toHaveAttribute(
    'data-state',
    'open',
    { timeout: 30_000 }
  )
  await expect(explicitLeaf.locator('.dev-terminal-pane-status')).toHaveAttribute(
    'data-state',
    'open'
  )
  const state = await report(page)
  expect(
    state.commands
      .filter((item) => item.operation === 'dev.terminal.attach')
      .map(({ terminalId, generation }) => [terminalId, generation])
      .toSorted(([left], [right]) => String(left).localeCompare(String(right)))
  ).toEqual([
    ['33333333-3333-4333-8333-333333333333', 7],
    ['55555555-5555-4555-8555-555555555555', 8],
  ])
})

// Dec 28 feedback: signing out deletes the saved layouts, and the session then opened with one empty
// pane while its agents ran on, unreachable, under a sidebar that said they waited for a reply.
test('a session whose saved layout is gone shows every terminal it still runs', async ({
  page,
}) => {
  await openHarness(page, 'layout-lost')
  for (const terminalId of ['33333333', '55555555'])
    await expect(
      page.locator('.xterm-rows').filter({ hasText: `selected terminal ${terminalId}` })
    ).toHaveCount(1, { timeout: 30_000 })
  await expect(page.locator('[data-pane-id]')).toHaveCount(2)
  expect(
    (await report(page)).commands.filter((item) => item.operation === 'dev.terminal.create')
  ).toEqual([])
})

test('split pane opens a new terminal beside the focused one, never an empty pane', async ({
  page,
}) => {
  await openHarness(page, 'primary')
  await expect(
    page.locator('[data-pane-id="dev-terminal"] .dev-terminal-pane-status')
  ).toHaveAttribute('data-state', 'open', { timeout: 30_000 })
  const splitButton = page.getByRole('button', { name: 'Split right', exact: true }).first()
  await splitButton.click()
  await expect(page.locator('[data-pane-id]')).toHaveCount(2)
  await splitButton.click()
  await expect(page.locator('[data-pane-id]')).toHaveCount(3)
  await expect(
    page.getByText('No terminal is selected for this pane.', { exact: true })
  ).toHaveCount(0)
  const state = await report(page)
  expect(state.commands.filter((item) => item.operation === 'dev.terminal.create')).toHaveLength(2)
  // The primary terminal is still attached once (a read and a write stream), never duplicated.
  expect(
    state.attachments.filter((item) => item.terminalId === '33333333-3333-4333-8333-333333333333')
  ).toHaveLength(2)
})

test('an agent picked in the session’s own pane is recorded, and starts again once it ended', async ({
  page,
}) => {
  await openHarness(page, 'agent-menu')
  const trigger = page.locator('[data-terminal-launch-menu]')
  await expect(trigger).toBeVisible({ timeout: 30_000 })
  // The command input shows once the shell reported its prompt: the pane is idle.
  await expect(page.getByRole('textbox', { name: 'Command input' })).toBeVisible()
  await trigger.click()
  await page.getByRole('menuitem', { name: 'Launch Antigravity' }).click()
  // Through the host, so it has a run; typed into the shell it recorded none (adea#450).
  await expect
    .poll(async () => (await report(page)).agentLaunches)
    .toEqual([{ harness: 'antigravity', alongside: true }])
  const attached = async () => (await report(page)).attachments.map((item) => item.terminalId)
  await expect.poll(attached).toContain('99999999-9995-4999-8999-000000000001')
  await expect(page.locator('[data-pane-id]')).toHaveCount(1)
  // Chat UI cannot show Antigravity: its pane keeps the TUI.
  await expect(page.getByText('Session chat')).toHaveCount(0)

  await page.evaluate(() => window.devWorkspaceRuntimeTerminalHarness.endAgents())
  await trigger.click()
  await page.getByRole('menuitem', { name: 'Start Antigravity again' }).click()
  await expect
    .poll(async () => (await report(page)).agentLaunches[1])
    .toMatchObject({ resumeFromHarnessRunId: 'run-1', attachTerminal: true, alongside: true })
  await expect.poll(attached).toContain('99999999-9995-4999-8999-000000000002')
  await expect(page.locator('[data-pane-id]')).toHaveCount(1)
})

test('restoring a split-node focus repairs it before the next user split', async ({ page }) => {
  await openHarness(page, 'restore-split-focus')
  await expect(page.locator('[data-pane-id="explicit-terminal"]')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-pane-id="primary-terminal"]')).toBeVisible()
  await expect(page.locator('[data-pane-id]')).toHaveCount(2)
  await page.getByRole('button', { name: 'Split right', exact: true }).first().click()
  await expect(page.locator('[data-pane-id]')).toHaveCount(3)
  await expect(page.locator('[data-pane-id="explicit-terminal"]')).toBeVisible()
  await expect(page.locator('[data-pane-id="primary-terminal"]')).toBeVisible()
})

test('reopening a closed terminal pane reattaches the same live terminal in this window', async ({
  page,
}) => {
  await openHarness(page, 'primary')
  const originalPane = page.locator('[data-pane-id="dev-terminal"]')
  const originalTerminal = originalPane.locator('.dev-terminal-pane')
  await expect(originalTerminal.locator('.dev-terminal-pane-status')).toHaveAttribute(
    'data-state',
    'open',
    { timeout: 30_000 }
  )
  await expect(originalTerminal.locator('.xterm-rows')).toContainText('selected terminal 33333333')

  await page.getByRole('button', { name: 'Split right', exact: true }).first().click()
  await expect(page.locator('[data-pane-id]')).toHaveCount(2)
  await originalPane.getByRole('button', { name: 'Close terminal pane' }).click()
  await expect(originalPane).toHaveCount(0)
  await page.keyboard.press(await reopenPane(page))

  const reopenedPane = page.locator('[data-pane-id="dev-terminal"]')
  const reopenedTerminal = reopenedPane.locator('.dev-terminal-pane')
  await expect(reopenedTerminal.locator('.dev-terminal-pane-status')).toHaveAttribute(
    'data-state',
    'open',
    { timeout: 30_000 }
  )
  await expect(reopenedTerminal).toHaveAttribute('data-attach-from', '0')
  await expect(reopenedTerminal.locator('.xterm-rows')).toContainText('selected terminal 33333333')

  const state = await report(page)
  // The split opened its own terminal, so closing the original pane leaves that
  // one bound; reopening reattaches the same live primary terminal. The attach
  // log is: initial pane, the split's new terminal, the reopened pane.
  const attachCommands = state.commands.filter((item) => item.operation === 'dev.terminal.attach')
  expect(attachCommands.map(({ terminalId, fromSequence }) => [terminalId, fromSequence])).toEqual([
    ['33333333-3333-4333-8333-333333333333', '0'],
    ['99999999-9994-4999-8999-000000000001', '0'],
    ['33333333-3333-4333-8333-333333333333', '0'],
  ])
  expect(
    state.attachments
      .filter(
        ({ terminalId, direction }) =>
          terminalId === '33333333-3333-4333-8333-333333333333' && direction === 'read'
      )
      .map(({ fromSequence }) => fromSequence)
  ).toEqual(['0', '0'])
  expect(state.commands.filter((item) => item.operation === 'dev.terminal.create')).toHaveLength(1)
  expect(
    state.commands.filter((item) =>
      [
        'dev.session.create',
        'dev.session.archive',
        'dev.session.cancelHarness',
        'dev.terminal.stop',
      ].includes(item.operation)
    )
  ).toEqual([])
})

test('retry re-runs terminal verification without creating a terminal', async ({ page }) => {
  await openHarness(page, 'retry')
  await expect(
    page.getByText('The selected terminal is unavailable for this runtime.', { exact: true })
  ).toBeVisible()
  expect(await paneTerminalLists(page)).toHaveLength(1)
  expect(
    (await report(page)).commands.filter((item) => item.operation === 'dev.terminal.create')
  ).toEqual([])

  await page.getByRole('button', { name: 'Retry terminal', exact: true }).click()
  await expect(
    page.locator('[data-pane-id="dev-terminal"] .dev-terminal-pane-status')
  ).toHaveAttribute('data-state', 'open', { timeout: 30_000 })
  const state = await report(page)
  expect(await paneTerminalLists(page)).toHaveLength(2)
  expect(state.commands.filter((item) => item.operation === 'dev.terminal.create')).toEqual([])
  expect(state.commands.filter((item) => item.operation === 'dev.terminal.attach')).toHaveLength(1)
})

test('input denial prevents terminal listing, while missing manage disables resize', async ({
  page,
}) => {
  await openHarness(page, 'deny-input')
  await expect(
    page.getByText('Terminal input is unavailable for this runtime.', { exact: true })
  ).toBeVisible()
  expect(await paneTerminalLists(page)).toEqual([])

  // The page clock runs past the terminal's resize debounce without waiting it out.
  await page.clock.install()
  await page.goto(`${DEV_WORKSPACE_RUNTIME_TERMINAL_PATH}?scenario=no-manage`)
  await page.addScriptTag({
    type: 'module',
    content: devWorkspaceRuntimeTerminalModuleSource('dev-workspace-runtime-terminal-app.tsx'),
  })
  await expect
    .poll(() => page.evaluate(() => Boolean(window.devWorkspaceRuntimeTerminalHarness)), {
      timeout: 30_000,
    })
    .toBe(true)
  const pane = page.locator('[data-pane-id="dev-terminal"] .dev-terminal-pane')
  await expect(pane.locator('.dev-terminal-pane-status')).toHaveAttribute('data-state', 'open', {
    timeout: 30_000,
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  // Two frames lay the pane out at its new size; the clock then runs any resize it scheduled.
  await page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame += 1)
      await new Promise((done) => requestAnimationFrame(done))
  })
  await page.clock.runFor(2_000)
  expect(
    (await report(page)).commands.filter((item) => item.operation === 'dev.terminal.resize')
  ).toEqual([])
})

// Dec 2 feedback: a session keeps at least one terminal. Its last terminal pane has no close (the
// button is disabled and says to close the session), so nothing is terminated.
for (const harness of ['primary', 'no-manage'] as const)
  test(`the last terminal pane cannot be closed (${harness})`, async ({ page }) => {
    await openHarness(page, harness)
    await expect(
      page.locator('[data-pane-id="dev-terminal"] .dev-terminal-pane-status')
    ).toHaveAttribute('data-state', 'open', { timeout: 30_000 })

    const close = page.getByRole('button', { name: 'Close terminal pane' })
    await expect(close).toBeDisabled()
    await close.hover()
    await expect(page.getByRole('tooltip')).toHaveText('Close the session to end its last terminal')
    await close.click({ force: true })
    await expect(page.locator('[data-pane-id="dev-terminal"]')).toHaveCount(1)
    expect(
      (await report(page)).commands.filter((item) => item.operation === 'dev.terminal.terminate')
    ).toEqual([])
  })

test('a workspace with no selected project asks for one instead of reporting a runtime error', async ({
  page,
}) => {
  await openHarness(page, 'no-session')
  // The standardized placeholder view: heading, description and the action that
  // fits the circumstance.
  await expect(page.getByRole('heading', { name: 'Select a project' })).toBeVisible()
  await expect(page.getByText(/Pick or add a project to start a terminal/)).toBeVisible()
  // The placeholder is the whole center: no terminal pane, its title bar or its
  // close control around it, and no second add-project screen from the host's
  // first run (the workspace has no project, so first run has nothing to offer).
  const center = page.getByRole('region', { name: 'Developer workspace panes' })
  await expect(center.getByRole('heading')).toHaveCount(1)
  await expect(center.locator('[data-pane-id]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Close terminal pane' })).toHaveCount(0)
  await expect(page.getByTestId('first-run-onboarding')).toHaveCount(0)
  await expect(center.getByRole('button', { name: 'Add project' })).toHaveCount(1)
  const box = await center.boundingBox()
  const heading = await page.getByRole('heading', { name: 'Select a project' }).boundingBox()
  // Centred in the area, not pinned to a pane's top strip.
  expect(heading!.x + heading!.width / 2).toBeGreaterThan(box!.x + box!.width * 0.4)
  expect(heading!.x + heading!.width / 2).toBeLessThan(box!.x + box!.width * 0.6)
  // The Files section starts open under Projects and shows its own ask-for-a-project state.
  await expect(page.getByText('Select a project to browse files.')).toBeVisible()
  const addProject = page.getByRole('button', { name: 'Add project' })
  await expect(addProject.first()).toBeVisible()
  // The action opens the project picker rather than dying quietly.
  await addProject.first().click()
  await expect(page.getByRole('dialog', { name: 'Add project' })).toBeVisible()
})

test('in the selected vertical layout there are no session tabs', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('adea.dev-sessions.layout.v1', 'vertical'))
  await openHarness(page, 'primary')
  await expect(
    page.locator('[data-pane-id="dev-terminal"] .dev-terminal-pane-status')
  ).toHaveAttribute('data-state', 'open', { timeout: 30_000 })
  await expect(page.getByRole('tab')).toHaveCount(0)
  await expect(page.locator('[data-dev-session-tabs]')).toHaveCount(0)
  await expect(
    page.getByRole('treeitem').filter({
      has: page.getByText('Worktree on This computer · other', { exact: true }),
    })
  ).toBeVisible()
})

test('a terminal pane fills its pane, and its grid follows the pane across session switches', async ({
  page,
}) => {
  // The harness page has no Tailwind; the app's `contents` utility is what let a wrapper drop the
  // terminal pane out of its host's fill rule, so the page gets it the way the app has it.
  await page.addInitScript(() =>
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '.contents{display:contents}'
      document.head.append(style)
    })
  )
  await openHarness(page, 'primary')
  const xterm = page.locator('[data-pane-id="dev-terminal"] .xterm')
  await expect(xterm.locator('.xterm-rows')).toContainText('selected terminal 3333', {
    timeout: 30_000,
  })
  const widths = () =>
    page.evaluate(() => {
      const element = document.querySelector('[data-pane-id="dev-terminal"] .xterm')!
      const host = element.closest('.dev-agent-pane__terminal')!
      const pane = element.closest('.dev-terminal-pane')!
      const screen = element.querySelector('.xterm-screen')!
      return {
        host: host.clientWidth,
        pane: pane.clientWidth,
        screen: screen.clientWidth,
      }
    })
  const fillsHost = async () => {
    await expect
      .poll(async () => {
        const { host, pane, screen } = await widths()
        // The grid is whole cells, so it may fall short of the pane by less than a few cells.
        return pane === host && screen > host - 60
      })
      .toBe(true)
  }
  await fillsHost()

  // Tabs are named for their focused pane (both "Terminal" here): switch to the one not on show.
  const otherTab = page
    .locator('[data-dev-session-tabs]')
    .getByRole('tab')
    .and(page.locator('[aria-selected="false"]'))
  await otherTab.click()
  await expect(xterm.locator('.xterm-rows')).toContainText('selected terminal 4444', {
    timeout: 30_000,
  })
  await fillsHost()
  // The window grows while the first session's pane is kept off the page.
  await page.setViewportSize({ width: 1600, height: 900 })
  await otherTab.click()
  await expect(xterm.locator('.xterm-rows')).toContainText('selected terminal 3333')
  await fillsHost()
  expect((await widths()).host).toBeGreaterThan(1200)
})
