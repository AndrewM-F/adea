import { expect, test } from './helpers/app-harness-test'

import {
  BROWSER_PANE_HARNESS_PATH,
  browserPaneHarnessHtml,
  browserPaneHarnessModuleSource,
} from './helpers/dev-browser-pane-harness'
import {
  browserPaneFixtureScope,
  fixtureCookiePlanDigest,
  fixtureCookiePlanId,
} from './helpers/dev-browser-pane-cookie-fixtures'
import type { ScreenshotRef } from '@adea-ai/types/dev-runtime'

test.use({ headless: true })

type BrowserMenu = 'Site settings' | 'More browser actions'

/** Opens one of the toolbar's menus; its items render outside the pane. */
// Failures and outcomes are toasts, so the pane keeps its layout while they come and go.
const toasts = (page: import('@playwright/test').Page) =>
  page.getByRole('region', { name: 'Notifications' })
const errorToasts = (page: import('@playwright/test').Page) =>
  toasts(page).locator('[data-type="error"]')
/** What a submitted annotation was saved as. */
const annotationToast = (page: import('@playwright/test').Page) =>
  toasts(page).locator('[data-type="success"]').filter({ hasText: 'bound to screenshot' })

async function openBrowserMenu(pane: import('@playwright/test').Locator, menu: BrowserMenu) {
  await pane.getByRole('button', { name: menu, exact: true }).click()
  const content = pane.page().getByRole('menu')
  await expect(content).toBeVisible()
  return content
}

async function pickBrowserMenuItem(
  pane: import('@playwright/test').Locator,
  menu: BrowserMenu,
  item: string
) {
  const content = await openBrowserMenu(pane, menu)
  await content.getByRole('menuitem', { name: item, exact: true }).click()
  await expect(content).toHaveCount(0)
}

/** Opens a developer tool: Inspect is a toolbar button, the others are menu items. */
async function devTool(
  pane: import('@playwright/test').Locator,
  name: 'Console' | 'Inspect' | 'Lanes and ports'
) {
  const tool = {
    Console: 'console',
    Inspect: 'inspect',
    'Lanes and ports': 'lanes',
  }[name]
  if ((await pane.getAttribute('data-dev-tool')) === tool) return
  if (name === 'Inspect') {
    await pane
      .getByRole('toolbar', { name: 'Browser navigation' })
      .getByRole('button', { name: 'Inspect', exact: true })
      .click()
  } else if (name === 'Console') {
    await pickBrowserMenuItem(pane, 'More browser actions', 'Open DevTools')
  } else {
    await pickBrowserMenuItem(pane, 'Site settings', 'Lanes and ports')
  }
  await expect(pane).toHaveAttribute('data-dev-tool', tool)
}

/** Screenshot (the runtime's reference for agents) sits in the More menu. */
async function captureScreenshot(pane: import('@playwright/test').Locator) {
  await pickBrowserMenuItem(pane, 'More browser actions', 'Screenshot')
}

async function expectScreenshotEnabled(pane: import('@playwright/test').Locator, enabled = true) {
  const content = await openBrowserMenu(pane, 'More browser actions')
  const item = content.getByRole('menuitem', {
    name: 'Screenshot',
    exact: true,
  })
  if (enabled) await expect(item).toBeEnabled()
  else await expect(item).toBeDisabled()
  await pane.page().keyboard.press('Escape')
  await expect(content).toHaveCount(0)
}

/** The free-size bar: the monitor button turns it on at the Desktop size. */
async function freeSize(pane: import('@playwright/test').Locator) {
  const toggle = pane.getByRole('button', { name: 'Free size', exact: true })
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
  return pane.getByRole('toolbar', { name: 'Free size' })
}

// The harness module imports the Dev View source through the dev server, which transforms that
// graph on first request. On a loaded CI runner the first mount in a fresh worker can take longer
// than the default 15s, and every worker restarted after a failure is fresh again, so one slow mount
// used to fail the tests after it as well. Mounting may take this long; the assertions after it keep
// the default timeout.
const HARNESS_MOUNT_TIMEOUT_MS = 60_000

// The pane also sends `dev.browser.viewport` to fit the lane to its own size, debounced after
// mount, a lane switch or a resize. Those fits stop while free size is on, so each test marks the
// log just before turning it on and counts only the commands after the mark.
function viewportCommandLog(page: import('@playwright/test').Page) {
  const read = () =>
    page.evaluate(() =>
      window.browserPaneHarness
        .report()
        .commands.filter((command) => command.operation === 'dev.browser.viewport')
    )
  let mark = 0
  return {
    async mark() {
      // The initial pane-fit is debounced and can arrive during the first click.
      await expect
        .poll(async () => (await read()).length, {
          message: 'initial BrowserPane viewport fit',
        })
        .toBeGreaterThan(0)
      mark = (await read()).length
    },
    async commands() {
      return (await read()).slice(mark)
    },
  }
}

async function mountBrowserPane(page: import('@playwright/test').Page, query = '') {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(`${BROWSER_PANE_HARNESS_PATH}${query}`)
  await page.addScriptTag({
    type: 'module',
    content: browserPaneHarnessModuleSource(),
  })
  const pane = page.getByRole('region', { name: 'Browser' })
  await expect(pane).toBeVisible({ timeout: HARNESS_MOUNT_TIMEOUT_MS })
  await expectScreenshotEnabled(pane)
  return pane
}

async function mountDevicesPane(page: import('@playwright/test').Page, query = '') {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(`${BROWSER_PANE_HARNESS_PATH}?pane=devices${query}`)
  await page.addScriptTag({
    type: 'module',
    content: browserPaneHarnessModuleSource(),
  })
  const pane = page.getByRole('region', { name: 'Devices' })
  await expect(pane).toBeVisible({ timeout: HARNESS_MOUNT_TIMEOUT_MS })
  return pane
}

async function mountResourcesPane(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(`${BROWSER_PANE_HARNESS_PATH}?pane=resources`)
  await page.addScriptTag({
    type: 'module',
    content: browserPaneHarnessModuleSource(),
  })
  const pane = page.getByRole('region', { name: 'Runtime resources' })
  await expect(pane).toBeVisible()
  await expect(pane.locator('.dev-resources__code')).toHaveText('localhost:5173')
  return pane
}

async function expectFontLoaded(page: import('@playwright/test').Page, family: string) {
  await expect
    .poll(() =>
      page.evaluate(
        (name) =>
          [...document.fonts].some(
            (face) => face.family.includes(name) && face.status === 'loaded'
          ),
        family
      )
    )
    .toBe(true)
}

function screenshotReference(id: string, redacted = false): ScreenshotRef {
  return {
    id,
    scope: browserPaneFixtureScope,
    ownerId: 'browser-pane-fixture-owner',
    laneKind: 'task_owned',
    profileId: 'browser-pane-fixture-profile',
    origin: 'http://localhost:5173',
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    redacted,
    contentType: 'image/png',
    byteLength: '987654',
    width: 1280,
    height: 720,
    sha256: 'a'.repeat(64),
    expiresAt: '2099-01-02T03:04:05.000Z',
  }
}

