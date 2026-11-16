import { expect } from '@playwright/test'

import { test } from './helpers/app-harness-test'
import { resolve } from 'node:path'
import {
  chooseComposerPill,
  composerPill,
  composerPillOptions,
  expectComposerPill,
} from './helpers/composer-pills'

/** Picks a harness the way a person does: open the selector, its tab, then its default row. */
async function chooseHarness(page: import('@playwright/test').Page, name: string) {
  await page
    .getByRole('group', { name: 'Model', exact: true })
    .getByRole('button', { name: /^Model:/ })
    .click()
  await page.getByRole('tab', { name, exact: true }).click()
  await page.getByRole('option', { name: /Harness default/ }).click()
  await expect(page.getByRole('tab', { name, exact: true })).toHaveCount(0)
}

async function mount(page: import('@playwright/test').Page) {
  const path = '/__dev-session-chat'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><head><style>html,body,#harness-root{margin:0;height:100%;}</style></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/dev-session-chat-harness-app.tsx')
  await page.evaluate(async (moduleUrl) => {
    await import(/* @vite-ignore */ moduleUrl)
  }, '/@fs' + entry)
  await expect(page.getByRole('heading', { name: 'First canonical session' })).toBeVisible()
}

test('a Dev session shown as chat offers Resolve & launch without reading anything to do so', async ({
  page,
}) => {
  await mount(page)

  await expect(composerPill(page, 'Mode')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resolve & launch' })).toBeVisible()
  const report = await page.evaluate(() => window.desktopRuntimeChatHarness.report())
  expect(report.calls).not.toContain('dev.harness.inventory')
  await expect(page.getByRole('textbox', { name: 'Message runtime' })).toBeVisible()
  await expect(page.locator('[data-session-surface="chat"]')).toBeVisible()
})

test('the naming style chosen in Settings renames an open conversation from its first message', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await mount(page)
  const title = page.locator('[data-chat-title]')
  await page.evaluate(() =>
    window.desktopRuntimeChatHarness.recordFirstPrompt(
      'Hey, can you please refactor the conversation store so every reducer is a pure function? Thanks'
    )
  )
  // The title was attached before the message arrived; nothing renames it by itself.
  await expect(title).toHaveText('First canonical session')

  const threadTitleModule =
    '/@fs' + resolve(process.cwd(), 'packages/dev-view/src/chat/model/thread-title.ts')
  const setStyle = (style: string) =>
    page.evaluate(
      async ({ path, value }) => {
        const module = await import(/* @vite-ignore */ path)
        module.setThreadTitleStyle(value)
      },
      { path: threadTitleModule, value: style }
    )

  await setStyle('tidy')
  await expect(title).toHaveText('Refactor the conversation store so every…')
  await setStyle('typed')
  await expect(title).toHaveText(
    'Hey, can you please refactor the conversation store so every reducer is a pure f'
  )
  await setStyle('default')
  await expect(title).toHaveText('First canonical session')
  expect(errors).toEqual([])
})

