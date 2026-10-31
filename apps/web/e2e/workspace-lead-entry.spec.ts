// Canonical lead setup through the production shell's Agents entry.
// The shell, controller, API client and roster run in a real browser against a
// mocked workspace API. The lead is provisioned from the Agents entry only when
// none exists, the roster keeps listing its available agent either way, and a
// broken lead route shows a retryable error without hiding direct roster work.
// Model connections live on the workspace's main machine and are reached only over an approved
// device relay; this browser has none, so it never asks Adea for them and the lead stays blocked.
import { expect, test, type Page } from '@playwright/test'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

const timestamp = '2026-08-30T12:00:00.000Z'
const workspace = {
  accent: null,
  id: 'workspace-e2e',
  logo: { kind: 'monogram' as const },
  name: 'Work',
  scene: 'work',
  sortOrder: 0,
  updatedAt: timestamp,
  version: 1,
}
const homeWorkspace = {
  accent: null,
  id: 'workspace-home-e2e',
  logo: { kind: 'home' as const },
  name: 'Home',
  scene: 'home',
  sortOrder: 1,
  updatedAt: timestamp,
  version: 1,
}
const researchAgent = {
  createdAt: timestamp,
  id: 'agent-research',
  lifecycleState: 'active',
  name: 'Research Agent',
  presentationMetadata: {},
  profile: { id: 'profile-research', state: 'available', version: '1' },
  projectId: null,
  revision: 0,
  roleSummary: 'Finds sources',
  updatedAt: timestamp,
  workspaceId: workspace.id,
}
type Lead = Record<string, unknown>
type Hold = 'leadPost'
type MountOptions = {
  /** A non-member: the lead routes refuse the workspace. */
  nonMember?: boolean
  /** The Work lead already exists on the device profile. */
  availableLead?: boolean
}
type LeadState = {
  /** Work workspace lead (the primary fixture). */
  lead: Lead | null
  postsFail: number
  posts: number
  gets: number
  /** Home workspace lead. */
  home: { lead: Lead | null; posts: number; gets: number }
  /** Requests for model connections, which only the machine relay serves. */
  modelConnectionRequests: string[]
  /** Profile saves through the roster's Customize form, and the agent they named. */
  profileSaves: number
  profileSaveAgentId: string | null
  /** Holds the next matching request until the returned function is called. */
  hold(kind: Hold): () => void
}

/** A provisioned lead carries the built-in device profile, the one a machine can run. */
function leadFor(workspaceId: string): Lead {
  return {
    createdAt: timestamp,
    id: `agent-lead-${workspaceId}`,
    isWorkspaceLead: true,
    lifecycleState: 'active',
    name: 'Workspace lead',
    presentationMetadata: {},
    profile: {
      id: DEVICE_LEAD_PROFILE_PIN.profileId,
      state: 'available',
      version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    },
    projectId: null,
    revision: 0,
    roleSummary: 'Coordinates work in this workspace',
    updatedAt: timestamp,
    workspaceId,
  }
}