test('BrowserPane port click navigates directly and binds the lane; history stays unavailable', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const urlInput = pane.getByRole('textbox', { name: 'URL' })
  await expect(urlInput).toHaveValue('http://localhost:5173/initial')
  await expect(urlInput).not.toBeFocused()
  // One page visited: nothing to go back or forward to yet.
  await expect(pane.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
  await expect(pane.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled()
  await expect(pane.getByRole('button', { name: 'Open in system browser' })).toHaveCount(0)
  await expect(pane.getByRole('button', { name: /Annotate preview/ })).toHaveCount(0)

  await devTool(pane, 'Lanes and ports')
  const portRow = pane.getByRole('button', { name: /localhost:5173/ })
  await expect(portRow).toBeEnabled()
  await portRow.click()

  const navigationCommands = () =>
    page.evaluate(() =>
      window.browserPaneHarness
        .report()
        .commands.filter((command) => command.operation === 'dev.browser.navigate')
    )
  await expect.poll(async () => (await navigationCommands()).length).toBe(1)
  expect(await navigationCommands()).toEqual([
    {
      operation: 'dev.browser.navigate',
      body: {
        browserLaneId: 'browser-pane-fixture-lane',
        expectedGeneration: 7,
        url: 'http://localhost:5173/nested/page?mode=preview#details',
      },
      resource: {
        kind: 'browser_lane',
        id: 'browser-pane-fixture-lane',
        generation: 7,
      },
    },
  ])
  await expect(urlInput).toHaveValue('http://localhost:5173/nested/page?mode=preview#details')

  await pane.getByRole('button', { name: 'Reload' }).click()
  await expect.poll(async () => (await navigationCommands()).length).toBe(2)
  expect((await navigationCommands())[1]).toMatchObject({
    operation: 'dev.browser.navigate',
    body: {
      browserLaneId: 'browser-pane-fixture-lane',
      expectedGeneration: 7,
      url: 'http://localhost:5173/nested/page?mode=preview#details',
    },
    resource: {
      kind: 'browser_lane',
      id: 'browser-pane-fixture-lane',
      generation: 7,
    },
  })
})

test('synthetic BrowserPane preview exposes tooltips and supports pointer and keyboard movement', async ({
  page,
}) => {
  // This harness supplies a deterministic fake DevRuntimeService. It verifies
  // UI interaction and geometry, not a packaged browser lane or native runtime.
  const pane = await mountBrowserPane(page)
  await pickBrowserMenuItem(pane, 'More browser actions', 'Float preview')

  const preview = page.getByRole('region', {
    name: 'Browser preview',
    exact: true,
  })
  await expect(preview).toBeVisible()
  await expect.poll(async () => (await preview.boundingBox())?.width ?? 0).toBeGreaterThan(100)

  // The float remount re-homes the pane under the stationary pointer, which
  // opens a pane-edge tooltip synthetically; its card overlaps the header
  // controls until the pointer genuinely leaves, so park the pointer on
  // neutral ground and let the tooltip dismiss before hovering the header.
  await page.mouse.move(640, 450)
  await expect(page.getByRole('tooltip')).toHaveCount(0)

  const move = page.getByRole('button', { name: 'Move Browser preview' })
  await move.hover()
  await expect(
    page.getByRole('tooltip', {
      name: 'Move Browser preview. Use arrow keys to adjust its position.',
    })
  ).toHaveText('Move Browser preview. Use arrow keys to adjust its position.')
  const beforeMove = await preview.boundingBox()
  expect(beforeMove).not.toBeNull()
  await move.focus()
  await page.keyboard.press('ArrowLeft')
  await expect.poll(async () => (await preview.boundingBox())?.x ?? 0).toBeLessThan(beforeMove!.x)

  const beforePointerMove = await preview.boundingBox()
  const moveBounds = await move.boundingBox()
  expect(beforePointerMove).not.toBeNull()
  expect(moveBounds).not.toBeNull()
  await page.mouse.move(
    moveBounds!.x + moveBounds!.width / 2,
    moveBounds!.y + moveBounds!.height / 2
  )
  await page.mouse.down()
  await page.mouse.move(
    moveBounds!.x + moveBounds!.width / 2 - 20,
    moveBounds!.y + moveBounds!.height / 2 + 15
  )
  await page.mouse.up()
  await expect
    .poll(async () => (await preview.boundingBox())?.x ?? 0)
    .toBeLessThan(beforePointerMove!.x)
  await expect
    .poll(async () => (await preview.boundingBox())?.y ?? 0)
    .toBeGreaterThan(beforePointerMove!.y)

  const resize = page.getByRole('button', {
    name: 'Resize Browser preview east',
  })
  await resize.hover()
  await expect(
    page.getByRole('tooltip', {
      name: 'Resize Browser preview from the east edge. Use arrow keys to resize.',
    })
  ).toHaveText('Resize Browser preview from the east edge. Use arrow keys to resize.')
  const beforeResize = await preview.boundingBox()
  expect(beforeResize).not.toBeNull()
  await resize.focus()
  await page.keyboard.press('ArrowRight')
  await expect
    .poll(async () => (await preview.boundingBox())?.width ?? 0)
    .toBeGreaterThan(beforeResize!.width)

  const beforePointerResize = await preview.boundingBox()
  const resizeBounds = await resize.boundingBox()
  expect(beforePointerResize).not.toBeNull()
  expect(resizeBounds).not.toBeNull()
  await page.mouse.move(
    resizeBounds!.x + resizeBounds!.width / 2,
    resizeBounds!.y + resizeBounds!.height / 2
  )
  await page.mouse.down()
  await page.mouse.move(
    resizeBounds!.x + resizeBounds!.width / 2 + 20,
    resizeBounds!.y + resizeBounds!.height / 2
  )
  await page.mouse.up()
  await expect
    .poll(async () => (await preview.boundingBox())?.width ?? 0)
    .toBeGreaterThan(beforePointerResize!.width)

  await page.getByRole('button', { name: 'Close Browser preview' }).click()
  await expect(preview).toHaveCount(0)
})

test('MiniPreview projects the designed lane label and its header contains the Move control', async ({
  page,
}) => {
  // The harness's default fixture lane is `task_owned` on the wire; the
  // summary must show the designed label, never the raw kind, and the
  // published header band must contain its own Move control instead of the
  // control overflowing the fixed-height band.
  const pane = await mountBrowserPane(page)
  await pickBrowserMenuItem(pane, 'More browser actions', 'Float preview')

  const frame = page.locator('section[aria-label="Browser preview"]')
  await expect(frame).toBeVisible()
  await expect(frame).toContainText('Mirroring Task-owned agent')
  await expect(frame).not.toContainText('task_owned')

  const header = frame.locator('> header')
  const move = frame.getByRole('button', { name: 'Move Browser preview' })
  const headerBox = await header.boundingBox()
  const moveBox = await move.boundingBox()
  expect(headerBox).not.toBeNull()
  expect(moveBox).not.toBeNull()
  expect(moveBox!.y).toBeGreaterThanOrEqual(headerBox!.y - 0.5)
  expect(moveBox!.y + moveBox!.height).toBeLessThanOrEqual(headerBox!.y + headerBox!.height + 0.5)
})

test('BrowserPane sizes the lane from the free-size bar and hands the pane back on a second press', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const log = viewportCommandLog(page)
  const commands = () => log.commands()

  await log.mark()
  const bar = await freeSize(pane)
  await expect.poll(async () => (await commands()).length).toBe(1)
  expect((await commands())[0].body).toMatchObject({
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await bar.getByRole('combobox', { name: 'Device' }).selectOption('phone')
  await expect.poll(async () => (await commands()).length).toBe(2)
  expect((await commands())[1].body).toMatchObject({
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
  })

  const width = bar.getByRole('spinbutton', { name: 'Width' })
  await width.fill('500')
  await width.blur()
  await expect.poll(async () => (await commands()).length).toBe(3)
  expect((await commands())[2].body).toMatchObject({ width: 500, height: 844 })

  // The zoom only scales the drawn page: the lane keeps its size.
  await bar.getByRole('combobox', { name: 'Zoom' }).selectOption('2')
  await page.waitForTimeout(300)
  expect(await commands()).toHaveLength(3)

  // A second press hands the page back the pane's own size.
  await pane.getByRole('button', { name: 'Free size', exact: true }).click()
  await expect(bar).toHaveCount(0)
  await expect.poll(async () => (await commands()).length).toBe(4)
  expect((await commands())[3].body).toMatchObject({
    deviceScaleFactor: 1,
    mobile: false,
  })
  expect((await commands())[3].body).not.toMatchObject({
    width: 500,
    height: 844,
  })
})

test('BrowserPane keeps the left edge of a page zoomed wider than the pane', async ({ page }) => {
  const pane = await mountBrowserPane(page)
  await page.setViewportSize({ width: 430, height: 860 })
  await freeSize(pane)
  // This fixture streams no frame, so the page a 200% zoom draws stands in for one.
  const edges = await pane.locator('.dev-browser__viewport').evaluate((viewport) => {
    const frame = document.createElement('div')
    frame.className = 'dev-browser__page'
    frame.style.cssText = '--page-width: 2880px; --page-height: 1800px'
    viewport.setAttribute('data-zoomed', '')
    viewport.replaceChildren(frame)
    viewport.scrollLeft = 0
    const drawn = frame.getBoundingClientRect()
    return { left: drawn.left - viewport.getBoundingClientRect().left, width: drawn.width }
  })
  expect(edges).toEqual({ left: 0, width: 2880 })
})

test('BrowserPane gives a lane picked while free size is on the same size', async ({ page }) => {
  const pane = await mountBrowserPane(page, '?lanes=multiple')
  const log = viewportCommandLog(page)
  const commands = () => log.commands()

  await log.mark()
  await freeSize(pane)
  await expect.poll(async () => (await commands()).length).toBe(1)
  expect((await commands())[0].body).toMatchObject({
    browserLaneId: 'browser-pane-fixture-lane',
    width: 1440,
    height: 900,
  })

  await devTool(pane, 'Lanes and ports')
  const laneButtons = pane.getByRole('group', { name: 'Browser lanes' }).getByRole('button')
  await laneButtons.nth(1).click()
  await expect(laneButtons.nth(1)).toHaveAttribute('aria-current', 'true')
  await expect.poll(async () => (await commands()).length).toBe(2)
  expect((await commands())[1].body).toMatchObject({
    browserLaneId: 'browser-pane-fixture-lane-2',
    width: 1440,
    height: 900,
  })
})

test('BrowserPane refreshes before surfacing a stale viewport generation error', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const log = viewportCommandLog(page)
  await log.mark()
  const requestId = await page.evaluate(() => window.browserPaneHarness.deferNextViewport())
  await freeSize(pane)
  await expect.poll(async () => (await log.commands()).length).toBe(1)

  await page.evaluate(() => window.browserPaneHarness.advanceLaneGeneration())
  await page.evaluate(({ id, error }) => window.browserPaneHarness.rejectViewport(id, error), {
    id: requestId,
    error: {
      code: 'stale_generation',
      message: 'browser lane generation moved',
      retryable: false,
    },
  })

  await devTool(pane, 'Lanes and ports')
  await expect(pane.locator('[data-lane-generation="8"]')).toBeVisible()
  await expect(errorToasts(page)).toHaveCount(0)
})

test('BrowserPane preserves a newer command error while refreshing a stale viewport lane', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const log = viewportCommandLog(page)
  await log.mark()
  const requestId = await page.evaluate(() => window.browserPaneHarness.deferNextViewport())
  await freeSize(pane)
  await expect.poll(async () => (await log.commands()).length).toBe(1)

  await page.evaluate(() => window.browserPaneHarness.deferLaneListRefresh())
  await page.evaluate(() => window.browserPaneHarness.advanceLaneGeneration())
  await page.evaluate(({ id, error }) => window.browserPaneHarness.rejectViewport(id, error), {
    id: requestId,
    error: {
      code: 'stale_generation',
      message: 'browser lane generation moved',
      retryable: false,
    },
  })
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          window.browserPaneHarness
            .report()
            .commands.filter((command) => command.operation === 'dev.browser.lanes').length
      )
    )
    .toBe(2)

  await page.evaluate(() =>
    window.browserPaneHarness.failNextLaneControl({
      code: 'invalid_state',
      message: 'newer lane control failure',
      retryable: false,
    })
  )
  await devTool(pane, 'Lanes and ports')
  await pane.getByRole('button', { name: 'Release capture (Esc)' }).click()
  await expect(toasts(page)).toContainText('newer lane control failure')

  await page.evaluate(() => window.browserPaneHarness.resolvePendingLaneList())
  await expect(toasts(page)).toContainText('newer lane control failure')
})

