import { defaultPushPreferences } from '@adea-ai/types/push'
import type { Locator, Page } from '@playwright/test'
import axe from 'axe-core'
import { resolve } from 'node:path'

import { expect, test } from './helpers/app-harness-test'
import { approveBrowser, signedInSession } from './helpers/approved-browser'

declare global {
  interface Window {
    axe: typeof axe
  }
}

// Every Octy page at the window sizes it is used in, and with the text at double size: nothing
// slides sideways, the title stays readable, and a finger can hit every control.

const timestamp = '2026-11-13T04:00:00.000Z'
const userId = 'user-layout'
const workspace = {
  accent: null,
  id: 'workspace-layout',
  isPersonal: true,
  logo: { kind: 'monogram' as const },
  name: 'A workspace with quite a long name',
  scene: 'home',
  sortOrder: 0,
  updatedAt: timestamp,
  version: 1,
}
const conversation = {
  createdAt: timestamp,
  id: 'chn-octy',
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [],
  sortOrder: 0,
  title: 'Plan the release and check every page on a phone',
  updatedAt: timestamp,
  version: 1,
  visibility: 'participants',
  workspaceId: workspace.id,
}

const tasks = (lifecycleState: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    artifactRefs: [],
    conversation: { channelId: conversation.id },
    createdAt: timestamp,
    dependencyIds: [],
    id: `${lifecycleState}-${index}`,
    kind: 'task',
    lifecycleState,
    priority: 'normal',
    title: `Check page ${index + 1} on a phone and write down what does not fit`,
    updatedAt: timestamp,
    version: 1,
    workspaceId: workspace.id,
  }))

const PAGES = [
  { path: '/home', title: 'Home' },
  { path: '/home/usage', title: 'Usage' },
  { path: '/approvals', title: 'Approvals' },
  { path: '/agents/new', title: 'New conversation' },
  { path: `/agents/${workspace.id}/${conversation.id}`, title: conversation.title },
  { path: '/tasks', title: 'Tasks' },
  { path: '/machines', title: 'Machines' },
  { path: '/machines/pair', title: 'Pair this device' },
  { path: '/machines/new', title: 'New session' },
  { path: '/connections', title: 'Connections' },
  { path: '/connections/plugins', title: 'Plugins' },
  { path: '/connections/agents', title: 'Connected agents' },
  { path: '/connections/providers', title: 'Provider accounts' },
  { path: '/settings', title: 'Settings' },
  { path: '/settings/appearance', title: 'Appearance' },
  { path: '/settings/notifications', title: 'Notifications' },
  { path: '/settings/voice', title: 'Voice' },
  { path: '/settings/accessibility', title: 'Accessibility' },
  { path: '/settings/security', title: 'Security and privacy' },
  { path: '/settings/data', title: 'Data and storage' },
  { path: '/settings/diagnostics', title: 'Devices and diagnostics' },
  { path: '/settings/team', title: 'People and agents' },
]

const SIZES = [
  { name: 'a small phone', width: 320, height: 640, touch: true },
  { name: 'a phone on its side', width: 844, height: 390, touch: true },
  { name: 'a tablet', width: 820, height: 1180, touch: true },
  { name: 'a desktop', width: 1440, height: 900, touch: false },
]

const ABORTED_EVENTS = {
  why: 'the workspace mock aborts the event stream and calls to a machine',
  message: /^Failed to load resource: net::ERR_FAILED$/,
}

const json = (body: unknown) => ({ contentType: 'application/json', json: body })