async function mountShell(page: Page, options: MountOptions = {}): Promise<LeadState> {
  const holds: Partial<Record<Hold, Promise<void>>> = {}
  const state: LeadState = {
    lead: options.availableLead ? leadFor(workspace.id) : null,
    postsFail: 0,
    posts: 0,
    gets: 0,
    home: { lead: leadFor(homeWorkspace.id), posts: 0, gets: 0 },
    modelConnectionRequests: [],
    profileSaves: 0,
    profileSaveAgentId: null,
    hold(kind) {
      let open!: () => void
      holds[kind] = new Promise<void>((resolve) => {
        open = resolve
      })
      return open
    },
  }
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('adea:e2e-initialized')) {
      localStorage.clear()
      localStorage.setItem('appearance', JSON.stringify({ version: 2, mode: 'light' }))
      sessionStorage.setItem('adea:e2e-initialized', 'true')
    }
  })
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: workspace,
        principal: { temporary: false, userId: 'user-e2e' },
        workspaces: [workspace, homeWorkspace],
      },
    })
  )
  await page.route('**/api/v1/account/summary', (route) =>
    route.fulfill({ contentType: 'application/json', json: { workspaces: [] } })
  )
  page.on('request', (request) => {
    if (/^\/api\/.*\/model-connections(\/|$)/.test(new URL(request.url()).pathname))
      state.modelConnectionRequests.push(request.url())
  })
  await page.route('**/api/v1/workspaces/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    const profileRoute = /\/workspaces\/workspace-e2e\/agents\/([^/]+)\/profile$/.exec(url.pathname)
    if (profileRoute && method === 'POST') {
      // The roster's Customize save: the named agent's profile becomes approved.
      const body = (request.postDataJSON?.() ?? {}) as { profileId: string; profileVersion: string }
      state.profileSaves += 1
      state.profileSaveAgentId = profileRoute[1]!
      if (state.lead && state.lead.id === profileRoute[1]) {
        const revision = Number(state.lead.revision ?? 0) + 1
        state.lead = {
          ...state.lead,
          profile: {
            id: body.profileId,
            revision,
            state: 'available',
            version: body.profileVersion,
          },
          revision,
          // The server advances updatedAt with the profile, so the roster row refreshes.
          updatedAt: '2026-08-30T12:01:00.000Z',
        }
      }
      return route.fulfill({
        contentType: 'application/json',
        json: { agent: state.lead },
      })
    }
    const leadRoute = /\/workspaces\/([^/]+)\/agents\/lead$/.exec(url.pathname)
    if (leadRoute) {
      const workspaceId = leadRoute[1]
      if (workspaceId === homeWorkspace.id) {
        if (method === 'GET') {
          state.home.gets += 1
          return route.fulfill({ contentType: 'application/json', json: { lead: state.home.lead } })
        }
        state.home.posts += 1
        state.home.lead ??= leadFor(homeWorkspace.id)
        return route.fulfill({ contentType: 'application/json', json: { lead: state.home.lead } })
      }
      if (method === 'GET') {
        state.gets += 1
        if (options.nonMember)
          return route.fulfill({
            status: 404,
            contentType: 'application/json',
            json: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
          })
        return route.fulfill({ contentType: 'application/json', json: { lead: state.lead } })
      }
      state.posts += 1
      if (options.nonMember)
        return route.fulfill({
          status: 404,
          contentType: 'application/json',
          json: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
        })
      if (holds.leadPost) await holds.leadPost
      if (state.postsFail > 0) {
        state.postsFail -= 1
        return route.fulfill({
          status: 404,
          contentType: 'application/json',
          json: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
        })
      }
      state.lead ??= leadFor(workspace.id)
      return route.fulfill({ contentType: 'application/json', json: { lead: state.lead } })
    }
    if (method !== 'GET') return route.fulfill({ contentType: 'application/json', json: {} })
    if (url.pathname.endsWith('/agents'))
      // The roster lists every agent row, the workspace lead included.
      return route.fulfill({
        contentType: 'application/json',
        json: [researchAgent, ...(state.lead ? [state.lead] : [])],
      })
    if (url.pathname.endsWith('/projects') || url.pathname.endsWith('/tasks'))
      return route.fulfill({ contentType: 'application/json', json: [] })
    if (url.pathname.includes('/read-state'))
      return route.fulfill({ contentType: 'application/json', json: { readState: [] } })
    if (
      url.pathname.endsWith('/channels') ||
      url.pathname.endsWith('/artifacts') ||
      url.pathname.endsWith('/members') ||
      url.pathname.endsWith('/messages')
    )
      return route.fulfill({ contentType: 'application/json', json: [] })
    return route.fulfill({ contentType: 'application/json', json: {} })
  })
  await page.goto('/')
  return state
}

const leadStatus = (page: Page) => page.getByRole('region', { name: 'Workspace lead' })

async function openAgents(page: Page) {
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
}