test('DevicesPane shows host-reported capability guidance and omits unapplied preset controls', async ({
  page,
}) => {
  const pane = await mountDevicesPane(page)

  await expect(pane).toContainText('Xcode Simulator tools are unavailable.')
  await expect(pane).not.toContainText('Android SDK not found.')
  await expect(pane.getByRole('button', { name: 'iPhone 15 Pro' })).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Rotate' })).toHaveCount(0)
  await expect(pane).toContainText('Set viewport size in the Browser pane.')

  const capabilities = await page.evaluate(() =>
    window.browserPaneHarness
      .report()
      .commands.filter((command) => command.operation === 'dev.device.capabilities')
  )
  expect(capabilities).toHaveLength(1)
})

/** Where the text of each node starts, not its box. */
function textLefts(nodes: Element[]): number[] {
  return nodes.map((node) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    return Math.round(range.getBoundingClientRect().left)
  })
}

test('DevicesPane starts its hints and its button in line with their headings', async ({
  page,
}) => {
  const pane = await mountDevicesPane(page)
  await expect(pane).toContainText('Xcode Simulator tools are unavailable.')
  const list = pane.locator('.dev-devices__list')
  const headings = await list.locator(':scope > [data-slot="text"]').evaluateAll(textLefts)
  const hints = await list.locator(':scope > .dev-terminal-muted').evaluateAll(textLefts)
  const button = await list
    .getByRole('button')
    .first()
    .evaluate((node) => Math.round(node.getBoundingClientRect().left))
  expect(headings.length).toBeGreaterThan(1)
  expect(hints.length).toBeGreaterThan(1)
  expect(new Set([...headings, ...hints, button]).size).toBe(1)
})

test('DevicesPane distinguishes installed toolchains with no devices from missing toolchains', async ({
  page,
}) => {
  const pane = await mountDevicesPane(page, '&capabilities=available')

  await expect(pane).not.toContainText('Xcode Simulator tools are unavailable.')
  await expect(pane).not.toContainText('Android SDK not found.')
  await expect(pane.getByText('No devices found.')).toHaveCount(2)
})

test('DevicesPane does not show an empty state before inventory loads', async ({ page }) => {
  const pendingPane = await mountDevicesPane(page, '&capabilities=available&inventory=pending')
  await expect(pendingPane.getByRole('status', { name: 'Loading device inventory' })).toBeVisible()
  await expect(pendingPane.getByText('No devices found.')).toHaveCount(0)
  await page.evaluate(() => window.browserPaneHarness.resolvePendingInventory())
  await expect(pendingPane.getByText('No devices found.')).toHaveCount(2)
})

test('DevicesPane reports inventory errors without showing a false empty state', async ({
  page,
}) => {
  const failedPane = await mountDevicesPane(page, '&capabilities=available&inventory=failed')
  await expect(failedPane).toContainText('Device inventory could not be loaded.')
  await expect(failedPane.getByText('No devices found.')).toHaveCount(0)
})

