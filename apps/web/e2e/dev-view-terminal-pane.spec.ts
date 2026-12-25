// #538 terminal pane Playwright coverage: the REAL dev-view TerminalPane
// (xterm + search addon + clipboard affordance + transport) mounted through
// the dev-terminal-pane-harness and driven over the scripted terminal-bytes-v1
// socket. Complements dev-view-terminal.spec.ts, which covers the Dev View
// fixture journey; this lane covers the production pane's user-facing surface:
// attach, output rendering, input, resize, search open/next/prev, the
// selection+copy affordance state, and reconnect after a sidecar restart.
//
// The lane renders its own intercepted page and asserts no console errors, so
// it cannot pollute the conventional-workspace visual lane.
import { expect, type Locator, type Page } from '@playwright/test'

import {
  TERMINAL_PANE_HARNESS_PATH,
  terminalPaneHarnessHtml,
  terminalPaneHarnessModuleSource,
} from './helpers/dev-terminal-pane-harness'
import { test } from './helpers/app-harness-test'
import { noWebglLaunchOptions, refuseWebgl } from './helpers/no-webgl'

// The terminal's search: Cmd+F on a Mac, Ctrl+Shift+F elsewhere (Cmd+Shift+F is focus mode).
const TERMINAL_SEARCH_KEY = process.platform === 'darwin' ? 'Meta+f' : 'Control+Shift+f'

// The headless lane pins the DOM renderer: WebGL (SwiftShader here) paints
// into a canvas where no text is assertable, while the WebGL/DOM fallback
// ladder itself is pinned by the renderer-policy unit tests. Disabling WebGL
// exercises the pane's real webglInitFailed → DOM fallback path on mount.
test.use({ launchOptions: noWebglLaunchOptions })
test.beforeEach(async ({ page, browserName }) => {
  await refuseWebgl(page, browserName)
})

/** Reads the harness report from the page. */
async function report(page: Page) {
  return page.evaluate(() => window.__adeaTerminalPaneHarness.report())
}

/** Holds requests for a lazy xterm addon chunk until `release()` is called. */
function holdChunk(page: Page, pattern: RegExp) {
  const requests: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return page
    .route(pattern, async (route) => {
      requests.push(route.request().url())
      await gate
      // fallback, not continue: the harness bundle is itself served by a route, not the network.
      await route.fallback()
    })
    .then(() => ({ requests, release }))
}

async function seedNeedles(page: Page, pane: Locator) {
  await page.evaluate(() => {
    window.__adeaTerminalPaneHarness.write(
      '\r\nneedle one\r\nfiller line\r\nneedle two\r\nfiller line\r\nneedle three\r\n'
    )
  })
  await expect(pane.locator('.xterm-rows')).toContainText('needle three')
}

/**
 * Waits for the grid's cells to stop moving. The terminal font arrives after the first paint and the
 * pane refits to it, so a row measured before then is not where the pointer would find it.
 */
async function settleGrid(page: Page, pane: Locator) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  const screen = pane.locator('.xterm-screen')
  let previous = ''
  await expect
    .poll(async () => {
      const current = JSON.stringify(await screen.boundingBox())
      const settled = current === previous
      previous = current
      return settled
    })
    .toBe(true)
}

/**
 * Double-clicks a word in the grid, as a person selects it. xterm owns the mouse above the row
 * spans, so the click goes to the span's coordinates once the grid has stopped refitting.
 */
async function selectWord(page: Page, pane: Locator, word: Locator) {
  await expect(word).toBeVisible()
  await settleGrid(page, pane)
  const box = (await word.boundingBox())!
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
}