async function mockWorkspace(page: Page) {
  const base = `**/api/v1/workspaces/${workspace.id}`
  await page.route('**/api/workspaces', (route) => route.fulfill(json([workspace])))
  await page.route(
    (url) => url.pathname === `/api/v1/workspaces/${workspace.id}/channels`,
    (route) => route.fulfill(json([conversation]))
  )
  await page.route(`${base}/channels/*/lead-turns**`, (route) =>
    route.fulfill(json({ leadTurns: [] }))
  )
  await page.route(`${base}/channels/*/guest-shares`, (route) =>
    route.fulfill(json({ shares: [] }))
  )
  await page.route(`${base}/channels/*/messages**`, (route) =>
    route.fulfill(json({ messages: [] }))
  )
  for (const part of ['agents', 'projects', 'tasks'])
    await page.route(`${base}/${part}`, (route) => route.fulfill(json([])))
  await page.route(`${base}/members`, (route) => route.fulfill(json({ members: [] })))
  await page.route(`${base}/artifacts**`, (route) => {
    const query = new URL(route.request().url()).searchParams
    return route.fulfill(
      json(query.has('limit') || query.has('before') || query.has('ids') ? { artifacts: [] } : [])
    )
  })
  await page.route(`${base}/read-state`, (route) => route.fulfill(json({ readState: [] })))
  // Answers as a server without the batched read, so the app asks the routes mocked here one by one.
  await page.route(`${base}/relay/machines`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '' })
  )
  await page.route(`${base}/relay/presence`, (route) =>
    route.fulfill(
      json({ machines: [{ deviceId: 'primary-machine', online: true, lastSeenAt: timestamp }] })
    )
  )
  await page.route(`${base}/relay/octy-host`, (route) =>
    route.fulfill(json({ host: null, updatedAt: null }))
  )
  // The page's own machine answers no call, so its pages show what they say then.
  await page.route(`${base}/runtime-nodes/*/relay`, (route) => route.abort())
  await page.route('**/api/v1/account/external-agents', (route) =>
    route.fulfill(json({ agents: [] }))
  )
  // Notifications on, with quiet hours: the most that page ever shows.
  await page.context().grantPermissions(['notifications'])
  await page.route('**/api/v1/account/push**', (route) =>
    route.fulfill(
      json({
        platforms: ['web'],
        publicKey: null,
        device: {
          id: 'device-layout',
          platform: 'web',
          preferences: {
            ...defaultPushPreferences,
            quietHours: { ...defaultPushPreferences.quietHours, enabled: true },
          },
          timeZone: 'UTC',
        },
      })
    )
  )
  await page.route('**/api/marketplace/catalog', (route) =>
    route.fulfill(json({ artifacts: [], catalogId: 'c', releaseId: 'c', state: 'ready' }))
  )
  await page.route(`${base}/events**`, (route) => route.abort())
  await page.route('**/api/auth/get-session', (route) =>
    route.fulfill(json(signedInSession(userId)))
  )
  // The app keeps Home's document for offline use; the e2e Worker has no sign-in to serve it with.
  await page.route('**/home', (route) => route.fulfill({ contentType: 'text/html', body: '' }))
  await page.route('**/api/auth/list-sessions', (route) => route.fulfill(json([])))
  await approveBrowser(page, {
    workspaceId: workspace.id,
    userId,
    bootstrap: {
      activeWorkspace: workspace,
      principal: { temporary: false, userId },
      sessionRotated: false,
      workspaces: [workspace],
    },
  })
}

async function open(page: Page, path: string, title: string, textSize = '100%') {
  const harness = '/__octy-layout'
  await page.route(`**${harness}**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="en" style="font-size:${textSize}"><head><title>Octy</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="harness-root"></div></body></html>`,
    })
  )
  await page.goto(`${harness}?page=${encodeURIComponent(path)}`)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/remote-access-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
  await expect(page.getByRole('heading', { level: 1, name: title }).first()).toBeAttached()
  await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0)
}

/** How far the page can be pushed sideways, and the visible controls a finger could miss. */
const measure = (page: Page) =>
  page.evaluate(() => {
    const controls = [
      ...document.querySelectorAll<HTMLElement>('button, [role="button"], a[data-slot]'),
    ]
    return {
      sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      small: controls
        .filter((element) => element.checkVisibility({ visibilityProperty: true }))
        .filter((element) => element.getBoundingClientRect().width > 1)
        .map((element) => {
          const box = element.getBoundingClientRect()
          // A control may be drawn smaller than it can be touched: the difference is its `::before`.
          const area = getComputedStyle(element, '::before')
          return {
            name: element.getAttribute('aria-label') ?? element.innerText.trim(),
            width: Math.max(box.width, Number.parseFloat(area.width) || 0),
            height: Math.max(box.height, Number.parseFloat(area.height) || 0),
          }
        })
        .filter(({ width, height }) => width < 43.5 || height < 43.5),
    }
  })