test('DevicesPane keeps a simulator action on its row content line at utility-dock widths', async ({
  page,
}) => {
  // Every default utility dock size (240..512, the top of the step list being
  // the shared default) — plus the widths between the steps and just above the
  // 448px shared list-row stacking breakpoint — must keep the device row's
  // Start control inline (matching the wide layout) instead of dropping it
  // under the stacked text block. The dock width is pinned on the harness
  // root so each step is exercised exactly, not whatever the viewport hands
  // the pane.
  const pane = await mountDevicesPane(page, '&capabilities=available&inventory=devices')
  for (const dockWidth of [240, 288, 336, 384, 420, 448, 480, 512, 600]) {
    await page.setViewportSize({ width: dockWidth + 40, height: 900 })
    await page.evaluate((width) => {
      const root = document.getElementById('harness-root')
      if (root) {
        root.style.width = `${width}px`
        root.style.maxWidth = `${width}px`
      }
    }, dockWidth)
    const row = pane.locator('[data-stack-trailing="never"]', {
      hasText: 'iPhone 16 Pro (iOS 18.2)',
    })
    await expect(row).toBeVisible()
    const geometry = await row.evaluate((element) => {
      const label = element.querySelector<HTMLElement>("[data-slot='list-row-label']")
      const description = element.querySelector<HTMLElement>("[data-slot='list-row-description']")
      const button = element.querySelector<HTMLButtonElement>('button')
      if (!label || !description || !button) throw new Error('row structure is missing slots')
      return {
        buttonTop: button.getBoundingClientRect().top,
        buttonBottom: button.getBoundingClientRect().bottom,
        labelBottom: label.getBoundingClientRect().bottom,
        descriptionTop: description.getBoundingClientRect().top,
        rowTop: element.getBoundingClientRect().top,
        whiteSpace: getComputedStyle(button).whiteSpace,
      }
    })
    // The action shares the content line: it starts with the row (not below
    // the stacked text) and spans across the description line instead of
    // under it.
    expect(geometry.buttonTop, `dock width ${dockWidth}`).toBeLessThan(geometry.descriptionTop)
    expect(geometry.buttonBottom, `dock width ${dockWidth}`).toBeLessThan(geometry.labelBottom)
    expect(geometry.whiteSpace, `dock width ${dockWidth}`).toBe('nowrap')
  }
})

test('a simulator row keeps its glyph, text and Start button on one centre line', async ({
  page,
}) => {
  const pane = await mountDevicesPane(page, '&capabilities=available&inventory=devices')
  for (const dockWidth of [288, 336, 420]) {
    await page.setViewportSize({ width: dockWidth + 40, height: 900 })
    await page.evaluate((width) => {
      const root = document.getElementById('harness-root')
      if (root) {
        root.style.width = `${width}px`
        root.style.maxWidth = `${width}px`
      }
    }, dockWidth)
    const row = pane.locator('[data-stack-trailing="never"]', {
      hasText: 'iPhone 16 Pro (iOS 18.2)',
    })
    await row.hover()
    const centres = await row.evaluate((element) => {
      const middle = (selector: string) => {
        const box = element.querySelector<HTMLElement>(selector)?.getBoundingClientRect()
        if (!box) throw new Error(`row slot ${selector} is missing`)
        return box.top + box.height / 2
      }
      const bounds = element.getBoundingClientRect()
      return {
        row: bounds.top + bounds.height / 2,
        glyph: middle("[data-slot='list-row-leading']"),
        text: middle("[data-slot='list-row-label']"),
        button: middle('button'),
      }
    })
    for (const part of ['glyph', 'text', 'button'] as const)
      expect(
        Math.abs(centres[part] - centres.row),
        `${part} at dock width ${dockWidth}`
      ).toBeLessThan(2)
  }
})

test('the Agents tab Machines section pads its content like its neighbouring sections', async ({
  page,
}) => {
  await page.setViewportSize({ width: 376, height: 700 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(`${BROWSER_PANE_HARNESS_PATH}?pane=machines`)
  await page.addScriptTag({
    type: 'module',
    content: browserPaneHarnessModuleSource(),
  })
  const content = page.getByTestId('utility-content')
  const section = content.getByRole('region', { name: 'Machines' })
  await expect(section).toBeVisible()
  await expect(section.getByText('build-box').first()).toBeVisible()
  const insets = await section.evaluate((element) => {
    const edge = element.parentElement!.getBoundingClientRect()
    const first = element.querySelector<HTMLElement>('strong')!.getBoundingClientRect()
    const addButton = element.querySelector<HTMLElement>('button')!.getBoundingClientRect()
    const last = element.lastElementChild!.getBoundingClientRect()
    return {
      left: first.left - edge.left,
      top: first.top - edge.top,
      right: edge.right - Math.max(addButton.right, last.right),
    }
  })
  // The Agents status section above it is inset 8px; the Machines heading and
  // rows must not touch the rail or the top of the panel.
  expect(insets.left).toBeGreaterThanOrEqual(8)
  expect(insets.top).toBeGreaterThanOrEqual(8)
  expect(insets.right).toBeGreaterThanOrEqual(8)
})

test('BrowserPane inspects a CSS selector on the active page with a generation-bound command', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH, (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(BROWSER_PANE_HARNESS_PATH)
  await page.addScriptTag({
    type: 'module',
    content: browserPaneHarnessModuleSource(),
  })

  const pane = page.getByRole('region', { name: 'Browser' })
  await devTool(pane, 'Inspect')
  const selector = pane.getByRole('textbox', { name: 'CSS selector' })
  const inspect = pane.getByRole('button', { name: 'Inspect selector' })
  await expect(pane).toBeVisible()
  await expect(inspect).toBeDisabled()

  await selector.fill('button[data-action="send"]')
  await expect(inspect).toBeEnabled()
  await inspect.click()

  const inspections = () =>
    page.evaluate(() =>
      window.browserPaneHarness
        .report()
        .commands.filter((command) => command.operation === 'dev.browser.inspect')
    )
  await expect.poll(async () => (await inspections()).length).toBe(1)
  expect(await inspections()).toEqual([
    {
      operation: 'dev.browser.inspect',
      body: {
        browserLaneId: 'browser-pane-fixture-lane',
        expectedGeneration: 7,
        targetId: 'browser-pane-fixture-target',
        selector: 'button[data-action="send"]',
      },
      resource: {
        kind: 'browser_lane',
        id: 'browser-pane-fixture-lane',
        generation: 7,
      },
    },
  ])

  const result = pane.getByRole('status', { name: 'Inspection result' })
  await expect(result).toContainText('button')
  await expect(result).toContainText('Submit request')
  await expect(result).toContainText('x 12 · y 24 · width 80 · height 32')

  await freeSize(pane)
  await expect(result).toHaveCount(0)
})

test('BrowserPane renders screenshot reference metadata and exact host redaction classification only', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextScreenshot())
  await captureScreenshot(pane)
  await expectScreenshotEnabled(pane, false)
  await page.evaluate(({ id, ref }) => window.browserPaneHarness.resolveScreenshot(id, ref), {
    id: deferredId,
    ref: screenshotReference('00000000-0000-4000-8000-000000000001'),
  })

  const result = pane.getByRole('status', { name: 'Screenshot result' })
  await expect(result).toContainText('Reference: 00000000-0000-4000-8000-000000000001')
  await expect(result).toContainText('Dimensions: 1280 × 720')
  await expect(result).toContainText('Content type: image/png')
  await expect(result).toContainText('Expires: 2099-01-02T03:04:05.000Z')
  await expect(result).toContainText('Redacted: false')
  await expect(result.locator('img')).toHaveCount(0)
  await expect(result).not.toContainText('987654')
  await expect(result).not.toContainText('byteLength')

  const commands = await page.evaluate(() =>
    window.browserPaneHarness
      .report()
      .commands.filter((command) => command.operation === 'dev.browser.screenshot')
  )
  expect(commands).toHaveLength(1)
  expect(commands[0]).toMatchObject({
    body: {
      browserLaneId: 'browser-pane-fixture-lane',
      expectedGeneration: 7,
      targetId: 'browser-pane-fixture-target',
      format: 'png',
    },
    resource: {
      kind: 'browser_lane',
      id: 'browser-pane-fixture-lane',
      generation: 7,
    },
  })

  await pane.getByRole('button', { name: 'Reload' }).click()
  await expect(result).toHaveCount(0)
})