/** Opens the selected workspace's settings from the top bar's switcher. */
async function openWorkspaceSettings(page: Page) {
  await page.getByRole('button', { name: /^Switch workspace, current:/ }).click()
  await page.getByRole('menuitem', { name: 'Workspace settings…' }).click()
}

test('the Agents entry provisions the structural lead once and keeps the roster usable', async ({
  page,
}) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    { timeout: 30_000 }
  )
  // The available roster agent is not the lead: setup never reads as ready. The blocked copy
  // itself says "Choose a ready model", so the proof is the state and the ready-state sentence.
  await expect(leadStatus(page).getByTestId('lead-setup-state')).not.toHaveAttribute(
    'data-state',
    'setup_ready'
  )
  await expect(leadStatus(page)).not.toContainText('A ready model is selected for the lead')
  await expect(page.getByText('Research Agent').first()).toBeVisible()
  expect(state.posts).toBe(1)
  expect(state.modelConnectionRequests).toEqual([])
})

test('re-entering Agents after a reload does not provision the lead again', async ({ page }) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    { timeout: 30_000 }
  )
  await page.reload()
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    { timeout: 30_000 }
  )
  expect(state.posts).toBe(1)
  expect(state.gets).toBeGreaterThanOrEqual(2)
})

test('a failed lead provisioning shows a retryable error while the roster stays usable', async ({
  page,
}) => {
  const state = await mountShell(page)
  state.postsFail = 1
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'provisioning_failed',
    { timeout: 30_000 }
  )
  await expect(page.getByText('Research Agent').first()).toBeVisible()
  await leadStatus(page).getByRole('button', { name: 'Try again' }).click()
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked'
  )
  expect(state.posts).toBe(2)
})

test('a non-member lead read is unavailable, never provisions, and offers no success state', async ({
  page,
}) => {
  const state = await mountShell(page, { nonMember: true })
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'unavailable',
    { timeout: 30_000 }
  )
  await expect(leadStatus(page)).toContainText('could not be read')
  await expect(leadStatus(page)).not.toContainText('ready')
  expect(state.posts).toBe(0)
  expect(state.gets).toBeGreaterThanOrEqual(1)
})

test('a workspace switch while the lead write is parked never applies it to the new workspace', async ({
  page,
}) => {
  const state = await mountShell(page)
  const releaseWrite = state.hold('leadPost')
  await openAgents(page)
  // The provisioning write for Work is in flight, parked on the route.
  await expect.poll(() => state.posts).toBe(1)

  await page.getByRole('button', { name: /^Switch workspace, current:/ }).click()
  await page.getByRole('menuitemradio', { name: /^Home( |$)/ }).click()
  await expect(page.getByRole('button', { name: 'Switch workspace, current: Home' })).toBeVisible()
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    { timeout: 30_000 }
  )

  releaseWrite()
  // The Work write completes server-side, but Home's status must stay Home's own.
  await expect.poll(() => state.lead).not.toBeNull()
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked'
  )
  // Home already has its lead (approved profile, no eligible model): the switch must not provision there, and Work's result must not show here.
  expect(state.home.posts).toBe(0)
  expect(state.posts).toBe(1)
})

test('refreshing agent models in workspace settings reloads the Agents lead status behind it', async ({
  page,
}) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    { timeout: 30_000 }
  )

  await openWorkspaceSettings(page)
  const details = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(details).toBeVisible()
  await details.getByRole('tab', { name: 'Connections', exact: true }).click()
  await expect(details.getByRole('heading', { name: 'Agent models' })).toBeVisible()
  // Both lead statuses (the pane's and the Agents surface's) have settled.
  await expect(details.getByTestId('lead-setup-state')).toBeVisible()
  const before = state.gets

  await details.getByRole('button', { name: 'Refresh models', exact: true }).click()
  await expect.poll(() => state.gets).toBeGreaterThan(before)
  await expect(page.locator('#workspace-main').getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked'
  )
  expect(state.posts).toBe(1)
})

