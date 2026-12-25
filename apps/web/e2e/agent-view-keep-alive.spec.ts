// Agent view stays mounted, hidden, while the App Library (or another view) shows, so switching
// back does not rebuild its sidebar, transcript and composer. While hidden it must not act on
// window shortcuts. Every workspace API is mocked, so no database is needed.
import { expect, test, type Page } from './support/fixtures'

const timestamp = '2026-10-19T10:00:00.000Z'
const workspace = {
  id: 'workspace-keep-alive',
  name: 'Work',
  scene: 'work',
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: timestamp,
}

async function openShell(page: Page) {
  const markAllRead: string[] = []
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('adea:e2e-initialized')) {
      localStorage.clear()
      localStorage.setItem('appearance', JSON.stringify({ version: 2, mode: 'light' }))
      localStorage.setItem(
        'adea:rail-preferences:v1',
        JSON.stringify({ version: 1, order: ['agent', 'dev'], hidden: [] })
      )
      sessionStorage.setItem('adea:e2e-initialized', 'true')
    }
  })
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: 'keep-alive-e2e-user' },
        workspaces: [workspace],
      },
    })
  )
  await page.route('**/api/v1/workspaces/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.includes('/read-state')) {
      if (route.request().method() === 'POST') markAllRead.push(route.request().postData() ?? '')
      return route.fulfill({ contentType: 'application/json', json: { readState: [] } })
    }
    if (url.pathname.endsWith('/messages'))
      return route.fulfill({
        contentType: 'application/json',
        json: { messages: [], nextAfterSequence: null },
      })
    if (route.request().method() !== 'GET')
      return route.fulfill({ contentType: 'application/json', json: {} })
    if (url.pathname.endsWith('/search'))
      return route.fulfill({ contentType: 'application/json', json: { results: [] } })
    if (url.pathname.endsWith('/artifacts')) {
      const paged = ['limit', 'before', 'ids'].some((parameter) => url.searchParams.has(parameter))
      return route.fulfill({
        contentType: 'application/json',
        json: paged ? { artifacts: [] } : [],
      })
    }
    return route.fulfill({ contentType: 'application/json', json: [] })
  })
  await page.goto('/', { timeout: 60_000 })
  await expect(page.getByRole('navigation', { name: 'Adea navigation' })).toBeVisible({
    timeout: 60_000,
  })
  return { markAllRead }
}

const railButton = (page: Page, name: string) =>
  page
    .getByRole('navigation', { name: 'Adea navigation' })
    .getByRole('button', { name, exact: true })

test('Agent view keeps its DOM across a trip to the library and ignores shortcuts while hidden', async ({
  page,
}) => {
  const { markAllRead } = await openShell(page)
  const agentMain = page.locator(
    'main.conventional-workspace:not(.conventional-workspace--loading)'
  )
  await expect(agentMain).toBeVisible({ timeout: 60_000 })
  await agentMain.evaluate((element) => element.setAttribute('data-keep-alive-probe', ''))

  await railButton(page, 'App Library').click()
  await expect(page).toHaveURL(/app=library/)
  const kept = page.locator('main.conventional-workspace[data-keep-alive-probe]')
  await expect(kept).toHaveCount(1)
  await expect(kept).toBeHidden()

  // Mark everything read belongs to Agent view: hidden, the shortcut does nothing.
  await page.keyboard.press('ControlOrMeta+Shift+A')

  await railButton(page, 'Agent view').click()
  await expect(page).not.toHaveURL(/app=library/)
  // The same element shows again: switching back did not rebuild the view.
  await expect(kept).toBeVisible()

  // Shown, the shortcut marks everything read. Its request is the only one: had the hidden view
  // acted, its request would have been sent first.
  const sent = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().includes('/read-state')
  )
  await page.keyboard.press('ControlOrMeta+Shift+A')
  await sent
  expect(markAllRead).toHaveLength(1)
})

test('a failed re-read after a dropped connection keeps the open workspace', async ({
  consoleGuard,
  context,
  page,
}) => {
  test.setTimeout(150_000)
  consoleGuard.expect({
    why: 'the reads after the reconnect are refused on purpose',
    status: 503,
    url: /\/api\/(v1\/)?workspaces\//,
  })
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: [workspace] }))
  await openShell(page)
  const agentMain = page.locator(
    'main.conventional-workspace:not(.conventional-workspace--loading)'
  )
  await expect(agentMain).toBeVisible({ timeout: 60_000 })
  const picker = page.getByText('Choose workspace', { exact: true })
  await expect(picker).toHaveCount(0)

  // Reads are fresh for 30 seconds; only an older one is read again on reconnect.
  await page.waitForTimeout(31_000)
  let refused = 0
  await page.route('**/api/workspaces/bootstrap', (route) => {
    refused += 1
    return route.fulfill({ status: 503, json: { error: 'unavailable' } })
  })
  await context.setOffline(true)
  await context.setOffline(false)
  await expect.poll(() => refused, { timeout: 30_000 }).toBeGreaterThan(2)
  // Past the last retry (they back off to 4 seconds), so the read has settled as failed.
  await page.waitForTimeout(12_000)

  await expect(page.getByText('Something interrupted the workspace')).toHaveCount(0)
  await expect(picker).toHaveCount(0)
  await expect(agentMain).toBeVisible()
})