test('BrowserPane ignores a late screenshot success after lane generation changes and accepts a fresh capture', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextScreenshot())
  await captureScreenshot(pane)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          window.browserPaneHarness
            .report()
            .commands.filter((command) => command.operation === 'dev.browser.screenshot').length
      )
    )
    .toBe(1)

  await devTool(pane, 'Lanes and ports')
  await pane.getByRole('button', { name: 'Release capture (Esc)' }).click()
  await expect(pane.locator('[data-lane-generation="8"]')).toBeVisible()
  await page.evaluate(({ id, ref }) => window.browserPaneHarness.resolveScreenshot(id, ref), {
    id: deferredId,
    ref: screenshotReference('00000000-0000-4000-8000-000000000008'),
  })
  await expect(pane.getByRole('status', { name: 'Screenshot result' })).toHaveCount(0)

  await captureScreenshot(pane)
  await expect(pane.getByRole('status', { name: 'Screenshot result' })).toContainText(
    'Reference: 00000000-0000-4000-8000-000000000001'
  )
})

test('BrowserPane ignores a late screenshot error after lane generation changes', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextScreenshot())
  await captureScreenshot(pane)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          window.browserPaneHarness
            .report()
            .commands.filter((command) => command.operation === 'dev.browser.screenshot').length
      )
    )
    .toBe(1)

  await devTool(pane, 'Lanes and ports')
  await pane.getByRole('button', { name: 'Release capture (Esc)' }).click()
  await expect(pane.locator('[data-lane-generation="8"]')).toBeVisible()
  await page.evaluate(({ id, error }) => window.browserPaneHarness.rejectScreenshot(id, error), {
    id: deferredId,
    error: {
      code: 'stale_generation',
      retryable: false,
      message: 'capture belongs to the previous lane generation',
    },
  })
  await expect(errorToasts(page)).toHaveCount(0)

  await captureScreenshot(pane)
  await expect(pane.getByRole('status', { name: 'Screenshot result' })).toContainText(
    'Reference: 00000000-0000-4000-8000-000000000001'
  )
})

test('BrowserPane keeps the latest screenshot result visible while a newer capture is busy', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  await captureScreenshot(pane)

  const result = pane.getByRole('status', { name: 'Screenshot result' })
  await expect(result).toContainText('Reference: 00000000-0000-4000-8000-000000000001')
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextScreenshot())
  await captureScreenshot(pane)
  await expect(result).toContainText('Reference: 00000000-0000-4000-8000-000000000001')
  await expectScreenshotEnabled(pane, false)
  await expect(result).toHaveAttribute('aria-busy', 'true')

  await page.evaluate(({ id, ref }) => window.browserPaneHarness.resolveScreenshot(id, ref), {
    id: deferredId,
    ref: screenshotReference('00000000-0000-4000-8000-000000000009', true),
  })
  await expectScreenshotEnabled(pane)
  await expect(result).toContainText('Reference: 00000000-0000-4000-8000-000000000009')
  await expect(result).toContainText('Redacted: true')
  await expect(result).not.toContainText('Reference: 00000000-0000-4000-8000-000000000001')
})

test('BrowserPane recovers from a typed screenshot host error', async ({ page }) => {
  const pane = await mountBrowserPane(page)
  await page.evaluate(() =>
    window.browserPaneHarness.failNextScreenshot({
      code: 'capability_unavailable',
      retryable: true,
      message: 'screenshot capture is unavailable on this lane',
    })
  )
  await captureScreenshot(pane)
  await expect(toasts(page)).toContainText(
    'capability_unavailable: screenshot capture is unavailable on this lane'
  )

  await captureScreenshot(pane)
  await expect(errorToasts(page)).toHaveCount(0)
  await expect(pane.getByRole('status', { name: 'Screenshot result' })).toContainText(
    'Reference: 00000000-0000-4000-8000-000000000001'
  )
})

test('BrowserPane clears screenshot metadata when the emulated viewport changes', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  await captureScreenshot(pane)
  const result = pane.getByRole('status', { name: 'Screenshot result' })
  await expect(result).toBeVisible()

  await freeSize(pane)
  await expect(result).toHaveCount(0)
})

test('BrowserPane invalidates a pending screenshot on unmount', async ({ page }) => {
  const pane = await mountBrowserPane(page)
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextScreenshot())
  await captureScreenshot(pane)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          window.browserPaneHarness
            .report()
            .commands.filter((command) => command.operation === 'dev.browser.screenshot').length
      )
    )
    .toBe(1)

  await page.evaluate(() => window.browserPaneHarness.unmount())
  await page.evaluate(({ id, ref }) => window.browserPaneHarness.resolveScreenshot(id, ref), {
    id: deferredId,
    ref: screenshotReference('00000000-0000-4000-8000-000000000010'),
  })
  await expect(pane).toHaveCount(0)
})

// ── #718: the annotation surface ─────────────────────────────────────────────

async function mountAnnotateSurface(page: import('@playwright/test').Page, query = '') {
  const pane = await mountBrowserPane(page, query)
  await pickBrowserMenuItem(pane, 'More browser actions', 'Annotate frame')
  const annotate = pane.getByRole('region', { name: 'Annotate frame' })
  await expect(annotate).toBeVisible()
  const surface = annotate.getByRole('application', {
    name: /Annotate frame for/,
  })
  await expect(surface).toBeVisible()
  return { pane, annotate, surface }
}

async function dragRegion(
  page: import('@playwright/test').Page,
  surface: import('@playwright/test').Locator,
  from: { x: number; y: number },
  to: { x: number; y: number }
) {
  const box = (await surface.boundingBox())!
  await page.mouse.move(box.x + box.width * from.x, box.y + box.height * from.y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * to.x, box.y + box.height * to.y)
  await page.mouse.up()
}

const annotateCommands = (page: import('@playwright/test').Page) =>
  page.evaluate(() =>
    window.browserPaneHarness
      .report()
      .commands.filter((command) => command.operation === 'dev.browser.annotate')
  )

test('BrowserPane can annotate a visible frame while the lane is agent-owned', async ({ page }) => {
  const { annotate, surface } = await mountAnnotateSurface(page, '?owner=agent')
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 })
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()

  await expect(annotationToast(page)).toContainText('annotation 00000000')
  const commands = await annotateCommands(page)
  expect(commands).toHaveLength(1)
  expect(commands[0].resource).toEqual({
    kind: 'browser_lane',
    id: 'browser-pane-fixture-lane',
    generation: 7,
  })
})

test('BrowserPane shows the whole annotate form while free size is on', async ({ page }) => {
  const pane = await mountBrowserPane(page)
  await page.setViewportSize({ width: 430, height: 860 })
  await freeSize(pane)
  // A real lane's page brings its own height along; this fixture streams no frame.
  await pane.locator('.dev-browser__viewport').evaluate((viewport) => {
    const frame = document.createElement('div')
    frame.className = 'dev-browser__page'
    frame.style.cssText = '--page-width: 1440px; --page-height: 900px'
    viewport.replaceChildren(frame)
  })
  await pickBrowserMenuItem(pane, 'More browser actions', 'Annotate frame')
  const annotate = pane.getByRole('region', { name: 'Annotate frame' })
  await expect(annotate.getByRole('button', { name: 'Submit annotation' })).toBeInViewport({
    ratio: 1,
  })
})