async function axeViolations(page: Page) {
  await page.addScriptTag({ content: axe.source })
  return page.evaluate(async () => {
    const { violations } = await window.axe.run(document, {
      runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
    })
    // axe counts the initials in the account picture as a visible label. They stand in for a photo
    // and are hidden from assistive technology, so the link's name need not contain them.
    return violations.flatMap(({ id, nodes }) =>
      nodes
        .map(({ target }) => target.join(' '))
        .filter(
          (target) =>
            id !== 'label-content-name-mismatch' ||
            !document.querySelector(target)?.firstElementChild?.matches('[aria-hidden="true"]')
        )
        .map((target) => `${id}: ${target}`)
    )
  })
}

for (const size of SIZES) {
  test.describe(`Octy pages on ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch })

    for (const { path, title } of PAGES)
      test(`${title} fits and can be used by touch`, async ({ page, consoleGuard }) => {
        consoleGuard.expect(ABORTED_EVENTS)
        await mockWorkspace(page)
        await open(page, path, title)
        const { sideways, small } = await measure(page)
        expect(sideways).toBeLessThanOrEqual(0)
        if (size.touch) expect(small).toEqual([])
        expect(await axeViolations(page)).toEqual([])
      })
  })
}

test.describe('Octy pages on a phone with double-size text', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

  for (const { path, title } of PAGES)
    test(`${title} still fits`, async ({ page, consoleGuard }) => {
      consoleGuard.expect(ABORTED_EVENTS)
      await mockWorkspace(page)
      await open(page, path, title, '200%')
      expect((await measure(page)).sideways).toBeLessThanOrEqual(0)
      // A title may end in an ellipsis, but never after only a letter or two.
      const width = await page
        .getByRole('heading', { level: 1, name: title })
        .first()
        .evaluate((heading) => heading.getBoundingClientRect().width)
      expect(width).toBeGreaterThan(120)
    })
})

/** The controls and texts of `selector` a person can't see whole: cut off, or covered by something else. */
const hidden = (page: Page, selector: string) =>
  page.evaluate(
    (query) =>
      [...document.querySelectorAll<HTMLElement>(query)]
        .filter((element) => element.checkVisibility({ visibilityProperty: true }))
        .flatMap((element) => {
          const name = element.getAttribute('aria-label') ?? element.innerText.trim()
          const box = element.getBoundingClientRect()
          const on = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
          const cut = [element, ...element.querySelectorAll<HTMLElement>('*')].some(
            (part) =>
              part.scrollWidth > part.clientWidth + 1 &&
              getComputedStyle(part).overflowX !== 'visible'
          )
          const outside = box.left < -1 || box.right > window.innerWidth + 1
          const covered = !on || !(element.contains(on) || on.contains(element))
          return cut || outside || covered ? [{ name, cut, outside, covered }] : []
        }),
    selector
  )

/** The sides on which what scrolls or clips around `control` hides a part of it. */
const cutOff = (control: Locator) =>
  control.evaluate((element) => {
    const box = element.getBoundingClientRect()
    let [left, top, right, bottom] = [0, 0, window.innerWidth, window.innerHeight]
    for (let around = element.parentElement; around; around = around.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(around)
      const edge = around.getBoundingClientRect()
      if (overflowX !== 'visible') {
        left = Math.max(left, edge.left + around.clientLeft)
        right = Math.min(right, edge.left + around.clientLeft + around.clientWidth)
      }
      if (overflowY !== 'visible') {
        top = Math.max(top, edge.top + around.clientTop)
        bottom = Math.min(bottom, edge.top + around.clientTop + around.clientHeight)
      }
    }
    const over = {
      left: left - box.left,
      top: top - box.top,
      right: box.right - right,
      bottom: box.bottom - bottom,
    }
    return Object.entries(over)
      .filter(([, by]) => by > 1)
      .map(
        ([side, by]) =>
          `${side} by ${Math.round(by)} of ${Math.round(box.width)}×${Math.round(box.height)}`
      )
  })

for (const textSize of ['100%', '150%', '200%'])
  test.describe(`Octy with ${textSize} text`, () => {
    test.use({ hasTouch: true })

    test('Accessibility names its way to text size whole', async ({ page, consoleGuard }) => {
      consoleGuard.expect(ABORTED_EVENTS)
      await page.setViewportSize({ width: 390, height: 844 })
      await mockWorkspace(page)
      await open(page, '/settings/accessibility', 'Accessibility', textSize)
      expect(await hidden(page, '[aria-label="Accessibility"] a')).toEqual([])
    })

    for (const [width, height] of [
      [390, 844],
      [844, 390],
      [820, 1180],
    ] as const) {
      test(`Home’s widgets keep their names at ${width}×${height}`, async ({
        page,
        consoleGuard,
      }) => {
        consoleGuard.expect(ABORTED_EVENTS)
        await page.setViewportSize({ width, height })
        await mockWorkspace(page)
        await open(page, '/home', 'Home', textSize)
        const titles = page.locator('[aria-label="Home"] h3 a')
        await expect(titles.first()).toBeVisible()
        const cut = await titles.evaluateAll((links) =>
          links
            .filter((link) => link.scrollWidth > link.clientWidth + 1)
            .map((link) => `${link.textContent}: ${link.clientWidth} of ${link.scrollWidth}`)
        )
        expect(cut).toEqual([])
        expect((await measure(page)).sideways).toBeLessThanOrEqual(0)
      })

      test(`the offline notice leaves the navigation free at ${width}×${height}`, async ({
        page,
        consoleGuard,
      }) => {
        consoleGuard.expect(ABORTED_EVENTS)
        await page.setViewportSize({ width, height })
        await mockWorkspace(page)
        await open(page, '/home/usage', 'Usage', textSize)
        await page.route('**/api/workspaces', (route) => route.abort())
        await page.evaluate(() => window.dispatchEvent(new Event('offline')))
        await expect(page.getByText("You're offline")).toBeVisible()
        expect(await hidden(page, 'nav[aria-label="Octy"] a')).toEqual([])
        await page.evaluate(() => window.remoteOpen?.('/home'))
        await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeAttached()
        expect(await hidden(page, 'nav[aria-label="Octy"] a')).toEqual([])
      })
    }

    for (const [width, height] of [
      [390, 844],
      [844, 390],
      [1180, 820],
    ] as const)
      test(`searching tasks by keyboard shows what has focus at ${width}×${height}`, async ({
        page,
        consoleGuard,
      }) => {
        consoleGuard.expect(ABORTED_EVENTS)
        await page.setViewportSize({ width, height })
        await mockWorkspace(page)
        await page.route(`**/api/v1/workspaces/${workspace.id}/tasks`, (route) =>
          route.fulfill(json([...tasks('in_progress', 39), ...tasks('in_review', 41)]))
        )
        await page.route(`**/api/v1/workspaces/${workspace.id}/lead-turns**`, (route) =>
          route.fulfill(json({ leadTurns: [] }))
        )
        await open(page, '/tasks', 'Tasks', textSize)
        const search = page.getByRole('button', { name: 'Search tasks' })
        await search.press('Enter')
        const field = page.getByRole('searchbox', { name: 'Search tasks' })
        await expect(field).toBeFocused()

        const statuses = page.getByRole('group', { name: 'Filter by status' }).getByRole('button')
        const count = await statuses.count()
        await page.keyboard.press('Tab')
        for (let index = 0; index < count; index++) {
          await page.keyboard.press('Tab')
          await expect(statuses.nth(index)).toBeFocused()
          await expect.poll(() => cutOff(statuses.nth(index))).toEqual([])
        }
        for (let index = count - 2; index >= 0; index--) {
          await page.keyboard.press('Shift+Tab')
          await expect(statuses.nth(index)).toBeFocused()
          await expect.poll(() => cutOff(statuses.nth(index))).toEqual([])
        }

        const ready = statuses.filter({ hasText: 'Ready for review' })
        await ready.press('Space')
        await expect(ready).toHaveAttribute('aria-pressed', 'true')
        // The rows come in pages, so the last one is drawn once the end of the others is near.
        const row = (index: number) => page.locator(`[data-task-row="in_review-${index}"]`)
        await row(39).scrollIntoViewIfNeeded()
        await expect(row(40)).toBeAttached()
        await row(40).focus()
        await expect(row(40)).toBeFocused()
        await expect.poll(() => cutOff(row(40))).toEqual([])

        await field.press('Escape')
        await expect(search).toBeFocused()
        await expect.poll(() => cutOff(search)).toEqual([])
      })

    test('turning the phone keeps the task in hand in view', async ({ page, consoleGuard }) => {
      consoleGuard.expect(ABORTED_EVENTS)
      await page.setViewportSize({ width: 390, height: 844 })
      await mockWorkspace(page)
      await page.route(`**/api/v1/workspaces/${workspace.id}/tasks`, (route) =>
        route.fulfill(json([...tasks('in_progress', 3), ...tasks('completed', 6)]))
      )
      await page.route(`**/api/v1/workspaces/${workspace.id}/lead-turns**`, (route) =>
        route.fulfill(json({ leadTurns: [] }))
      )
      await open(page, '/tasks', 'Tasks', textSize)
      const group = page.getByRole('button', { name: /^Resolved/ })
      await group.press('Enter')
      const row = page.locator('[data-task-row="completed-1"]')
      await row.focus()
      const seen = () =>
        row.evaluate((element) => {
          const box = element.getBoundingClientRect()
          const at = [0.1, 0.3, 0.5, 0.7, 0.9].filter((part) => {
            const on = document.elementFromPoint(box.x + box.width / 2, box.y + box.height * part)
            return on !== null && element.contains(on)
          })
          return at.length / 5
        })
      for (const [width, height] of [
        [844, 390],
        [390, 844],
        [844, 390],
      ] as const) {
        await page.setViewportSize({ width, height })
        await expect(row).toBeFocused()
        await expect(group).toHaveAttribute('aria-expanded', 'true')
        await expect.poll(seen).toBe(1)
      }
    })
  })

// A message sent before the page knows its agent would be posted for nobody to answer.
test('a conversation opens once it knows who answers in it', async ({ page, consoleGuard }) => {
  consoleGuard.expect(ABORTED_EVENTS)
  await mockWorkspace(page)
  await open(page, '/settings', 'Settings')
  const known = Promise.withResolvers<void>()
  await page.route(`**/api/v1/workspaces/${workspace.id}/agents`, async (route) => {
    await known.promise
    await route.fulfill(json([]))
  })
  await page.evaluate(
    (path) => window.remoteOpen?.(path),
    `/agents/${workspace.id}/${conversation.id}`
  )
  await expect(
    page.getByRole('heading', { level: 1, name: conversation.title }).first()
  ).toBeAttached()
  const send = page.getByRole('button', { name: 'Send message' })
  // Everything else about the conversation has been read by then.
  await expect(send.waitFor({ timeout: 3000 })).rejects.toThrow('Timeout')
  await expect(page.getByRole('status', { name: 'Loading conversation' })).toBeVisible()
  known.resolve()
  await expect(send).toBeVisible()
})

test('the choice to use less data stays on this device', async ({ page, consoleGuard }) => {
  consoleGuard.expect(ABORTED_EVENTS)
  await mockWorkspace(page)
  await open(page, '/settings/data', 'Data and storage')
  const less = page.getByRole('switch', { name: 'Use less data' })
  await expect(less).not.toBeChecked()
  await less.press('Space')
  await expect(less).toBeChecked()
  await open(page, '/settings/data', 'Data and storage')
  await expect(less).toBeChecked()
})