test('the lead status sits inside the roster padding, under the header', async ({ page }) => {
  await mountShell(page)
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toBeVisible({ timeout: 30_000 })
  const directory = await page.locator('section.conventional-directory').boundingBox()
  const header = await page.locator('.conventional-surface-header').boundingBox()
  const status = await leadStatus(page).boundingBox()
  expect(directory).not.toBeNull()
  expect(header).not.toBeNull()
  expect(status).not.toBeNull()
  // Inside the directory's left padding, and below the header rather than flush to the top.
  expect(status!.x).toBeGreaterThanOrEqual(directory!.x + 16)
  expect(status!.y).toBeGreaterThanOrEqual(header!.y + header!.height)
})

test('an auto-provisioned lead reaches Customize, and its profile save updates the mounted status without a reload', async ({
  page,
}) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect(leadStatus(page).getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    { timeout: 30_000 }
  )
  expect(state.posts).toBe(1)
  // The provisioned lead is a roster row, so Customize reaches the same agent.
  const leadCard = page
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: 'Workspace lead', exact: true }) })
  await expect(leadCard).toBeVisible()
  // Only the lead carries the badge; the ordinary Agent does not.
  await expect(leadCard.getByText('Lead', { exact: true })).toBeVisible()
  await expect(page.locator('article').getByText('Lead', { exact: true })).toHaveCount(1)

  // Same-document marker: a reload would clear it.
  await page.evaluate(() => {
    ;(window as unknown as { journeyDocument: string }).journeyDocument = 'same'
  })
  await leadCard.getByRole('button', { name: 'Customize', exact: true }).click()
  const form = page.locator('form.conventional-agent-customization')
  await form.getByLabel('Profile ID').fill('prf_lead_approved')
  await form.getByLabel('Profile version ID').fill('pfv_lead_v1')
  await form.getByRole('button', { name: 'Save changes' }).click()

  // The roster refetch and the status both settle on the saved profile, which no machine runs.
  await expect.poll(() => state.profileSaves).toBe(1)
  expect(state.profileSaveAgentId).toBe(state.lead?.id)
  await expect(page.locator('#workspace-main').getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'profile_not_on_device',
    { timeout: 30_000 }
  )
  await expect(page.getByText('prf_lead_approved').first()).toBeVisible()
  // Setup stayed idempotent and the document was never reloaded.
  expect(state.posts).toBe(1)
  expect(
    await page.evaluate(() => (window as unknown as { journeyDocument?: string }).journeyDocument)
  ).toBe('same')
})

test('without an approved machine the lead stays blocked before a key, with unknown placement', async ({
  page,
}) => {
  const state = await mountShell(page, { availableLead: true })
  await openAgents(page)
  const main = page.locator('#workspace-main')
  await expect(main.getByTestId('lead-setup-state')).toHaveAttribute(
    'data-state',
    'funding_blocked',
    {
      timeout: 30_000,
    }
  )
  await expect(main.getByTestId('lead-placement')).toHaveAttribute('data-state', 'unknown')
  await expect(main.getByTestId('lead-placement')).toContainText(
    'Placement is not inferred from model selection'
  )
  await expect(main.getByTestId('lead-audience')).toContainText('Visible to workspace members')

  // Agent models in workspace settings are unavailable here, and no lead model can be chosen.
  await openWorkspaceSettings(page)
  const details = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(details).toBeVisible()
  await details.getByRole('tab', { name: 'Connections', exact: true }).click()
  await expect(details.getByRole('heading', { name: 'Agent models' })).toBeVisible()
  await expect(details.getByText(/^Model setup is unavailable\./)).toBeVisible()
  await expect(details.getByRole('button', { name: /^Workspace Lead\b/ })).toBeDisabled()
  // The client refuses before sending: Adea is never asked for model connections.
  expect(state.modelConnectionRequests).toEqual([])
  expect(state.posts).toBe(0)
})