test('BrowserPane submits a dragged region bound to lane, target, and generation', async ({
  page,
}) => {
  const { annotate, surface } = await mountAnnotateSurface(page)
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 })

  const draft = annotate.getByRole('status').filter({ hasText: /Region at/ })
  await expect(draft).toContainText('Region at 20,20')

  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextAnnotate())
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  await expect(annotate.getByRole('button', { name: 'Region (R)', exact: true })).toBeDisabled()
  await expect(annotate.getByRole('button', { name: 'Note (N)', exact: true })).toBeDisabled()
  await surface.press('Enter')
  await surface.press('ArrowRight')
  await expect(draft).toContainText('Region at 20,20')

  const commands = await annotateCommands(page)
  expect(commands).toHaveLength(1)
  expect(commands[0].body.browserLaneId).toBe('browser-pane-fixture-lane')
  expect(commands[0].body.expectedGeneration).toBe(7)
  expect(commands[0].body.targetId).toBe('browser-pane-fixture-target')
  const annotation = commands[0].body.annotation as Record<string, unknown>
  expect(annotation.kind).toBe('rect')
  expect(annotation.targetId).toBe('browser-pane-fixture-target')
  expect(annotation.x).toBeCloseTo(0.2, 2)
  expect(annotation.y).toBeCloseTo(0.2, 2)
  expect(annotation.width).toBeCloseTo(0.4, 2)
  expect(annotation.height).toBeCloseTo(0.3, 2)
  expect(commands[0].resource).toEqual({
    kind: 'browser_lane',
    id: 'browser-pane-fixture-lane',
    generation: 7,
  })

  await page.evaluate(
    (id) =>
      window.browserPaneHarness.resolveAnnotate(id, {
        targetId: 'browser-pane-fixture-target',
        kind: 'rect',
        x: 0.2,
        y: 0.2,
        width: 0.4,
        height: 0.3,
        id: '00000000-0000-4000-8000-00000000a001',
        screenshotId: '00000000-0000-4000-8000-00000000b002',
        createdAt: '2099-01-01T00:00:00.000Z',
      }),
    deferredId
  )
  const result = annotationToast(page)
  await expect(result).toContainText('annotation 00000000')
  await expect(result).toContainText('screenshot 00000000')
  await expect(result.locator('img')).toHaveCount(0)

  // Successful completion must release the pending gate for the next draft.
  await dragRegion(page, surface, { x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 })
  await expect(annotate.getByRole('button', { name: 'Submit annotation' })).toBeEnabled()
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  await expect.poll(async () => (await annotateCommands(page)).length).toBe(2)
})

test('BrowserPane starts and adjusts an annotation without a pointer', async ({ page }) => {
  const { surface } = await mountAnnotateSurface(page)
  await surface.focus()
  await surface.press('Space')
  await surface.press('ArrowRight')
  await surface.press('Enter')
  await expect.poll(async () => (await annotateCommands(page)).length).toBe(1)
  const commands = await annotateCommands(page)
  const annotation = commands[0].body.annotation as Record<string, number | string>
  expect(annotation.kind).toBe('rect')
  expect(annotation.x).toBeCloseTo(0.26, 2)
  expect(annotation.y).toBeCloseTo(0.25, 2)
  expect(annotation.width).toBeCloseTo(0.5, 2)
  expect(annotation.height).toBeCloseTo(0.5, 2)
})

test('BrowserPane ignores a cancelled annotation failure and accepts a new draft', async ({
  page,
}) => {
  const { annotate, surface } = await mountAnnotateSurface(page)
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 })
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextAnnotate())
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  // The click returns before the pane's command reaches the harness; reject only once it is pending.
  await expect.poll(async () => (await annotateCommands(page)).length).toBe(1)
  await surface.press('Escape')
  await page.evaluate(
    (id) =>
      window.browserPaneHarness.rejectAnnotate(id, {
        code: 'invalid_state',
        retryable: false,
        message: 'Obsolete annotation failed',
      }),
    deferredId
  )

  await dragRegion(page, surface, { x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 })
  await expect(errorToasts(page)).toHaveCount(0)
  await expect(annotate.getByRole('button', { name: 'Submit annotation' })).toBeEnabled()
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  await expect.poll(async () => (await annotateCommands(page)).length).toBe(2)
})

test('BrowserPane adjusts a region with arrow keys and submits with Enter', async ({ page }) => {
  const { annotate, surface } = await mountAnnotateSurface(page)
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.5, y: 0.5 })
  await surface.press('ArrowRight')
  await surface.press('ArrowDown')
  await surface.press('Shift+ArrowRight')

  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  const commands = await annotateCommands(page)
  expect(commands).toHaveLength(1)
  const annotation = commands[0].body.annotation as Record<string, number>
  expect(annotation.x).toBeCloseTo(0.21, 2)
  expect(annotation.y).toBeCloseTo(0.21, 2)
  expect(annotation.width).toBeCloseTo(0.31, 2)
  expect(annotation.height).toBeCloseTo(0.3, 2)
})

test('BrowserPane discards the pending annotation on Escape and exits on the second press', async ({
  page,
}) => {
  const { pane, annotate, surface } = await mountAnnotateSurface(page)
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 })
  await expect(annotate.getByRole('status').filter({ hasText: /Region at/ })).toBeVisible()

  await surface.press('Escape')
  await expect(annotate.getByRole('status').filter({ hasText: /No region marked/ })).toBeVisible()
  await expect(annotate.getByRole('button', { name: 'Submit annotation' })).toBeDisabled()
  expect(await annotateCommands(page)).toHaveLength(0)

  await surface.press('Escape')
  await expect(annotate).toHaveCount(0)
  // Focus returns to the More menu the annotation was started from.
  await expect(pane.getByRole('button', { name: 'More browser actions' })).toBeFocused()
})

test('BrowserPane discards a pending draft through the discard control without a command', async ({
  page,
}) => {
  const { annotate, surface } = await mountAnnotateSurface(page)
  await dragRegion(page, surface, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.6 })
  await annotate.getByRole('button', { name: 'Discard draft' }).click()
  await expect(annotate.getByRole('status').filter({ hasText: /No region marked/ })).toBeVisible()
  await expect(annotate.getByRole('button', { name: 'Submit annotation' })).toBeDisabled()
  expect(await annotateCommands(page)).toHaveLength(0)
})

test('BrowserPane anchors a note with text and submits it as a text annotation', async ({
  page,
}) => {
  const { annotate, surface } = await mountAnnotateSurface(page)
  await annotate.getByRole('button', { name: 'Note (N)' }).click()
  await page.mouse.click(
    (await surface.boundingBox())!.x + 64,
    (await surface.boundingBox())!.y + 48
  )
  await annotate.getByRole('textbox', { name: 'Note text' }).fill('Badge overlaps the heading')
  await annotate.getByRole('textbox', { name: 'Note text' }).press('Enter')

  const commands = await annotateCommands(page)
  expect(commands).toHaveLength(1)
  const annotation = commands[0].body.annotation as Record<string, unknown>
  expect(annotation.kind).toBe('text')
  expect(annotation.text).toBe('Badge overlaps the heading')
  expect(annotation.x).toBeGreaterThan(0)
  expect(annotation.y).toBeGreaterThan(0)
})

test('BrowserPane reports a typed annotate failure without clearing the draft', async ({
  page,
}) => {
  const { annotate, surface } = await mountAnnotateSurface(page)
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 })
  const deferredId = await page.evaluate(() => window.browserPaneHarness.deferNextAnnotate())
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  // The click returns before the pane's command reaches the harness; reject only once it is pending.
  await expect.poll(async () => (await annotateCommands(page)).length).toBe(1)
  await page.evaluate(
    (id) =>
      window.browserPaneHarness.rejectAnnotate(id, {
        code: 'stale_generation',
        message: 'lane generation moved',
        retryable: false,
      }),
    deferredId
  )
  const alert = toasts(page)
  await expect(alert).toContainText('stale_generation')
  await expect(annotate.getByRole('status').filter({ hasText: /Region at/ })).toBeVisible()
})