test('Customize starts from the harness and model picked last, and nothing is kept once it is turned off', async ({
  page,
}, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const remembered = () => page.evaluate(() => localStorage.getItem('adea:launch-selection:v1'))
  const readMachine = async () => {
    // The machine is read only when a launch is asked for.
    await page.getByRole('textbox', { name: 'Message runtime' }).fill('Look at the failing build.')
    await page.getByRole('button', { name: 'Resolve & launch' }).click()
    await expect
      .poll(async () =>
        (await page.evaluate(() => window.desktopRuntimeChatHarness.report())).calls.includes(
          'dev.harness.inventory'
        )
      )
      .toBe(true)
    await chooseComposerPill(page, 'Mode', 'Customize')
    return page.getByRole('group', { name: 'Model', exact: true })
  }

  await mount(page)
  expect(await remembered()).toBeNull()
  const model = await readMachine()
  await model.getByRole('button', { name: /^Model:/ }).click()
  // Each harness is a tab, and the list under it holds only that harness's models.
  await expect(page.getByRole('tab', { name: 'Claude Code', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: /Sonnet/ })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Claude Code', exact: true }).click()
  await page.screenshot({ path: testInfo.outputPath('harness-model-selector.png') })
  await page
    .getByRole('listbox')
    .getByRole('option', { name: /Sonnet/ })
    .click()
  await expect(model.getByRole('button', { name: 'Model: Sonnet' })).toBeVisible()
  await expect.poll(remembered).toBe(
    JSON.stringify({
      remember: true,
      last: { harnessId: 'claude-code', modelId: 'sonnet' },
      efforts: {},
    })
  )

  // A new window starts from that pick.
  await page.reload()
  await mount(page)
  const again = await readMachine()
  await expect(again.getByRole('button', { name: 'Model: Sonnet' })).toBeVisible()

  // With remembering off the pick is forgotten, and the next window starts from the default.
  await page.evaluate(
    async (path) => {
      const module = await import(/* @vite-ignore */ path)
      module.setRememberLaunchSelection(false)
    },
    '/@fs' + resolve(process.cwd(), 'packages/workspace-ui/src/launch-selection-memory.ts')
  )
  expect(JSON.parse((await remembered())!)).toEqual({
    remember: false,
    last: {},
    efforts: {},
  })
  await page.reload()
  await mount(page)
  const forgotten = await readMachine()
  await expect(
    forgotten.getByRole('button', { name: /^Model: Control Plane default/ })
  ).toBeVisible()
  expect(errors).toEqual([])
})

test('Customize offers a reasoning level only to a harness that takes one, sends it with the launch, and remembers it per harness', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const remembered = () => page.evaluate(() => localStorage.getItem('adea:launch-selection:v1'))
  const launched = async () =>
    (await page.evaluate(() => window.desktopRuntimeChatHarness.report())).launches
  const customize = async () => {
    // Asking for a launch is what reads the machine; this first one is an Auto launch.
    await page.getByRole('textbox', { name: 'Message runtime' }).fill('Look at the failing build.')
    await page.getByRole('button', { name: 'Resolve & launch' }).click()
    await expect.poll(async () => (await launched()).length).toBeGreaterThan(0)
    await chooseComposerPill(page, 'Mode', 'Customize')
  }

  await mount(page)
  await customize()
  const reasoning = composerPill(page, 'Reasoning')
  // Claude Code is the first harness on this machine and takes five levels.
  await expect(reasoning).toBeVisible()
  expect(await composerPillOptions(page, 'Reasoning')).toEqual([
    'Harness default',
    'Low',
    'Medium',
    'High',
    'Extra high',
    'Max',
  ])
  await chooseComposerPill(page, 'Reasoning', 'Extra high')
  await expect.poll(remembered).toContain('"claude-code":"xhigh"')

  // opencode takes no level here, so the control is not offered at all.
  await chooseHarness(page, 'OpenCode')
  await expect(reasoning).toHaveCount(0)
  // Back on Claude Code the level chosen for it is still there.
  await chooseHarness(page, 'Claude Code')
  await expectComposerPill(page, 'Reasoning', 'Extra high')

  // The launch sends the level with the harness and the model's own request.
  await page.getByRole('button', { name: 'Resolve & launch' }).click()
  await expect.poll(async () => (await launched()).length).toBe(2)
  const [auto, launch] = await launched()
  // The first, Auto launch carried no pick.
  expect(auto).not.toHaveProperty('effort')
  expect(launch).toMatchObject({
    harnessInstallationId: '00000000-0000-4000-8000-000000000009',
    effort: 'xhigh',
    attachTerminal: false,
  })

  // A new window starts from the level remembered for that harness.
  await page.reload()
  await mount(page)
  await customize()
  await expectComposerPill(page, 'Reasoning', 'Extra high')
  // Choosing the harness default clears it, and nothing stale is sent or kept.
  await chooseComposerPill(page, 'Reasoning', 'Harness default')
  await expect.poll(remembered).not.toContain('xhigh')
  expect(errors).toEqual([])
})

