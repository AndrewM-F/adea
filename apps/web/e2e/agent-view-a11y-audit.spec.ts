// #536: the WCAG 2.2 AA audit of the Agent view, filed as an artifact.
//
// Two kinds of surface, both served by the web build:
//   - the Agent view shell over an empty signed-out workspace (conversation list, Tasks
//     sidebar, rail), at desktop and phone widths and in light and dark;
//   - the conversation transcript the Agent view's Tasks and Dev's chat draw (ChatView over
//     canonical RuntimeEvent windows, through the DEV-only `chatE2e=visual` fixture), in each
//     conversation state, and while a reply streams.
//
// Each surface runs axe-core with the WCAG A/AA tags, a scripted Tab traversal (reach, no
// trap, visible focus, focus not obscured), and, while streaming, a record of every live-region
// change. The verdicts come from scripts/agent-view-a11y-assessment.ts. Every surface must pass;
// the artifact is written to artifacts/a11y/agent-view.json whatever the outcome.
//
//   bun run test:a11y:agent-view            (starts the dev server like the other browser lanes)
//   PERF_BASE_URL=http://127.0.0.1:3191 bun run test:a11y:agent-view
//
// Not covered here, and listed in the artifact: a VoiceOver pass on the packaged app and the
// native window chrome.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import axe from 'axe-core'
import { expect, test, type Page } from '@playwright/test'

