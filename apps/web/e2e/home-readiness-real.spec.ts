// Real-backend Home readiness journey (#1214). No request is mocked: `page.route` is
// never used. The browser runs the production shell against the dev server, which
// talks to the owned, disposable Postgres named by DATABASE_URL. Browser sessions
// are the app's own temporary sessions, minted by the bootstrap route.
//
// Model connections live on the member's main machine (provider keys in its OS keychain, Pi on the
// device), reached only over an approved device relay. This browser never approved one, so the
// lead is reported as the app really renders it before any key exists: setup-blocked with unknown
// placement, never ready, and no model runs. Adea serves no hosted model-connections fallback.
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { and, eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../../packages/db/src/connection'
import { agents, leadTurnIntents, messages, workspaces } from '../../../packages/db/src/schema'

// Same fallback contract as playwright.config.ts: CI provides DATABASE_URL; local shells fall back
// to the compose Postgres that `bun run test:e2e` starts (scripts/e2e/e2e-setup.ts). A missing or
// unreachable database fails the journey; it never skips.
const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable'

type Bootstrap = {
  activeWorkspace: { id: string; name: string; isPersonal?: boolean } | null
  workspaces: { id: string; name: string; isPersonal?: boolean }[]
}

let connection: DatabaseConnection
test.beforeAll(async ({ browser }) => {
  connection = createDatabase(databaseUrl)
  // A cold dev server re-optimizes its dependencies on the first page loads; one warm-up walk
  // through the Home shell runs before the proofs, so the first proof is not the cold one.
  const context = await browser.newContext()
  const page = await context.newPage()
  await openHome(page)
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible({
    timeout: 120_000,
  })
  await context.close()
})
test.afterAll(async () => {
  await connection.close()
})

/** A fresh browser context: no cookies, so the first bootstrap mints the temporary session. */
async function freshContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext()
}

/** Opens the root shell and returns the bootstrap the page received. */
async function openHome(page: Page): Promise<Bootstrap> {
  const bootstrapped = page.waitForResponse(
    (candidate) => candidate.url().includes('/api/workspaces/bootstrap'),
    { timeout: 60_000 }
  )
  await page.goto('/')
  return (await (await bootstrapped).json()) as Bootstrap
}

/** The lead rows of one workspace, read from the database. */
async function leadsIn(workspaceId: string) {
  return connection.db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isWorkspaceLead, true)))
}

/** Rows that model inference or execution would create, counted for one workspace. */
async function executionFootprint(workspaceId: string) {
  const [intents, chat] = await Promise.all([
    connection.db
      .select({ id: leadTurnIntents.id })
      .from(leadTurnIntents)
      .where(eq(leadTurnIntents.workspaceId, workspaceId)),
    connection.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.workspaceId, workspaceId)),
  ])
  return { intents: intents.length, messages: chat.length }
}

/** Requests the page sent after `reset()`, recorded without interfering with them. */
function recordRequests(page: Page) {
  const seen: { body: string | null; method: string; url: string }[] = []
  page.on('request', (request) =>
    seen.push({ body: request.postData(), method: request.method(), url: request.url() })
  )
  return {
    seen,
    reset: () => {
      seen.length = 0
    },
  }
}

/** The only POST a browse may send: the session bootstrap. */
function isBrowseRead(entry: { url: string }): boolean {
  return new URL(entry.url).pathname === '/api/workspaces/bootstrap'
}

const MODEL_CONNECTIONS_API = /^\/api\/.*\/model-connections(\/|$)/

/** Requests for model connections: only the approved machine relay serves them, never Adea. */
function modelConnectionRequests(seen: readonly { url: string }[]) {
  return seen.filter((entry) => MODEL_CONNECTIONS_API.test(new URL(entry.url).pathname))
}

/** Opens the active workspace's settings section the way the real-shell specs do. */
async function openWorkspaceSettings(page: Page, section: 'workspace-general' | 'machine-octy') {
  await page.evaluate((name) => {
    window.location.hash = `settings/${name}`
  }, section)
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(settings).toBeVisible({ timeout: 30_000 })
  return settings
}

/**
 * The lead's setup state, read where it is shown: Settings › Machines › Octy › Agent models. The
 * Agents roster provisions the lead without a visible status block.
 */
async function leadSetupState(page: Page) {
  const settings = await openWorkspaceSettings(page, 'machine-octy')
  await expect(settings.getByRole('heading', { name: 'Agent models' })).toBeVisible({
    timeout: 30_000,
  })
  return settings.getByTestId('lead-setup-state')
}

async function closeSettings(page: Page) {
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.press('Escape')
  await expect(settings).toBeHidden()
}

/** Waits until the Agents surface has provisioned exactly one lead in the workspace. */
async function expectOneLead(workspaceId: string) {
  await expect.poll(async () => (await leadsIn(workspaceId)).length, { timeout: 60_000 }).toBe(1)
}