test.describe('terminal pane (real xterm surface)', () => {
  let consoleErrors: string[]
  let pageErrors: string[]

  test.beforeEach(() => {
    consoleErrors = []
    pageErrors = []
  })

  /**
   * Captures console errors for the no-error policing every test asserts.
   * The dev server's HMR websocket is environmental (Chrome blocks the
   // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket - test data for the telemetry URL redactor; no socket opens
   * ws://upgrade under local-network access checks in headless); it is not a
   * product surface, so those named messages are excluded.
   */
  function watchErrors(page: Page): void {
    page.on('console', (message) => {
      if (message.type() !== 'error') return
      const text = message.text()
      if (
        text.includes('failed to connect to websocket') ||
        text.includes('ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS')
      ) {
        return
      }
      consoleErrors.push(text)
    })
    page.on('pageerror', (error) => pageErrors.push(error.message))
  }

  /**
   * `shell`: the sidecar reports a wrapped shell on attach, which is what gives the ADEA view its
   * command input (a terminal without one keeps typing on the grid).
   */
  async function openHarness(page: Page, options: { shell?: boolean } = {}) {
    watchErrors(page)
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.route('**' + TERMINAL_PANE_HARNESS_PATH, (route) =>
      route.fulfill({ contentType: 'text/html', body: terminalPaneHarnessHtml() })
    )
    await page.goto(TERMINAL_PANE_HARNESS_PATH)
    if (options.shell)
      await page.evaluate(() => {
        window.adeaTerminalPaneShellReport = true
      })
    await page.addScriptTag({ type: 'module', content: terminalPaneHarnessModuleSource() })
    const pane = page.locator('.dev-terminal-pane')
    await expect(pane).toBeVisible({ timeout: 30_000 })
    await expect(pane.locator('.xterm')).toBeVisible({ timeout: 30_000 })
    await expect(pane.locator('.dev-terminal-pane-status')).toHaveAttribute('data-state', 'open', {
      timeout: 15_000,
    })
    await settleGrid(page, pane)
    return pane
  }

  test('attaches, renders streamed output, and reports the authenticated shell state', async ({
    page,
  }) => {
    const pane = await openHarness(page)
    await expect(pane).toHaveAttribute('data-attach-from', '0')
    // WebGL is disabled for this lane, so mount falls back to DOM — the
    // pane's real renderer-policy fallback path, asserted truthfully.
    await expect(pane).toHaveAttribute('data-renderer', 'dom')
    await expect(pane).toHaveAttribute('data-worktree-id', 'fixture-worktree')
    // The attach-time replay line renders through the real renderer.
    await expect(pane.locator('.xterm-rows')).toContainText(
      'scripted sidecar attached (generation 1)'
    )
    // Authenticated shell observations mark the pane (no top bar draws them).
    await expect(pane).toHaveAttribute('data-integration', 'active')
    await expect(pane).toHaveAttribute('data-cwd-source', 'authenticated')
    // Live output continues on the same stream.
    await page.evaluate(() => {
      window.__adeaTerminalPaneHarness.write('adea-pane-ready\r\n$ ')
    })
    await expect(pane.locator('.xterm-rows')).toContainText('adea-pane-ready')
    const state = await report(page)
    expect(state.sockets).toBe(1)
    expect(state.dataFramesEmitted).toBe(1)
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  for (const bufferType of ['normal', 'alternate'] as const) {
    test(`${bufferType} terminal font changes refit the PTY without replacing terminal state`, async ({
      page,
    }) => {
      const pane = await openHarness(page, { shell: true })
      await page.addStyleTag({
        content: '.dev-terminal-pane { width: 960px !important; height: 540px !important; }',
      })
      await expect.poll(async () => (await report(page)).resizes.length).toBeGreaterThan(0)
      const fixedSurfaceSize = await pane.evaluate((element) => {
        const { width, height } = element.getBoundingClientRect()
        return { width, height }
      })
      const editor = pane.getByLabel('Command input')
      await editor.fill('unsent font draft')
      // A full-screen program owns the pane, so the command input steps aside until it exits.
      const expectDraft = () =>
        bufferType === 'alternate'
          ? expect(editor).toHaveCount(0)
          : expect(editor).toHaveValue('unsent font draft')
      if (bufferType === 'alternate') {
        await page.evaluate(() => window.__adeaTerminalPaneHarness.write('\u001b[?1049h'))
      }
      await page.evaluate(() => window.__adeaTerminalPaneHarness.write('font-selection-marker\r\n'))
      const marker = pane.locator('.xterm-rows').getByText('font-selection-marker')
      await selectWord(page, pane, marker)
      await expect(pane).toHaveAttribute('data-has-selection', 'true')
      const originalTerminal = (await pane.locator('.xterm-helper-textarea').elementHandle())!
      const beforeTerminalFont = await report(page)
      const fontResponse = page.waitForResponse(
        (response) =>
          response.url().includes('jetbrains-mono') &&
          response.url().includes('.woff') &&
          response.ok()
      )
      await page.evaluate(() =>
        window.__adeaTerminalPaneHarness.setTerminalFont('jetbrains-mono', 16)
      )
      await fontResponse
      await expect
        .poll(async () => (await report(page)).resizes.length)
        .toBeGreaterThan(beforeTerminalFont.resizes.length)
      await expect(pane.locator('.xterm-rows')).toHaveCSS('font-size', '16px')
      await expect(pane.locator('.xterm-rows')).toHaveCSS('font-family', /JetBrains Mono/)
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              document.fonts.check('16px "JetBrains Mono"') &&
              [...document.fonts].some(
                (font) => font.family.includes('JetBrains Mono') && font.status === 'loaded'
              )
          )
        )
        .toBe(true)
      await expect(marker).toBeVisible()
      await expectDraft()
      await expect(pane).toHaveAttribute('data-has-selection', 'true')
      expect(await originalTerminal.evaluate((element) => element.isConnected)).toBe(true)
      const afterTerminalFont = await report(page)
      expect(afterTerminalFont.sockets).toBe(beforeTerminalFont.sockets)
      expect(afterTerminalFont.resizes.at(-1)?.generation).toBe(beforeTerminalFont.generation)
      expect([
        afterTerminalFont.resizes.at(-1)?.cols,
        afterTerminalFont.resizes.at(-1)?.rows,
      ]).not.toEqual([
        beforeTerminalFont.resizes.at(-1)?.cols,
        beforeTerminalFont.resizes.at(-1)?.rows,
      ])
      expect(
        await pane.evaluate((element) => {
          const { width, height } = element.getBoundingClientRect()
          return { width, height }
        })
      ).toEqual(fixedSurfaceSize)
      await pane.locator('.xterm-helper-textarea').focus()
      await page.keyboard.press('Control+Shift+C')
      expect((await report(page)).copies).toEqual(['font-selection-marker'])

      const beforeSystemFont = await report(page)
      await page.evaluate(() => window.__adeaTerminalPaneHarness.setTerminalFont('system', 12))
      await expect
        .poll(async () => (await report(page)).resizes.length)
        .toBeGreaterThan(beforeSystemFont.resizes.length)
      await expect(pane.locator('.xterm-rows')).toHaveCSS('font-size', '12px')
      await expect(pane.locator('.xterm-rows')).not.toHaveCSS('font-family', /JetBrains Mono/)
      await expectDraft()
      const afterSystemFont = await report(page)
      expect(afterSystemFont.sockets).toBe(beforeTerminalFont.sockets)
      expect(afterSystemFont.resizes.at(-1)?.generation).toBe(beforeSystemFont.generation)
      expect([
        afterSystemFont.resizes.at(-1)?.cols,
        afterSystemFont.resizes.at(-1)?.rows,
      ]).not.toEqual([beforeSystemFont.resizes.at(-1)?.cols, beforeSystemFont.resizes.at(-1)?.rows])
      expect(
        await pane.evaluate((element) => {
          const { width, height } = element.getBoundingClientRect()
          return { width, height }
        })
      ).toEqual(fixedSurfaceSize)
      expect(await originalTerminal.evaluate((element) => element.isConnected)).toBe(true)
      await expect(pane.locator('.xterm-rows')).toContainText('font-selection-marker')
      await expect(pane).toHaveAttribute('data-has-selection', 'true')
      if (bufferType === 'alternate') {
        await page.evaluate(() => window.__adeaTerminalPaneHarness.write('\u001b[?1049l'))
        await expect(editor).toHaveValue('unsent font draft')
      }
      expect(consoleErrors).toEqual([])
      expect(pageErrors).toEqual([])
    })
  }

  test('canonical palette changes preserve terminal output, editor draft and stream identity', async ({
    page,
  }) => {
    const pane = await openHarness(page, { shell: true })
    const editor = pane.getByLabel('Command input')
    await editor.fill('unsent draft')
    await page.evaluate(() => window.__adeaTerminalPaneHarness.write('theme-selection-marker\r\n'))
    await selectWord(page, pane, pane.locator('.xterm-rows').getByText('theme-selection-marker'))
    // xterm >= 6 paints the theme background on its `.xterm-scrollable-element`
    // (the propagation boundary for `terminal.options.theme`); the legacy
    // `.xterm-viewport` backdrop follows the palette through the pane's own
    // stylesheet override (#1057).
    const viewport = pane.locator('.xterm-viewport')
    const scrollable = pane.locator('.xterm-scrollable-element')
    await pane.locator('.xterm-helper-textarea').evaluate((element) => {
      element.setAttribute('data-theme-owner-proof', 'original')
    })
    // A palette change moves focus nowhere: whichever control held it keeps it.
    const focusedLabel = () =>
      page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null)
    const focusedBefore = await focusedLabel()
    for (const [background, foreground] of [
      ['#f1f5f9', '#111827'],
      ['#111827', '#f1f5f9'],
    ]) {
      await page.evaluate(
        ({ background: paletteBackground, foreground: paletteForeground }) => {
          document.documentElement.style.setProperty('--terminal-background', paletteBackground!)
          document.documentElement.style.setProperty('--terminal-foreground', paletteForeground!)
          document.documentElement.style.setProperty('--terminal-cursor', paletteForeground!)
          document.documentElement.style.setProperty('--terminal-selection', '#2563eb')
        },
        { background, foreground }
      )
      const expectedBackground = background === '#f1f5f9' ? 'rgb(241, 245, 249)' : 'rgb(17, 24, 39)'
      await expect(viewport).toHaveCSS('background-color', expectedBackground)
      await expect(scrollable).toHaveCSS('background-color', expectedBackground)
      await expect(pane.locator('.xterm-helper-textarea')).toHaveAttribute(
        'data-theme-owner-proof',
        'original'
      )
      await expect(pane.locator('.xterm-rows')).toContainText(
        'scripted sidecar attached (generation 1)'
      )
      await expect(editor).toHaveValue('unsent draft')
      await expect(pane).toHaveAttribute('data-has-selection', 'true')
      expect(await focusedLabel()).toBe(focusedBefore)
      expect((await report(page)).sockets).toBe(1)
    }
    await pane.locator('.xterm-helper-textarea').focus()
    await page.keyboard.press('Control+Shift+C')
    expect((await report(page)).copies).toEqual(['theme-selection-marker'])
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('compose input reaches the wire as input bytes and echoes into the pane', async ({
    page,
  }) => {
    const pane = await openHarness(page, { shell: true })
    const editor = pane.getByLabel('Command input')
    await expect(editor).toBeVisible()
    await editor.fill('echo $((40+2))')
    await editor.press('Enter')
    const state = await report(page)
    expect(state.inputsByGeneration['1']).toEqual(['echo $((40+2))\r'])
    // The harness echoes like the PTY would; the sent command renders.
    await expect(pane.locator('.xterm-rows')).toContainText('echo $((40+2))')
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('compose input uses the same backpressure queue as raw typing', async ({ page }) => {
    const pane = await openHarness(page, { shell: true })
    await page.evaluate(() => window.__adeaTerminalPaneHarness.setBufferedAmount(2 * 1024 * 1024))
    const editor = pane.getByLabel('Command input')
    await editor.fill('echo queued-composer')
    await editor.press('Enter')
    expect((await report(page)).inputsByGeneration['1'] ?? []).toEqual([])
    await page.evaluate(() => window.__adeaTerminalPaneHarness.setBufferedAmount(0))
    await expect
      .poll(async () => (await report(page)).inputsByGeneration['1'])
      .toEqual(['echo queued-composer\r'])
    expect(pageErrors).toEqual([])
  })

  test('a rejected compose draft remains available to edit or retry', async ({ page }) => {
    const pane = await openHarness(page, { shell: true })
    await page.evaluate(() => window.__adeaTerminalPaneHarness.setBufferedAmount(2 * 1024 * 1024))
    const editor = pane.getByLabel('Command input')
    const draft = 'x'.repeat(64 * 1024)
    // Each accepted draft stays within the editor bound. Fill the transport
    // queue before submitting the draft whose rejection must preserve it.
    for (let index = 0; index < 15; index++) {
      await editor.fill(draft)
      await editor.press('Enter')
      expect(await editor.inputValue()).toBe('')
    }
    await editor.fill(draft)
    expect(await editor.inputValue()).toHaveLength(draft.length)
    await editor.press('Enter')
    expect((await report(page)).inputsByGeneration['1'] ?? []).toEqual([])
    expect(await editor.inputValue()).toHaveLength(draft.length)
    expect(pageErrors).toEqual([])
  })

  test('raw typed keys reach the wire as input bytes (#595)', async ({ page }) => {
    const pane = await openHarness(page)
    // The pane focuses its surface on mount; clicking states the focus this
    // assertion depends on instead of inheriting it.
    await pane.locator('.xterm').click()
    await page.keyboard.type('echo typed')
    await expect(pane.locator('.xterm-rows')).toContainText('echo typed')
    const state = await report(page)
    // xterm emits per keystroke, so join the recorded chunks rather than
    // assuming one frame per key.
    expect((state.inputsByGeneration['1'] ?? []).join('')).toBe('echo typed')
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('the pane loads xterm structural styles itself (#595)', async ({ page }) => {
    const pane = await openHarness(page)
    // xterm.css positions the viewport absolutely; with no stylesheet loaded
    // the class carries no layout rules, so this fails closed.
    const viewportPosition = await pane
      .locator('.xterm-viewport')
      .evaluate((element) => getComputedStyle(element).position)
    expect(viewportPosition).toBe('absolute')
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('search opens, reports live match counts, and steps next/previous', async ({ page }) => {
    const pane = await openHarness(page)
    await page.evaluate(() => {
      const harness = window.__adeaTerminalPaneHarness
      harness.write(
        '\r\nneedle one\r\nfiller line\r\nneedle two\r\nfiller line\r\nneedle three\r\n'
      )
    })
    await expect(pane.locator('.xterm-rows')).toContainText('needle three')
    await pane.click()
    await page.keyboard.press(TERMINAL_SEARCH_KEY)
    const search = pane.getByRole('search', { name: 'Search terminal' })
    await expect(search).toBeVisible()
    await search.getByLabel('Search terminal').fill('needle')
    const count = search.locator('.dev-terminal-search-count')
    await expect(count).toHaveText('1 of 3 matches', { timeout: 15_000 })
    const next = search.getByRole('button', { name: 'Next match' })
    const previous = search.getByRole('button', { name: 'Previous match' })
    await expect(next).toBeEnabled()
    await expect(previous).toBeEnabled()
    // Stepping moves the active match AND the reported ordinal (#594):
    // 1 → 2 → 3 → wraps forward to 1, and wraps back the same way. The addon's
    // decoration-derived index reports -1 when its bookkeeping misses, which
    // used to freeze this count at "1 of 3" after every step.
    await next.click()
    await expect(count).toHaveText('2 of 3 matches')
    await next.click()
    await expect(count).toHaveText('3 of 3 matches')
    await next.click()
    await expect(count).toHaveText('1 of 3 matches')
    await previous.click()
    await expect(count).toHaveText('3 of 3 matches')
    await search.getByRole('button', { name: 'Close search' }).click()
    await expect(search).toBeHidden()
    // Escape closes too.
    await pane.click()
    await page.keyboard.press(TERMINAL_SEARCH_KEY)
    await expect(search).toBeVisible()
    await search.getByLabel('Search terminal').press('Escape')
    await expect(search).toBeHidden()
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  // The WebGL renderer and the search addon are separate chunks fetched after
  // the terminal is usable (WebGL) and on first search (search). These tests
  // hold or fail those chunk requests in the browser to prove the terminal
  // keeps working, and that the pane applies only the latest search intent.
  test.describe('lazy addons', () => {
    const SEARCH_CHUNK = /addon-search/
    const WEBGL_CHUNK = /addon-webgl/

    test('search is fetched on first open, not with the terminal, and rapid open/type/close/reopen applies the latest query', async ({
      page,
    }) => {
      const search = await holdChunk(page, SEARCH_CHUNK)
      const pane = await openHarness(page)
      await seedNeedles(page, pane)
      expect(search.requests).toHaveLength(0)

      await pane.click()
      const bar = pane.getByRole('search', { name: 'Search terminal' })
      const input = bar.getByLabel('Search terminal')
      await page.keyboard.press(TERMINAL_SEARCH_KEY)
      await expect(bar).toBeVisible()
      await input.pressSequentially('need')
      await input.press('Escape')
      await expect(bar).toBeHidden()
      await pane.click()
      await page.keyboard.press(TERMINAL_SEARCH_KEY)
      await expect(bar).toBeVisible()
      await input.fill('filler')
      // One fetch for the whole sequence, and the bar says so while it waits.
      await expect.poll(() => search.requests.length).toBe(1)
      const count = bar.locator('.dev-terminal-search-count')
      await expect(count.getByRole('status', { name: 'Searching', exact: true })).toBeVisible()
      // The terminal keeps taking output while the addon downloads.
      await page.evaluate(() => window.__adeaTerminalPaneHarness.write('while-loading\r\n'))
      await expect(pane.locator('.xterm-rows')).toContainText('while-loading')
      await expect(pane).toHaveAttribute('data-has-selection', 'false')

      const loaded = page.waitForResponse((response) => SEARCH_CHUNK.test(response.url()))
      search.release()
      await loaded
      // Only the current query ('filler', not the abandoned 'need') is selected
      // once the addon lands.
      await expect(pane).toHaveAttribute('data-has-selection', 'true', { timeout: 15_000 })
      await pane.locator('.xterm-helper-textarea').focus()
      await page.keyboard.press('Control+Shift+C')
      await expect.poll(async () => (await report(page)).copies).toEqual(['filler'])
      expect(search.requests).toHaveLength(1)
      expect(consoleErrors).toEqual([])
      expect(pageErrors).toEqual([])
    })

    test('closing search before the chunk lands leaves no stale search behind', async ({
      page,
    }) => {
      const search = await holdChunk(page, SEARCH_CHUNK)
      const pane = await openHarness(page)
      await seedNeedles(page, pane)
      await pane.click()
      const bar = pane.getByRole('search', { name: 'Search terminal' })
      await page.keyboard.press(TERMINAL_SEARCH_KEY)
      await bar.getByLabel('Search terminal').fill('needle')
      await expect.poll(() => search.requests.length).toBe(1)
      await bar.getByRole('button', { name: 'Close search' }).click()
      await expect(bar).toBeHidden()

      const loaded = page.waitForResponse((response) => SEARCH_CHUNK.test(response.url()))
      search.release()
      await loaded
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)))
      // A stale find would have selected a match.
      await expect(pane).toHaveAttribute('data-has-selection', 'false')
      expect(consoleErrors).toEqual([])
      expect(pageErrors).toEqual([])
    })

    test('a failed search chunk is reported without disturbing the terminal', async ({
      page,
      consoleGuard,
    }) => {
      consoleGuard.expect({
        why: 'the server refuses the search add-on to exercise the terminal fallback',
        status: 503,
        url: SEARCH_CHUNK,
      })
      await page.route(SEARCH_CHUNK, (route) => route.fulfill({ status: 503 }))
      const pane = await openHarness(page)
      await seedNeedles(page, pane)
      await pane.click()
      const bar = pane.getByRole('search', { name: 'Search terminal' })
      await page.keyboard.press(TERMINAL_SEARCH_KEY)
      await bar.getByLabel('Search terminal').fill('needle')
      await expect(bar.locator('.dev-terminal-search-count')).toHaveText('Search unavailable')
      await page.evaluate(() => window.__adeaTerminalPaneHarness.write('still-alive\r\n'))
      await expect(pane.locator('.xterm-rows')).toContainText('still-alive')
      expect(pageErrors).toEqual([])
    })

    test('unmounting while the search chunk downloads is silent', async ({ page }) => {
      const search = await holdChunk(page, SEARCH_CHUNK)
      const pane = await openHarness(page)
      await pane.click()
      const bar = pane.getByRole('search', { name: 'Search terminal' })
      await page.keyboard.press(TERMINAL_SEARCH_KEY)
      await bar.getByLabel('Search terminal').fill('needle')
      await expect.poll(() => search.requests.length).toBe(1)
      await page.evaluate(() => window.__adeaTerminalPaneHarness.unmount())
      await expect(pane).toHaveCount(0)
      const loaded = page.waitForResponse((response) => SEARCH_CHUNK.test(response.url()))
      search.release()
      await loaded
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)))
      expect(consoleErrors).toEqual([])
      expect(pageErrors).toEqual([])
    })

    test('output renders on DOM while the WebGL chunk downloads and a failed chunk keeps DOM', async ({
      page,
      consoleGuard,
    }) => {
      consoleGuard.expect({
        why: 'the server refuses the WebGL add-on to exercise the DOM fallback',
        status: 503,
        url: WEBGL_CHUNK,
      })
      const requests: string[] = []
      let fail!: () => void
      const gate = new Promise<void>((resolve) => {
        fail = resolve
      })
      await page.route(WEBGL_CHUNK, async (route) => {
        requests.push(route.request().url())
        await gate
        await route.fulfill({ status: 503 })
      })
      const pane = await openHarness(page)
      await expect.poll(() => requests.length).toBe(1)
      await expect(pane).toHaveAttribute('data-renderer', 'dom')
      await page.evaluate(() => window.__adeaTerminalPaneHarness.write('during-webgl-load\r\n'))
      await expect(pane.locator('.xterm-rows')).toContainText('during-webgl-load')

      fail()
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)))
      await expect(pane).toHaveAttribute('data-renderer', 'dom')
      await page.evaluate(() => window.__adeaTerminalPaneHarness.write('after-webgl-failure\r\n'))
      await expect(pane.locator('.xterm-rows')).toContainText('after-webgl-failure')
      expect(pageErrors).toEqual([])
    })

    test('unmounting while the WebGL chunk downloads attaches nothing to the disposed terminal', async ({
      page,
    }) => {
      const webgl = await holdChunk(page, WEBGL_CHUNK)
      const pane = await openHarness(page)
      await expect.poll(() => webgl.requests.length).toBe(1)
      await page.evaluate(() => window.__adeaTerminalPaneHarness.unmount())
      await expect(pane).toHaveCount(0)
      const loaded = page.waitForResponse((response) => WEBGL_CHUNK.test(response.url()))
      webgl.release()
      await loaded
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)))
      expect(consoleErrors).toEqual([])
      expect(pageErrors).toEqual([])
    })
  })

  test('selection and the copy shortcut go through the seam', async ({ page }) => {
    const pane = await openHarness(page)
    await expect(pane).toHaveAttribute('data-has-selection', 'false')
    await page.evaluate(() => {
      window.__adeaTerminalPaneHarness.write('selectable-marker-word\r\n')
    })
    await selectWord(page, pane, pane.locator('.xterm-rows').getByText('selectable-marker-word'))
    await expect(pane).toHaveAttribute('data-has-selection', 'true')
    await pane.locator('.xterm-helper-textarea').focus()
    await page.keyboard.press('Control+Shift+C')
    await expect(pane).toHaveAttribute('data-copy-state', 'Copied')
    const state = await report(page)
    expect(state.copies).toEqual(['selectable-marker-word'])
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('viewport resize refits the terminal and reaches the resize seam', async ({ page }) => {
    const pane = await openHarness(page)
    await expect(pane.locator('.xterm-rows')).toContainText('scripted sidecar attached')
    const before = await report(page)
    await page.setViewportSize({ width: 800, height: 700 })
    await expect
      .poll(async () => (await report(page)).resizes.length, { timeout: 15_000 })
      .toBeGreaterThan(before.resizes.length)
    const after = await report(page)
    const latest = after.resizes[after.resizes.length - 1]
    expect(latest.cols).toBeGreaterThan(20)
    expect(latest.rows).toBeGreaterThan(10)
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('reconnects after a sidecar restart and keeps the stream byte-continuous', async ({
    page,
  }) => {
    const pane = await openHarness(page, { shell: true })
    await expect(pane.locator('.xterm-rows')).toContainText('generation 1)')
    await page.evaluate(() => {
      window.__adeaTerminalPaneHarness.restart()
    })
    // The transport reconnects from the restart within the backoff window and
    // the new grant opens with the bumped generation.
    await expect(pane.locator('.dev-terminal-pane-status')).toHaveAttribute(
      'data-state',
      /open|reconnecting/,
      { timeout: 15_000 }
    )
    await expect(pane.locator('.dev-terminal-pane-status')).toHaveAttribute('data-state', 'open', {
      timeout: 15_000,
    })
    await expect(pane.locator('.xterm-rows')).toContainText('generation 2)')
    // Input flows through the NEW socket under the new generation.
    const editor = pane.getByLabel('Command input')
    await editor.fill('post-restart')
    await editor.press('Enter')
    const state = await report(page)
    expect(state.restarts).toBe(1)
    expect(state.sockets).toBe(2)
    expect(state.generation).toBe(2)
    expect(state.inputsByGeneration['2']).toEqual(['post-restart\r'])
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('announces dropped queued input while preserving the fresh generation stream', async ({
    page,
  }) => {
    const pane = await openHarness(page)
    await pane.locator('.xterm').click()
    await page.evaluate(() => {
      window.__adeaTerminalPaneHarness.setBufferedAmount(2 * 1024 * 1024)
    })
    await page.keyboard.type('old-generation-input')
    await page.evaluate(() => {
      window.__adeaTerminalPaneHarness.restart()
    })

    const status = pane.locator('.dev-terminal-pane-status')
    await expect(status).toHaveAttribute('data-state', 'open', { timeout: 15_000 })
    await expect(status).toHaveAttribute('data-error', 'stale_generation')
    await expect(pane.locator('.dev-terminal-sr[aria-live]')).toContainText(
      'Queued input was dropped'
    )
    await expect(pane.locator('.xterm-rows')).toContainText('generation 2)')

    await pane.locator('.xterm').click()
    await page.keyboard.type('fresh-input')
    await expect
      .poll(async () => (await report(page)).inputsByGeneration['2']?.join(''))
      .toBe('fresh-input')
    const state = await report(page)
    expect(state.inputsByGeneration['1']).toBeUndefined()
    expect(state.sockets).toBe(2)
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('announces ambiguous input delivery and does not retry possibly delivered bytes', async ({
    page,
  }) => {
    const pane = await openHarness(page)
    await pane.locator('.xterm').click()
    await page.evaluate(() => {
      window.__adeaTerminalPaneHarness.failNextInputSend()
    })
    await page.keyboard.type('x')

    const status = pane.locator('.dev-terminal-pane-status')
    await expect(status).toHaveAttribute('data-state', 'closed')
    await expect(status).toHaveAttribute('data-error', 'delivery_ambiguous')
    await expect(pane.locator('.dev-terminal-sr[aria-live]')).toContainText(
      'Input may have been sent'
    )
    const state = await report(page)
    expect(state.inputsByGeneration['1']).toEqual(['x'])
    expect(state.sockets).toBe(1)
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
  test('a Dev view chord typed in the terminal reaches the workspace, not the program', async ({
    page,
  }) => {
    const pane = await openHarness(page)
    await pane.locator('.xterm').click()
    await page.evaluate(() => {
      const seen: string[] = []
      ;(window as unknown as { devChordsSeen: string[] }).devChordsSeen = seen
      window.addEventListener('keydown', (event) => {
        if (event.ctrlKey && event.key.length === 1) seen.push(event.key.toLowerCase())
      })
    })
    // Split right (Ctrl+Shift+D off a Mac): held with Shift, it is not a control byte.
    await page.keyboard.press('Control+Shift+D')
    await page.keyboard.type('x')
    expect((await report(page)).inputsByGeneration['1']).toEqual(['x'])
    expect(
      await page.evaluate(() => (window as unknown as { devChordsSeen: string[] }).devChordsSeen)
    ).toEqual(['d'])
    // Plain Ctrl+D is the program's own end-of-input and still arrives byte for byte.
    await page.keyboard.press('Control+D')
    expect((await report(page)).inputsByGeneration['1']).toEqual(['x', '\u0004'])
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('the terminal icon menu has one New terminal row that shows its shortcut', async ({
    page,
  }) => {
    const pane = await openHarness(page)
    const trigger = pane.locator('[data-terminal-launch-menu]')
    await expect(trigger).toBeVisible()
    await trigger.click()

    const menu = page.getByRole('menu')
    await expect(menu.getByText('Launch an agent')).toBeVisible()
    // The shells are chosen in Settings; the menu offers the one terminal and names its chord.
    await expect(menu.getByText('New terminal with')).toHaveCount(0)
    const row = menu.getByRole('menuitem', { name: 'New terminal' })
    await expect(row).toContainText('Terminal')
    // The row opens a terminal beside the focused pane, so it names Split right: ⌘D on macOS,
    // Ctrl+⇧+D elsewhere (Ctrl+D stays with the shell).
    await expect(row).toContainText(/(⌘|Ctrl\+⇧\+)D/)
    await row.click()
    expect((await report(page)).newTerminals).toEqual(['default'])
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('Shell (PS1) is a plain terminal: no command input and no toolbar', async ({ page }) => {
    await page.addInitScript(() =>
      window.localStorage.setItem('adea.dev.terminal.toolbar.v1', JSON.stringify({ view: 'shell' }))
    )
    const pane = await openHarness(page)
    await expect(pane).toHaveAttribute('data-terminal-view', 'shell')
    await expect(pane.getByRole('textbox', { name: 'Command input' })).toHaveCount(0)
    await expect(pane.locator('[data-terminal-agent-toolbar]')).toHaveCount(0)
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
})
