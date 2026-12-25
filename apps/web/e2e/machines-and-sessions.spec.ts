import type { Page } from '@playwright/test'
import { resolve } from 'node:path'

import { expect, test } from './support/fixtures'
import type { SimulatedPeer } from './helpers/simulated-peer-link'

// Octy's Machines and Dev session pages on a phone (adea#407, adea#429): what they show of a
// machine, what they send it, and what they say when it is away. The machine is simulated in the
// page (helpers/simulated-peer-link.ts); the machine's own access checks are proven in
// apps/desktop/tests/peer-dev.test.ts.

const WORKSPACE = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'
const STUDIO = '11111111-1111-4111-8111-111111111111'
const sessionPath = (id: string) => `/machines/${WORKSPACE}/${STUDIO}/${id}`
const json = (body: unknown) => ({ contentType: 'application/json', json: body })
const node = (id: string, displayName: string, platform: string) => ({
  id,
  controlPlaneRuntimeNodeRefId: `node-${displayName}`,
  displayName,
  pairingState: 'paired',
  platform,
  softwareVersion: '0.170.0',
  lastSeenAt: '2026-12-25T00:00:00.000Z',
})

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

async function open(
  page: Page,
  path: string,
  machine: Partial<SimulatedPeer> = {},
  signedIn = true
) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => {
      const { pathname } = new URL(route.request().url())
      if (!signedIn && pathname === '/api/auth/get-session') return route.fulfill(json(null))
      if (!signedIn)
        return route.fulfill({ ...json({ code: 'unauthorized', message: 'Sign in' }), status: 401 })
      if (pathname === '/api/workspaces')
        return route.fulfill(
          json([
            {
              accent: null,
              id: WORKSPACE,
              isPersonal: true,
              logo: { kind: 'monogram' },
              name: 'Personal',
              scene: 'home',
              sortOrder: 0,
              updatedAt: '2026-12-25T00:00:00.000Z',
              version: 1,
            },
          ])
        )
      if (pathname.endsWith('/runtime-nodes'))
        return route.fulfill(
          json({
            nodes: [
              node(STUDIO, 'Studio', 'macOS'),
              node('22222222-2222-4222-8222-222222222222', 'omarchy', 'Linux'),
            ],
          })
        )
      if (pathname.endsWith('/relay/presence')) return route.fulfill(json({ machines: [] }))
      if (pathname.endsWith('/channels')) return route.fulfill(json([]))
      return route.fulfill(json(null))
    }
  )
  // The app keeps Home's document for offline use; the e2e Worker has no sign-in to serve it with.
  await page.route('**/home', (route) => route.fulfill({ contentType: 'text/html', body: '' }))
  await page.route(
    (url) => url.pathname.endsWith('/workspace-ui/src/machine-relay.ts'),
    (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `export * from '/@fs${resolve(process.cwd(), 'apps/web/e2e/helpers/simulated-peer-link.ts')}'
export const relayApprovalCopy = () => ({})`,
      })
  )
  const harness = '/__machines'
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/remote-access-harness-app.tsx')
  await page.route(`**${harness}**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      // In the page itself, because the dev server reloads it once when it first meets a dependency.
      body: `<html><body><div id="harness-root"></div><script type="module">import '/@fs${entry}'</script></body></html>`,
    })
  )
  await page.addInitScript((state) => {
    sessionStorage.setItem('simulatedPeer', JSON.stringify(state))
  }, machine)
  await page.goto(`${harness}?page=${encodeURIComponent(path)}`)
}

const asked = (page: Page, operation: string) =>
  page.evaluate(
    (name) => window.simulatedPeer.asked.filter((request) => request.operation === name),
    operation
  )

test('a session opens from the list, and its terminal takes keys', async ({ page }) => {
  await open(page, '/machines')
  await page.getByRole('link', { name: /Fix the login redirect/ }).click()
  await expect(page.locator('.dev-remote-terminal')).toContainText('Running the tests')

  await page.getByRole('button', { name: 'Esc' }).click()
  await page.getByRole('button', { name: 'Tab' }).click()
  await expect
    .poll(() => page.evaluate(() => window.simulatedPeer.typed))
    .toBe(String.fromCharCode(27, 9))
})

test('a keyboard can leave the terminal, and is told how', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await open(page, sessionPath('session-1'))
  await expect(page.locator('.dev-remote-terminal')).toContainText('Running the tests')
  const grid = page.locator('.dev-remote-terminal textarea')
  await grid.focus()
  // The program's own keys stay the program's.
  await page.keyboard.press('Tab')
  await page.keyboard.press('Escape')
  await expect(grid).toBeFocused()
  await expect(grid).toHaveAccessibleDescription('Ctrl+Shift+M leaves the terminal')
  await expect(page.getByText('Ctrl+Shift+M leaves the terminal')).toBeVisible()
  await page.keyboard.press('Control+Shift+M')
  await expect(page.getByRole('button', { name: 'Esc' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(grid).toBeFocused()
})

test('Tab passes a terminal that is only shown', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await open(page, sessionPath('session-1'), { access: 'view' })
  await expect(page.locator('.dev-remote-terminal')).toContainText('Running the tests')
  const grid = page.locator('.dev-remote-terminal textarea')
  await grid.focus()
  await page.keyboard.press('Tab')
  await expect(grid).not.toBeFocused()
  await expect(page.getByRole('button', { name: 'Select' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(grid).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(grid).not.toBeFocused()
})

test('a dropped connection reads on from the same place', async ({ page }) => {
  await open(page, sessionPath('session-1'))
  const terminal = page.locator('.dev-remote-terminal')
  await expect(terminal).toContainText('Running the tests')
  await page.evaluate(() => (window.simulatedPeer.dropReads = 2))
  await expect(page.getByText('Reconnecting…')).toBeVisible()
  await expect(page.getByText('Reconnecting…')).toHaveCount(0)
  const reads = await asked(page, 'peer.terminal.read')
  // One read from the start, then every later one from where the output ended.
  expect(reads.filter((read) => read.body.fromSequence === '0')).toHaveLength(1)
})

test('a program that started again is not followed as if it were the same one', async ({
  page,
}) => {
  await open(page, sessionPath('session-1'))
  await expect(page.locator('.dev-remote-terminal')).toContainText('Running the tests')
  await page.evaluate(() => (window.simulatedPeer.generation = 4))
  await expect(page.getByText('Terminal disconnected')).toBeVisible()
})

test('a permission prompt is answered once, for the request that was read', async ({ page }) => {
  await open(page, sessionPath('session-2'))
  const prompt = page.getByRole('list', { name: 'Waiting for you' })
  await expect(prompt).toContainText('Run the unit tests')
  await prompt.getByRole('button', { name: 'Allow once' }).click()
  await expect(prompt).toHaveCount(0)
  const answers = await asked(page, 'dev.session.answerHarnessApproval')
  expect(answers).toHaveLength(1)
  expect(answers[0]!.body).toMatchObject({
    approvalRequestId: 'ask-1',
    expectedGeneration: 1,
    effectDigest: `sha256:${'a'.repeat(64)}`,
    decision: 'approved',
  })
})

test('changes open a file, and a browser that may only view cannot commit or type', async ({
  page,
}) => {
  await open(page, sessionPath('session-1'), { access: 'view' })
  await expect(page.locator('.dev-remote-terminal')).toContainText('Running the tests')
  await expect(page.getByRole('button', { name: 'Esc' })).toHaveCount(0)
  expect(await asked(page, 'dev.terminal.resize')).toHaveLength(0)

  await page.getByRole('button', { name: 'Changes' }).click()
  await expect(page.getByText('redirect.ts', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Commit' })).toHaveCount(0)
  await page.getByText('redirect.ts', { exact: true }).click()
  await expect(page.getByText('return onlyThisSite(next)')).toBeVisible()
})

test('a session reads as a conversation', async ({ page }) => {
  await open(page, sessionPath('session-1'))
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(page.getByText('It now keeps only paths on this site.')).toBeVisible()
})

test('a machine that is away is said, and nothing opens anywhere else', async ({ page }) => {
  await open(page, sessionPath('session-1'), { offline: true })
  await expect(page.getByText(/not answering|Session not found/)).toBeVisible()
  expect(await asked(page, 'peer.terminal.read')).toHaveLength(0)
})

test('an old link to a session opens that session', async ({ page }) => {
  await open(page, `/dev?workspace=${WORKSPACE}&machine=account:${STUDIO}&session=session-2`)
  await expect(page.getByRole('heading', { name: 'Add offline drafts' })).toBeVisible()
})

const link = (code: string, expires: number) =>
  `/machines/pair#v=1&w=${WORKSPACE}&c=${code}&e=${expires}`
const soon = () => Math.floor(Date.now() / 1000) + 300

test.describe('pairing', () => {
  test('trusts the workspace whose code was scanned', async ({ page }) => {
    await open(page, link('AAAA-BBBB-CCCC-DDDD', soon()))
    await expect(page.getByText('Paired', { exact: true })).toBeVisible()
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem('trusted')))
      .toBe('AAAA-BBBB-CCCC-DDDD')
  })

  test('refuses a workspace that answers with another code', async ({ page }) => {
    await open(page, link('EEEE-FFFF-GGGG-HHHH', soon()))
    await expect(page.getByText('The codes do not match')).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem('trusted'))).toBeNull()
  })

  test('asks a signed-out person to sign in first', async ({ page, consoleGuard }) => {
    consoleGuard.expect({
      why: 'nobody is signed in, so the workspace list answers 401',
      status: 401,
      url: /\/api\/workspaces$/,
    })
    await open(page, link('AAAA-BBBB-CCCC-DDDD', soon()), {}, false)
    await expect(page.getByText('Sign in to pair this device.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  })

  test('refuses a link past its time', async ({ page }) => {
    await open(page, link('AAAA-BBBB-CCCC-DDDD', soon() - 7200))
    await expect(page.getByText(/expired/i).first()).toBeVisible()
  })
})