/**
 * Execution routes. Anchored to the app's API: a bare `/progress/` segment also names the dev
 * server's own module files (`.../@adea-ai/ui/src/components/ui/progress/index.ts`, requested the
 * first time a context renders a Progress), which are not execution requests.
 */
const EXECUTION_PATH = /^\/api\/.*\/(lead-turn|lead-turns|prepare|progress)(\/|$)/

/**
 * Home reads its stored lead-turn list, including active turns for Tasks. These GETs
 * query Adea's database without starting or contacting a machine. Match only the supported
 * list queries; other lead-turn requests still count as execution.
 */
function isLeadTurnListRead(entry: { method: string; url: string }): boolean {
  const url = new URL(entry.url)
  return (
    entry.method === 'GET' &&
    /^\/api\/v1\/workspaces\/[^/]+\/lead-turns$/.test(url.pathname) &&
    (url.search === '?state=awaiting_input' ||
      /^\?state=active(&channelIds=[^&]*)?$/.test(url.search))
  )
}

/** Requests on an execution route, less Home's read-only lead-turn list queries. */
function executionRequests(seen: readonly { method: string; url: string }[]) {
  return seen.filter(
    (entry) => EXECUTION_PATH.test(new URL(entry.url).pathname) && !isLeadTurnListRead(entry)
  )
}

test('Home bootstraps, provisions its lead once, and the server refuses to delete it', async ({
  browser,
}, testInfo) => {
  const context = await freshContext(browser)
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const requests = recordRequests(page)

  const boot = await openHome(page)
  const home = boot.activeWorkspace!
  expect(home.isPersonal).toBe(true)

  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible({
    timeout: 60_000,
  })

  // Agents entry: the structural lead is provisioned because none exists.
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expectOneLead(home.id)
  const leads = await leadsIn(home.id)
  await page.screenshot({ path: testInfo.outputPath('home-lead-provisioned.png') })
  await expect(await leadSetupState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 60_000,
  })
  await closeSettings(page)

  // Reload and re-enter: the same lead is read back, and no second provisioning write is sent.
  requests.reset()
  await page.reload()
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expect(await leadSetupState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 60_000,
  })
  await closeSettings(page)
  expect(
    requests.seen.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/agents/lead'))
  ).toEqual([])
  expect(await leadsIn(home.id)).toEqual(leads)

  // Home is protected: the server refuses deletion from the page's own origin.
  const refusal = await page.evaluate(async (id) => {
    const response = await fetch(`/api/workspaces/${id}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmationName: 'Home', expectedVersion: 1 }),
    })
    return { status: response.status, body: await response.text() }
  }, home.id)
  testInfo.attach('home-delete-refusal', {
    body: JSON.stringify(refusal),
    contentType: 'application/json',
  })
  expect(refusal.status).toBeGreaterThanOrEqual(400)
  expect(refusal.body).toContain('workspace_personal_protected')
  const [row] = await connection.db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, home.id))
  expect(row?.id).toBe(home.id)

  // The settings surface offers no deletion path for Home.
  const details = await openWorkspaceSettings(page, 'workspace-general')
  await expect(details).toContainText('Home can’t be archived or deleted.')
  await expect(details.getByRole('button', { name: 'Delete workspace' })).toHaveCount(0)
  expect(pageErrors).toEqual([])
  await context.close()
})

test('a blank optional workspace gets its own lead and copies nothing from Home', async ({
  browser,
}, testInfo) => {
  const context = await freshContext(browser)
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  const boot = await openHome(page)
  const home = boot.activeWorkspace!
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expectOneLead(home.id)
  const homeLead = (await leadsIn(home.id))[0]!

  // A blank optional workspace, created through the production create route.
  const created = await page.evaluate(async () => {
    const response = await fetch('/api/workspaces', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `blank-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ name: 'Blank optional', scene: 'work' }),
    })
    return {
      status: response.status,
      body: (await response.json()) as { workspace: { id: string } },
    }
  })
  expect(created.status).toBe(201)
  const blankId = created.body.workspace.id
  expect(blankId).not.toBe(home.id)

  // The shell reads its workspace list at load; a reload includes the new workspace, and the top
  // bar's switcher moves to it the way a person does.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible({
    timeout: 60_000,
  })
  await page.getByRole('button', { name: /^Switch workspace, current:/ }).click()
  await page.getByRole('menuitemradio', { name: /^Blank optional( |$)/ }).click()
  await expect(page.getByRole('heading', { name: 'Blank optional', level: 1 })).toBeVisible({
    timeout: 60_000,
  })
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expectOneLead(blankId)
  await expect(await leadSetupState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 60_000,
  })
  const blankLeads = await leadsIn(blankId)
  expect(blankLeads).toHaveLength(1)
  expect(blankLeads[0]!.id).not.toBe(homeLead.id)
  // Nothing from Home is copied: no Home agent, message or intent exists here.
  const blankAgents = await connection.db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.workspaceId, blankId))
  expect(blankAgents.map((row) => row.id)).toEqual([blankLeads[0]!.id])
  expect(await executionFootprint(blankId)).toEqual({ intents: 0, messages: 0 })
  await page.screenshot({ path: testInfo.outputPath('blank-lead.png') })
  expect(pageErrors).toEqual([])
  await context.close()
})