test('BrowserPane discards a late annotation completion after the canonical session changes', async ({
  page,
}) => {
  const { pane, annotate, surface } = await mountAnnotateSurface(page, '?context-control=enabled')
  await dragRegion(page, surface, { x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 })
  const requestId = await page.evaluate(() => window.browserPaneHarness.deferNextAnnotate())
  await annotate.getByRole('button', { name: 'Submit annotation' }).click()
  await expect.poll(async () => (await annotateCommands(page)).length).toBe(1)

  await page.getByRole('button', { name: 'Switch runtime session' }).click()
  await expect(page.getByTestId('canonical-session')).toHaveText('browser-pane-fixture-session-2')
  await expect(pane.getByRole('region', { name: 'Annotate frame' })).toBeVisible()

  await page.evaluate(
    (id) =>
      window.browserPaneHarness.resolveAnnotate(id, {
        targetId: 'browser-pane-fixture-target',
        kind: 'rect',
        x: 0.2,
        y: 0.2,
        width: 0.4,
        height: 0.3,
        id: '00000000-0000-4000-8000-00000000a001',
        screenshotId: '00000000-0000-4000-8000-00000000b002',
        createdAt: '2099-01-01T00:00:00.000Z',
      }),
    requestId
  )

  await expect(annotationToast(page)).toHaveCount(0)
  await expect(errorToasts(page)).toHaveCount(0)
})

// ── Cookie import (#646): sources → preview → confirm ──────────────────────
// The harness serves decoder-exact fixture replies for the three cookie
// operations (pinned in apps/web/test/browser-pane-cookie-fixtures.test.ts),
// so this lane renders the same wire shapes the packaged app decodes.

function chromeChooseButton(pane: import('@playwright/test').Locator) {
  return pane
    .locator('.dev-browser__diagnostic', { hasText: 'Google Chrome · Default' })
    .getByRole('button', { name: 'Choose domains' })
}

/** Chooses the Chrome profile's example.com and github.com, then asks for the preview. */
async function previewChromeImport(pane: import('@playwright/test').Locator) {
  await chromeChooseButton(pane).click()
  const domains = pane.locator('[aria-label="Domains"]')
  for (const domain of ['example.com', 'github.com']) {
    // The checkbox input is visually hidden; its visible label toggles it.
    await domains
      .locator('label')
      .and(domains.getByText(domain, { exact: true }))
      .click()
    await expect(domains.getByRole('checkbox', { name: domain, exact: true })).toBeChecked()
  }
  await pane.getByRole('button', { name: /^Preview import/ }).click()
}

test('BrowserPane discards a late cookie plan after the canonical session changes', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page, '?context-control=enabled')
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')
  await expect(chromeChooseButton(pane)).toBeEnabled()

  const requestId = await page.evaluate(() => window.browserPaneHarness.deferNextCookiePlan())
  await previewChromeImport(pane)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          window.browserPaneHarness
            .report()
            .commands.filter((command) => command.operation === 'dev.browser.cookieImportPlan')
            .length
      )
    )
    .toBe(1)

  await page.getByRole('button', { name: 'Switch runtime session' }).click()
  await expect(page.getByTestId('canonical-session')).toHaveText('browser-pane-fixture-session-2')
  await expect(chromeChooseButton(pane)).toBeVisible()
  await expect(pane.locator('.dev-browser__cookies-preview')).toHaveCount(0)

  await page.evaluate((id) => window.browserPaneHarness.resolveCookiePlan(id), requestId)
  await expect(pane.locator('.dev-browser__cookies-preview')).toHaveCount(0)
  await expect(pane.getByText('12 cookies to import')).toHaveCount(0)
})

test('BrowserPane does not show a late cookie commit after the lane generation changes', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')
  await previewChromeImport(pane)
  const preview = pane.locator('.dev-browser__cookies-preview')
  await expect(preview).toContainText('12 cookies to import')

  // A closed lane makes this fixture commit succeed if its old response is
  // applied. The subsequent takeover changes generation while that response
  // is held, so the old keyed panel must not publish its result into the new
  // generation's cookie surface.
  await page.evaluate(() => window.browserPaneHarness.closeFixtureLane())
  const requestId = await page.evaluate(() => window.browserPaneHarness.deferNextCookieCommit())
  await pane.getByRole('button', { name: 'Import to this lane' }).click()
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          window.browserPaneHarness
            .report()
            .commands.filter((command) => command.operation === 'dev.browser.cookieImportCommit')
            .length
      )
    )
    .toBe(1)

  // The held response keeps the closed lane it was made with. The pane drops a closed lane, so the
  // lane is open again for the change of generation.
  await page.evaluate(() => window.browserPaneHarness.reopenFixtureLane())
  await devTool(pane, 'Lanes and ports')
  await pane.getByRole('button', { name: 'Release capture (Esc)' }).click()
  await expect(pane.locator('[data-lane-generation="8"]')).toBeVisible()
  await expect(chromeChooseButton(pane)).toBeVisible()
  await expect(pane.locator('.dev-browser__cookies-preview')).toHaveCount(0)

  await page.evaluate((id) => window.browserPaneHarness.resolveCookieCommit(id), requestId)
  await expect(pane.getByText('12 cookies imported · 3 skipped.')).toHaveCount(0)
  await expect(pane.locator('.dev-browser__cookies-preview')).toHaveCount(0)
})

test('BrowserPane cookie import renders typed sources, previews the value-free plan, and commits a stopped lane', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page)
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')

  // One typed row per detected profile; a browser this runtime cannot read is
  // a row that states why, never an absence that reads as "no browsers".
  await expect(pane.getByText('Google Chrome · Default')).toBeVisible()
  const firefoxRow = pane.locator('.dev-browser__diagnostic', {
    hasText: 'Firefox · dev',
  })
  await expect(firefoxRow.getByText('Locked by the browser. Quit it, then reload.')).toBeVisible()
  await expect(firefoxRow.getByRole('button', { name: 'Choose domains' })).toBeDisabled()
  const safariRow = pane.locator('.dev-browser__diagnostic', {
    hasText: 'Safari',
  })
  await expect(safariRow.getByText('Cookie format not supported.')).toBeVisible()
  await expect(safariRow.getByRole('button', { name: 'Choose domains' })).toBeDisabled()

  await expect(chromeChooseButton(pane)).toBeEnabled()
  await previewChromeImport(pane)

  const preview = pane.locator('.dev-browser__cookies-preview')
  await expect(
    preview.getByText('12 cookies to import · 4 cookies replaced · 3 skipped across 2 families.')
  ).toBeVisible()
  await expect(preview.getByText('example.com, github.com')).toBeVisible()
  // The wire plan is value-free and so is the surface: nothing value-shaped
  // may appear anywhere in the preview.
  const previewText = await preview.innerText()
  expect(previewText).not.toMatch(/value|token|secret/i)

  // While the lane engine owns the profile the commit is a typed refusal, and
  // the plan stays on screen so the reader can retry after stopping the lane.
  await pane.getByRole('button', { name: 'Import to this lane' }).click()
  await expect(toasts(page)).toContainText(
    'close the browser lane before importing cookies (lane is ready)'
  )
  await expect(preview).toContainText('12 cookies to import')

  // Stop the lane; the same plan digest then commits.
  await page.evaluate(() => window.browserPaneHarness.closeFixtureLane())
  await pane.getByRole('button', { name: 'Import to this lane' }).click()
  await expect(toasts(page)).toContainText('12 cookies imported · 3 skipped.')
  await expect(preview).toHaveCount(0)

  // The plan binds the lane in its resource; the commit body is exactly the
  // plan id plus digest — the lane never travels in the commit body.
  const commands = await page.evaluate(() => window.browserPaneHarness.report().commands)
  const planCommand = commands.find(
    (command) => command.operation === 'dev.browser.cookieImportPlan'
  )
  expect(planCommand).toMatchObject({
    body: {
      browserLaneId: 'browser-pane-fixture-lane',
      domains: ['example.com', 'github.com'],
      expectedGeneration: 7,
      sourceProfileId: 'chrome:Default',
    },
    resource: {
      kind: 'browser_lane',
      id: 'browser-pane-fixture-lane',
      generation: 7,
    },
  })
  const commitCommands = commands.filter(
    (command) => command.operation === 'dev.browser.cookieImportCommit'
  )
  expect(commitCommands).toHaveLength(2)
  for (const commit of commitCommands) {
    expect(Object.keys(commit.body).toSorted()).toEqual(['planDigest', 'planId'])
    expect(commit.body).toEqual({
      planDigest: fixtureCookiePlanDigest,
      planId: fixtureCookiePlanId,
    })
    expect(commit.resource).toEqual({
      kind: 'browser_lane',
      id: 'browser-pane-fixture-lane',
      generation: 7,
    })
  }
})