test('Customize offers a Codex model only the reasoning levels it advertises, and sends a level only to a model that has it', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const launched = async () =>
    (await page.evaluate(() => window.desktopRuntimeChatHarness.report())).launches
  await mount(page)
  await page.getByRole('textbox', { name: 'Message runtime' }).fill('Look at the failing build.')
  await page.getByRole('button', { name: 'Resolve & launch' }).click()
  await expect.poll(async () => (await launched()).length).toBeGreaterThan(0)
  await chooseComposerPill(page, 'Mode', 'Customize')
  await chooseHarness(page, 'Codex')

  const model = page.getByRole('group', { name: 'Model', exact: true })
  const pick = async (name: RegExp) => {
    await model.getByRole('button', { name: /^Model:/ }).click()
    await page.getByRole('listbox').getByRole('option', { name }).click()
  }
  // The harness picks the model, so only the three every Codex model takes.
  expect(await composerPillOptions(page, 'Reasoning')).toEqual([
    'Harness default',
    'Low',
    'Medium',
    'High',
  ])

  await pick(/GPT Big/)
  expect(await composerPillOptions(page, 'Reasoning')).toEqual([
    'Harness default',
    'Low',
    'High',
    'Max',
    'Ultra',
  ])
  await chooseComposerPill(page, 'Reasoning', 'Ultra')

  // A model without that level offers neither it nor the old choice.
  await pick(/GPT Small/)
  expect(await composerPillOptions(page, 'Reasoning')).toEqual(['Harness default', 'Low', 'High'])
  await expectComposerPill(page, 'Reasoning', 'Harness default')

  await pick(/GPT Big/)
  await expectComposerPill(page, 'Reasoning', 'Ultra')
  await page.getByRole('button', { name: 'Resolve & launch' }).click()
  await expect.poll(async () => (await launched()).length).toBe(2)
  expect((await launched())[1]).toMatchObject({
    harnessInstallationId: '00000000-0000-4000-8000-00000000000b',
    modelId: 'gpt-big',
    effort: 'ultra',
  })
  expect(errors).toEqual([])
})

test('a Dev session chat keeps its draft when it flips to the terminal and back', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await mount(page)
  await page.evaluate(() => window.desktopRuntimeChatHarness.saveDraft('Scoped unfinished draft'))
  await page.evaluate(() => window.desktopRuntimeChatHarness.unmount())
  await expect(page.getByText('Terminal surface', { exact: true })).toBeVisible()
  await page.evaluate(() => window.desktopRuntimeChatHarness.remount())
  await expect(page.getByRole('heading', { name: 'First canonical session' })).toBeVisible()
  const report = await page.evaluate(() => window.desktopRuntimeChatHarness.report())
  expect(report.draft).toBe('Scoped unfinished draft')
  expect(report.closes).toBeGreaterThan(0)
  expect(
    report.calls.filter(
      (operation) =>
        ![
          'dev.project.list',
          'dev.session.list',
          'dev.session.events',
          // The composer's one read of the host follow-up queue, to decide whether to offer Queue.
          'dev.session.followUps',
        ].includes(operation)
    )
  ).toEqual([])
  expect(errors).toEqual([])
})

test('a late attach cannot replace a newer selected session', async ({ page }) => {
  await mount(page)
  await page.evaluate(() => {
    window.desktopRuntimeChatHarness.delayNextAttach()
    window.desktopRuntimeChatHarness.selectSecond()
  })
  await expect(page.getByText('Opening conversation…')).toBeVisible()
  await page.evaluate(() => window.desktopRuntimeChatHarness.selectFirst())
  await expect(page.getByRole('heading', { name: 'First canonical session' })).toBeVisible()
  await page.evaluate(() => window.desktopRuntimeChatHarness.resolveAttach())
  await expect(page.getByRole('heading', { name: 'First canonical session' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Second canonical session' })).toHaveCount(0)
})

test('a session that cannot be read offers retry and its terminal', async ({ page }) => {
  await mount(page)
  await page.evaluate(() => {
    window.desktopRuntimeChatHarness.refuseAttach(true)
    window.desktopRuntimeChatHarness.selectSecond()
  })
  // A refused read is not a session without a transcript: it says the conversation could not open.
  await expect(
    page.getByText(
      'This conversation could not be opened. Retry, or show the session as a terminal.'
    )
  ).toBeVisible()

  // The unavailable state is the published Empty surface centred in the chat
  // column, not bare text pinned to the top-left.
  const placement = await page.evaluate(() => {
    const column = document.querySelector('.workspace-runtime-chat')
    const empty = column?.querySelector('[data-slot="empty"]')
    if (!column || !empty) throw new Error('unavailable state not rendered')
    const columnBox = column.getBoundingClientRect()
    const emptyBox = empty.getBoundingClientRect()
    return Math.abs(emptyBox.left + emptyBox.width / 2 - (columnBox.left + columnBox.width / 2))
  })
  expect(placement).toBeLessThanOrEqual(2)

  await page.getByRole('button', { name: 'Show as terminal' }).click()
  await expect
    .poll(() => page.evaluate(() => window.desktopRuntimeChatHarness.report().terminalRequests))
    .toBe(1)

  await page.evaluate(() => window.desktopRuntimeChatHarness.refuseAttach(false))
  await page.getByRole('button', { name: 'Retry conversation' }).click()
  await expect(page.getByRole('heading', { name: 'Second canonical session' })).toBeVisible()
})