import {
  WCAG_TAGS,
  assessFocusNotObscured,
  assessFocusVisible,
  assessKeyboard,
  assessReachability,
  assessStreamingAnnouncements,
  buildAuditArtifact,
  summarizeAxe,
} from '../../../scripts/e2e/agent-view-a11y-assessment.ts'
import { serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

type Theme = 'light' | 'dark'
type Surface = Parameters<typeof buildAuditArtifact>[0]['surfaces'][number]

const ARTIFACT = resolve('artifacts/a11y/agent-view.json')
const surfaces: Surface[] = []
const startedAt = new Date().toISOString()
let baseUrl = ''

test.describe.configure({ mode: 'serial' })

test.afterAll(() => {
  const artifact = buildAuditArtifact({
    startedAt,
    completedAt: new Date().toISOString(),
    baseUrl,
    axeVersion: axe.version,
    surfaces,
  })
  mkdirSync(dirname(ARTIFACT), { recursive: true })
  writeFileSync(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`)
})

async function prepare(page: Page, theme: Theme, width: number, height = 860) {
  await page.setViewportSize({ width, height })
  await page.emulateMedia({ colorScheme: theme })
  await page.addInitScript((selected: Theme) => {
    localStorage.clear()
    localStorage.setItem('appearance', JSON.stringify({ version: 2, mode: selected }))
  }, theme)
  await serveEmptyWorkspaceApi(page)
}

/** Transitions off, so a style read after a Tab sees the settled focus style, not a frame of it. */
async function settleStyles(page: Page) {
  await page.addStyleTag({
    content:
      '*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important;animation-delay:0s!important}',
  })
}

async function runAxe(page: Page) {
  await page.addScriptTag({ content: axe.source })
  const result = await page.evaluate(
    (tags) =>
      (
        window as unknown as {
          axe: { run(context: Document, options: unknown): Promise<{ violations: unknown[] }> }
        }
      ).axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] }),
    WCAG_TAGS
  )
  return summarizeAxe(result.violations as Parameters<typeof summarizeAxe>[0])
}

type Stop = {
  key: string
  name: string
  focused: Record<string, string>[]
  unfocused: Record<string, string>[]
  inViewport: boolean
  unobstructed: boolean
}

/** Tabs from the top of the page until focus comes back around (or the budget runs out). */
async function traverse(page: Page, budget = 90): Promise<Stop[]> {
  await page.evaluate(() => {
    ;(document.activeElement as HTMLElement | null)?.blur()
    window.getSelection()?.removeAllRanges()
  })
  const stops: Stop[] = []
  for (let press = 0; press < budget; press += 1) {
    await page.keyboard.press('Tab')
    // A citation's keyboard peek closes when focus leaves it. Let its exit animation leave the
    // document before judging what covers the newly focused stop, or the closing card hides the
    // next badge by a frame.
    await page.evaluate(async () => {
      for (let frame = 0; frame < 20; frame += 1) {
        if (!document.querySelector('[data-popper-positioner] [data-closed]')) return
        await new Promise<void>((next) => requestAnimationFrame(() => next()))
      }
    })
    const stop = await page.evaluate((index) => {
      const element = document.activeElement as HTMLElement | null
      if (!element || element === document.body) return null
      if (!element.dataset.a11yStop) element.dataset.a11yStop = String(index)
      // This runs in the page, so it cannot reach a helper in the test's own scope.
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const styleOf = (node: Element) => {
        const style = getComputedStyle(node)
        return {
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineColor: style.outlineColor,
          boxShadow: style.boxShadow,
          borderColor: style.borderColor,
          backgroundColor: style.backgroundColor,
        }
      }
      const chain: Element[] = [element]
      for (let parent = element.parentElement; parent && chain.length < 3;) {
        chain.push(parent)
        parent = parent.parentElement
      }
      const box = element.getBoundingClientRect()
      const x = Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1)
      const y = Math.min(Math.max(box.top + Math.min(box.height / 2, 12), 0), innerHeight - 1)
      const hit = document.elementFromPoint(x, y)
      return {
        key: element.dataset.a11yStop,
        name: (
          element.getAttribute('aria-label') ||
          (element.getAttribute('aria-labelledby') ?? '')
            .split(/\s+/)
            .map((id) => (id ? (document.getElementById(id)?.textContent ?? '') : ''))
            .join(' ')
            .trim() ||
          ((element as HTMLInputElement).labels?.[0]?.textContent ?? '').trim() ||
          element.getAttribute('title') ||
          element.getAttribute('placeholder') ||
          element.textContent ||
          element.tagName
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 60),
        focused: chain.map(styleOf),
        inViewport:
          box.width > 0 &&
          box.height > 0 &&
          box.bottom > 0 &&
          box.right > 0 &&
          box.top < innerHeight &&
          box.left < innerWidth,
        unobstructed:
          hit !== null && (hit === element || element.contains(hit) || hit.contains(element)),
      }
    }, press)
    if (!stop) continue
    const looped = stops.length > 0 && stop.key === stops[0]!.key
    stops.push({ ...stop, unfocused: [] })
    if (looped) break
  }
  // The same elements, unfocused, for the comparison.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await page.mouse.move(0, 0)
  const unfocused = await page.evaluate(() =>
    Object.fromEntries(
      Array.from(document.querySelectorAll<HTMLElement>('[data-a11y-stop]')).map((element) => {
        const chain: Element[] = [element]
        for (let parent = element.parentElement; parent && chain.length < 3;) {
          chain.push(parent)
          parent = parent.parentElement
        }
        return [
          element.dataset.a11yStop,
          chain.map((node) => {
            const style = getComputedStyle(node)
            return {
              outlineStyle: style.outlineStyle,
              outlineWidth: style.outlineWidth,
              outlineColor: style.outlineColor,
              boxShadow: style.boxShadow,
              borderColor: style.borderColor,
              backgroundColor: style.backgroundColor,
            }
          }),
        ]
      })
    )
  )
  return stops.map((stop) => ({ ...stop, unfocused: unfocused[stop.key] ?? [] }))
}

/**
 * Marks every visible, enabled control inside `scope` before a traversal, and afterwards reads
 * which of them Tab reached.
 */
async function markControls(page: Page, scope: string) {
  await page.evaluate((selector) => {
    const root = document.querySelector(selector)
    if (!root) return
    const controls = root.querySelectorAll<HTMLElement>(
      'button,a[href],input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[tabindex="0"]'
    )
    for (const control of controls) {
      const box = control.getBoundingClientRect()
      const style = getComputedStyle(control)
      const disabled =
        (control as HTMLButtonElement).disabled === true ||
        control.getAttribute('aria-disabled') === 'true' ||
        control.closest('[inert]') !== null
      if (box.width === 0 || box.height === 0 || style.visibility === 'hidden' || disabled) continue
      if (control.tabIndex < 0) continue
      // The history rail is one roving Tab stop. Scrolling can change its representative.
      const stop = control.closest<HTMLElement>('[data-chat-history-rail]') ?? control
      stop.dataset.a11yRequired = '1'
    }
  }, scope)
}

async function reachedControls(page: Page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-a11y-required]')).map((control) => ({
      name: (control.getAttribute('aria-label') || control.textContent || control.tagName)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60),
      reached:
        control.dataset.a11yStop !== undefined ||
        (control.matches('[data-chat-history-rail]') &&
          control.querySelector('[data-a11y-stop]') !== null),
    }))
  )
}

/** A roving group uses arrows, and must expose every visible checkpoint through them. */
async function expectReachableHistoryItems(page: Page) {
  const rail = page.locator('[data-dev-chat] [data-chat-history-rail]')
  if (!(await rail.isVisible())) return
  const items = rail.getByRole('button')
  const tabStop = rail.locator('button[tabindex="0"]')
  await expect(tabStop).toHaveCount(1)
  await tabStop.focus()
  await page.keyboard.press('Home')
  const count = await items.count()
  for (let index = 0; index < count; index++) {
    await expect(items.nth(index)).toBeFocused()
    if (index + 1 < count) await page.keyboard.press('ArrowDown')
  }
}

function keyboardChecks(stops: Stop[], required: string[]) {
  // The closing stop is the first one again; it is counted for the wrap, not re-judged.
  const judged = stops.length > 1 ? stops.slice(0, -1) : stops
  return {
    keyboard: assessKeyboard(stops, required),
    focusVisible: assessFocusVisible(judged),
    focusNotObscured: assessFocusNotObscured(judged),
  }
}

/**
 * Findings this audit has filed against a dependency, by surface. Each case is marked as an
 * expected failure, so the suite stays runnable while the artifact stays red; when the defect
 * is fixed the case passes, `test.fail` turns that into a failure, and the entry must go.
 */
const FILED_DEFECTS: Readonly<Record<string, string>> = {}

function expectFiledDefect(surface: string) {
  const defect = FILED_DEFECTS[surface]
  if (defect) test.fail(true, defect)
}

function record(surface: Surface) {
  surfaces.push(surface)
  const failed = [
    ...(surface.axe?.status === 'fail'
      ? surface.axe.rules
          .filter((rule) => rule.impact === 'serious' || rule.impact === 'critical')
          // The targets name the elements, so a failure says where to look.
          .map((rule) => `axe ${rule.id} at ${JSON.stringify(rule.targets)}`)
      : []),
    ...Object.entries(surface.checks ?? {})
      .filter(([, check]) => check.status !== 'pass')
      .map(([name, check]) => `${name}: ${JSON.stringify(check)}`),
  ]
  expect(failed, `${surface.surface} accessibility findings`).toEqual([])
}

const SHELL_REQUIRED = ['Skip to content', 'Agent view', 'Dev view', 'App Library', 'User settings']

for (const [theme, width] of [
  ['light', 1280],
  ['dark', 1280],
  ['light', 375],
] as const) {
  test(`Agent view shell, empty workspace (${theme}, ${width}px)`, async ({ page, baseURL }) => {
    baseUrl = baseURL ?? ''
    await prepare(page, theme, width)
    await page.goto('/?view=agent')
    await expect(page.getByRole('button', { name: 'Agent view', exact: true })).toBeAttached({
      timeout: 60_000,
    })
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined)
    await settleStyles(page)
    const axeResult = await runAxe(page)
    const checks =
      width >= 1024
        ? keyboardChecks(await traverse(page), SHELL_REQUIRED)
        : // At phone width the rail and sidebars collapse behind their toggles; the traversal
          // must still reach the conversation controls and wrap.
          keyboardChecks(await traverse(page), ['Skip to content'])
    record({ surface: `agent-shell/${theme}/${width}`, axe: axeResult, checks })
  })
}

async function openTranscript(page: Page, state: string, theme: Theme, width = 1280) {
  await prepare(page, theme, width)
  await page.goto(`/?view=agent&chatE2e=visual&chatState=${state}`)
  await expect(page.locator('[data-chat-visual-state]')).toHaveAttribute(
    'data-chat-visual-state',
    state,
    { timeout: 60_000 }
  )
  await expect(page.locator('[data-dev-chat]')).toBeVisible()
  await page.evaluate((selected: Theme) => {
    document.documentElement.classList.toggle('dark', selected === 'dark')
    document.documentElement.classList.toggle('light', selected === 'light')
  }, theme)
  await settleStyles(page)
}

const TRANSCRIPT_STATES = [
  'empty',
  'conversation',
  'rich',
  'attention',
  'approval-long',
  'failed',
  'cancelled',
  'reconnect',
  'grounded',
  'calls',
  'results',
  'history',
] as const

for (const state of TRANSCRIPT_STATES) {
  for (const theme of ['light', 'dark'] as const) {
    test(`transcript: ${state} (${theme})`, async ({ page, baseURL }) => {
      baseUrl = baseURL ?? ''
      await openTranscript(page, state, theme)
      const axeResult = await runAxe(page)
      // One keyboard pass per state, in light: focus styles do not depend on the theme's hue.
      // Every control the transcript shows enabled must be a Tab stop; a state that has ended may
      // have no composer, and that is not a keyboard failure.
      let checks: Record<string, { status: string }> | undefined
      expectFiledDefect(`transcript/${state}/${theme}`)
      if (theme === 'light') {
        await markControls(page, '[data-dev-chat]')
        const stops = await traverse(page)
        checks = {
          ...keyboardChecks(stops, ['Conversation transcript']),
          reachability: assessReachability(await reachedControls(page)),
        }
        await expectReachableHistoryItems(page)
      }
      record({ surface: `transcript/${state}/${theme}`, axe: axeResult, checks })
    })
  }
}

test('transcript at 640px with text zoomed to 200% (rich, light)', async ({ page, baseURL }) => {
  baseUrl = baseURL ?? ''
  await openTranscript(page, 'rich', 'light', 640)
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%'
  })
  const axeResult = await runAxe(page)
  const log = page.getByRole('log', { name: 'Conversation transcript' })
  const overflow = await log.evaluate((element) => element.scrollWidth > element.clientWidth + 1)
  // 1.4.10 Reflow: at 640px with text at 200%, the transcript does not scroll sideways.
  const reflow: { status: string; detail?: string } = overflow
    ? { status: 'fail', detail: 'the transcript scrolls horizontally' }
    : { status: 'pass' }
  record({ surface: 'transcript/rich/light/640-zoom200', axe: axeResult, checks: { reflow } })
})

for (const state of ['code-stream', 'grounded-stream'] as const) {
  test(`streaming announcements and keyboard while streaming: ${state}`, async ({
    page,
    baseURL,
  }) => {
    baseUrl = baseURL ?? ''
    expectFiledDefect(`transcript/${state}/streaming`)
    await openTranscript(page, state, 'light')
    await page.evaluate(() => {
      const scope = window as unknown as {
        a11yLiveChanges: { role: string | null; live: string | null; text: string }[]
      }
      scope.a11yLiveChanges = []
      const regionSelector = '[aria-live],[role="log"],[role="status"],[role="alert"]'
      new MutationObserver((records) => {
        for (const change of records) {
          const element =
            change.target.nodeType === Node.ELEMENT_NODE
              ? (change.target as Element)
              : change.target.parentElement
          const region = element?.closest(regionSelector)
          if (!region) continue
          const text =
            change.type === 'characterData'
              ? (change.target.textContent ?? '')
              : Array.from(change.addedNodes)
                  .map((node) => node.textContent ?? '')
                  .join('')
          scope.a11yLiveChanges.push({
            role: region.getAttribute('role'),
            live: region.getAttribute('aria-live'),
            text: text.slice(0, 120),
          })
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true })
    })
    let appends = 0
    let busyWhileStreaming = true
    let midStreamAxe: ReturnType<typeof summarizeAxe> | undefined
    for (let step = 0; step < 9; step += 1) {
      await page.evaluate(() => window.dispatchEvent(new Event('chat-visual:append')))
      appends += 1
      await page.waitForTimeout(200)
      const assistant = page.getByRole('article', { name: 'Assistant' }).last()
      if ((await assistant.count()) > 0 && (await assistant.getAttribute('aria-busy')) !== 'true')
        busyWhileStreaming = false
      if (step === 1) midStreamAxe = await runAxe(page)
    }
    const changes = await page.evaluate(
      () =>
        (
          window as unknown as {
            a11yLiveChanges: { role: string | null; live: string | null; text: string }[]
          }
        ).a11yLiveChanges
    )
    const finalText = state === 'code-stream' ? 'That is all.' : 'garbage collector'
    const finalTextInLog = await page
      .getByRole('log', { name: 'Conversation transcript' })
      .getByText(finalText, { exact: false })
      .first()
      .isVisible()
      .catch(() => false)
    const streaming = assessStreamingAnnouncements({
      appends,
      mutations: changes,
      busyWhileStreaming,
      finalTextInLog,
    })
    await markControls(page, '[data-dev-chat]')
    const keyboard = {
      ...keyboardChecks(await traverse(page), [
        'Conversation transcript',
        'Message runtime',
        'Stop',
      ]),
      reachability: assessReachability(await reachedControls(page)),
    }
    record({
      surface: `transcript/${state}/streaming`,
      axe: midStreamAxe,
      checks: { streaming, ...keyboard },
    })
  })
}

for (const width of [375, 640]) {
  test(`reconnect leaves the composer reachable at ${width}px`, async ({ page, baseURL }) => {
    baseUrl = baseURL ?? ''
    await page.clock.install()
    await openTranscript(page, 'reconnect', 'light', width)
    // The gap is a toast that leaves on its own; Reconnect transcript stays in the header. A
    // toast that stayed would cover Send on a narrow window, so it must be gone by itself.
    const gap = page
      .getByRole('region', { name: 'Notifications' })
      .getByText('Transcript has a gap. Reconnect to recover it.')
    await expect(gap).toBeVisible()
    // Its own timer has to dismiss it within 15 s; the page's clock jumps there instead of waiting.
    await page.clock.fastForward(15_000)
    await expect(gap).toBeHidden()
    await expect(page.getByRole('button', { name: 'Reconnect transcript' })).toBeVisible()
    await markControls(page, '[data-dev-chat]')
    const stops = await traverse(page)
    const checks = {
      ...keyboardChecks(stops, ['Conversation transcript']),
      reachability: assessReachability(await reachedControls(page)),
    }
    record({ surface: `transcript/reconnect/light/${width}`, axe: await runAxe(page), checks })
  })
}