test('BrowserPane cookie import surfaces a denied Keychain as typed guidance, never an empty success', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page, '?cookies=keychain')
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')
  await previewChromeImport(pane)

  await expect(toasts(page)).toContainText(
    'Keychain item could not be read; cookies are never written unencrypted'
  )
  // A refusal produces no plan and no commit affordance to pretend with.
  await expect(pane.locator('.dev-browser__cookies-preview')).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Import to this lane' })).toHaveCount(0)
})

test('BrowserPane cookie import reports a stale plan instead of guessing what moved', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page, '?cookies=stale')
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')
  await previewChromeImport(pane)

  const preview = pane.locator('.dev-browser__cookies-preview')
  await expect(preview).toContainText('12 cookies to import')

  await page.evaluate(() => window.browserPaneHarness.closeFixtureLane())
  await pane.getByRole('button', { name: 'Import to this lane' }).click()
  await expect(toasts(page)).toContainText('lane generation moved to 8; preview the import again')
  // The refused plan stays readable for the re-preview the guidance asks for.
  await expect(preview).toContainText('12 cookies to import')
})

test('BrowserPane cookie import renders a failed source read as typed guidance, not an empty list', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page, '?cookies=sources-unavailable')
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')

  await expect(toasts(page)).toContainText('fixture cookie source read failed')
  await expect(pane.getByText('No browser profiles found.')).toHaveCount(0)
})

test('BrowserPane cookie import refuses the commit while the plan carries a blocker', async ({
  page,
}) => {
  const pane = await mountBrowserPane(page, '?cookies=blocked')
  await pickBrowserMenuItem(pane, 'Site settings', 'Import cookies')
  await previewChromeImport(pane)

  // A blocker is part of the preview it explains, beside the disabled import.
  await expect(pane.locator('.dev-browser__cookies-preview')).toContainText(
    'the lane engine still owns this profile; close the lane before importing'
  )
  await expect(pane.getByRole('button', { name: 'Import to this lane' })).toBeDisabled()
})

test('BrowserPane and ResourcesPane project the shared UI, Content, and Code font roles', async ({
  page,
}) => {
  const { pane, annotate, surface } = await mountAnnotateSurface(page)
  await devTool(pane, 'Lanes and ports')
  const uiRow = pane.locator('.dev-browser__row').first()
  await expect(uiRow).toHaveCSS('font-size', '12px')

  const settings = {
    ui: { family: 'space-grotesk', size: 28 },
    content: { family: 'geist', size: 18 },
    code: { family: 'jetbrains-mono', size: 16 },
  } as const
  await page.evaluate((fonts) => window.browserPaneHarness.setFonts(fonts), settings)
  await expectFontLoaded(page, 'Space Grotesk')
  await expect(uiRow).toHaveCSS('font-size', '24px')
  await expect(uiRow).toHaveCSS('font-family', /Space Grotesk/)

  await devTool(pane, 'Inspect')
  const selector = pane.getByRole('textbox', { name: 'CSS selector' })
  await selector.fill('button')
  await pane.getByRole('button', { name: 'Inspect selector' }).click()
  const inspection = pane.getByRole('status', { name: 'Inspection result' })
  await expect(inspection).toContainText('Submit request')
  await expectFontLoaded(page, 'JetBrains Mono')
  await expect(inspection).toHaveCSS('font-size', '16px')
  await expect(inspection).toHaveCSS('font-family', /JetBrains Mono/)

  await expect(annotate).toBeVisible()
  await annotate.getByRole('button', { name: 'Note (N)' }).click()
  // Notes annotate a point in the frame; text alone is not an annotation.
  await surface.click({ position: { x: 40, y: 40 } })
  const note = annotate.getByRole('textbox', { name: 'Note text' })
  await note.fill('A note on this point.')
  await note.press('Enter')
  await expect(annotationToast(page)).toBeVisible()

  const smallerCodeSettings = {
    ...settings,
    code: { family: 'jetbrains-mono', size: 12 },
  } as const
  await page.evaluate((fonts) => window.browserPaneHarness.setFonts(fonts), smallerCodeSettings)
  await expect(inspection).toHaveCSS('font-size', '12px')
  await devTool(pane, 'Lanes and ports')
  await expect(uiRow).toHaveCSS('font-size', '24px')

  await page.evaluate(() => window.browserPaneHarness.resetFonts())
  await expect(uiRow).toHaveCSS('font-size', '12px')

  const resources = await mountResourcesPane(page)
  const resourceUi = resources.locator('.dev-resources__row-detail').first()
  const resourceContent = resources.locator('.dev-resources__note').first()
  const resourceCode = resources.locator('.dev-resources__code').first()
  await page.evaluate((fonts) => window.browserPaneHarness.setFonts(fonts), settings)
  await expectFontLoaded(page, 'Space Grotesk')
  await expectFontLoaded(page, 'Geist')
  await expectFontLoaded(page, 'JetBrains Mono')
  await expect(resourceUi).toHaveCSS('font-size', '24px')
  await expect(resourceUi).toHaveCSS('font-family', /Space Grotesk/)
  await expect(resourceContent).toHaveCSS('font-size', '18px')
  await expect(resourceContent).toHaveCSS('font-family', /Geist/)
  await expect(resourceCode).toHaveCSS('font-size', '16px')
  await expect(resourceCode).toHaveCSS('font-family', /JetBrains Mono/)

  await page.evaluate((fonts) => window.browserPaneHarness.setFonts(fonts), smallerCodeSettings)
  await expect(resourceCode).toHaveCSS('font-size', '12px')
  await expect(resourceUi).toHaveCSS('font-size', '24px')
  await expect(resourceContent).toHaveCSS('font-size', '18px')
  await page.evaluate(() => window.browserPaneHarness.resetFonts())
  await expect(resourceContent).toHaveCSS('font-size', '14px')
})

for (const [pane, title, description] of [
  ['layout-editor', 'Choose a file to edit', 'Select a file from the Files panel.'],
  ['layout-terminal', 'Terminal unavailable', 'Connect an available runtime to use terminals.'],
  ['layout-terminal-available', 'Open a terminal', 'Open a terminal in the selected session.'],
] as const) {
  test(`shared empty state gives ${pane} actionable guidance`, async ({ page }) => {
    await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: browserPaneHarnessHtml(),
      })
    )
    await page.goto(`${BROWSER_PANE_HARNESS_PATH}?pane=${pane}`)
    await page.addScriptTag({
      type: 'module',
      content: browserPaneHarnessModuleSource(),
    })
    const empty = page.locator('[data-slot="empty"]')
    await expect(empty).toBeVisible()
    await expect(empty.getByRole('heading', { name: title, level: 2 })).toBeVisible()
    await expect(empty.locator('[data-slot="empty-description"]')).toHaveText(description)
    await expect(page.getByText('dev runtime status')).toHaveCount(0)
  })
}

test('a session without a lane opens one through the host default policy', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**' + BROWSER_PANE_HARNESS_PATH + '**', (route) =>
    route.fulfill({ contentType: 'text/html', body: browserPaneHarnessHtml() })
  )
  await page.goto(`${BROWSER_PANE_HARNESS_PATH}?lanes=none`)
  await page.addScriptTag({
    type: 'module',
    content: browserPaneHarnessModuleSource(),
  })
  const pane = page.getByRole('region', { name: 'Browser' })
  await expect(pane).toBeVisible({ timeout: HARNESS_MOUNT_TIMEOUT_MS })
  await expectScreenshotEnabled(pane)
  await expect(
    pane.getByRole('status', { name: 'Opening a browser for this session' })
  ).toHaveCount(0)
})