test('two entries provision one lead, and a repeated provisioning call returns that same lead', async ({
  browser,
}) => {
  const context = await freshContext(browser)
  const first = await context.newPage()
  const boot = await openHome(first)
  const home = boot.activeWorkspace!

  const second = await context.newPage()
  await Promise.all(
    [first, second].map(async (page) => {
      await page.goto('/')
      await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
    })
  )
  await expectOneLead(home.id)
  for (const page of [first, second]) {
    await expect(await leadSetupState(page)).toHaveAttribute('data-state', 'funding_blocked', {
      timeout: 60_000,
    })
  }
  const [only] = await leadsIn(home.id)
  expect(await leadsIn(home.id)).toHaveLength(1)

  // The protected route is idempotent: a repeated provisioning call returns the same lead.
  const repeated = await first.evaluate(async (id) => {
    const post = async () => {
      const response = await fetch(`/api/v1/workspaces/${id}/agents/lead`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: '{}',
      })
      return { status: response.status, body: (await response.json()) as { lead: { id: string } } }
    }
    return [await post(), await post()]
  }, home.id)
  expect(repeated.map((entry) => entry.status)).toEqual([200, 200])
  expect(new Set(repeated.map((entry) => entry.body.lead.id))).toEqual(new Set([only!.id]))
  expect(await leadsIn(home.id)).toHaveLength(1)
  await context.close()
})

test('browsing makes no model inference or execution request and writes no execution state', async ({
  browser,
}) => {
  const context = await freshContext(browser)
  const page = await context.newPage()
  const requests = recordRequests(page)
  const boot = await openHome(page)
  const home = boot.activeWorkspace!
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expectOneLead(home.id)
  const before = await executionFootprint(home.id)

  requests.reset()
  // Browse: move through the surfaces a person reads, without sending anything.
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await page.reload()
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  const settings = await openWorkspaceSettings(page, 'workspace-general')
  await settings.press('Escape')
  await expect(settings).toBeHidden()
  await page.waitForTimeout(1_000)

  // Browse may send the session bootstrap. Any other write, any model-connections request, and
  // any inference or execution path fails the proof. The browse really sent requests: the proof
  // is not vacuous.
  expect(requests.seen.length).toBeGreaterThan(0)
  const writes = requests.seen.filter(
    (entry) => entry.method !== 'GET' && entry.method !== 'HEAD' && !isBrowseRead(entry)
  )
  expect(writes).toEqual([])
  expect(modelConnectionRequests(requests.seen)).toEqual([])
  expect(executionRequests(requests.seen)).toEqual([])
  expect(await executionFootprint(home.id)).toEqual(before)
  await context.close()
})

test('without an approved machine the lead stays blocked before a key, with no hosted fallback', async ({
  browser,
}, testInfo) => {
  const context = await freshContext(browser)
  const page = await context.newPage()
  const requests = recordRequests(page)
  const boot = await openHome(page)
  const home = boot.activeWorkspace!
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
  await expectOneLead(home.id)

  // Agent models in the workspace's connections: model setup is unavailable here and no default
  // can be chosen, because the keys and the inventory live on the machine. Without a ready model,
  // a provider key on the machine and a bound target, nothing reads as ready.
  const status = await leadSetupState(page)
  await expect(status).toHaveAttribute('data-state', 'funding_blocked', { timeout: 60_000 })
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(
    settings.getByText(
      'Couldn’t load model settings: this workspace’s machine isn’t connected yet.',
      { exact: true }
    )
  ).toBeVisible({
    timeout: 30_000,
  })
  await expect(settings.getByRole('combobox', { name: /^Lead\b/ })).toBeDisabled()
  await expect(status).not.toHaveAttribute('data-state', 'setup_ready')
  await page.screenshot({ path: testInfo.outputPath('home-agent-models-blocked.png') })

  // The browser never asked Adea for model connections: the client refuses before any request.
  expect(modelConnectionRequests(requests.seen)).toEqual([])
  // And Adea serves no hosted fallback: the removed route does not exist.
  const removed = await page.evaluate(async (id) => {
    const response = await fetch(`/api/workspaces/${id}/model-connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'list', input: {} }),
    })
    return { status: response.status, body: await response.text() }
  }, home.id)
  testInfo.attach('hosted-model-connections', {
    body: JSON.stringify(removed),
    contentType: 'application/json',
  })
  expect(removed.status).toBe(404)
  expect(await executionFootprint(home.id)).toEqual({ intents: 0, messages: 0 })
  await context.close()
})
