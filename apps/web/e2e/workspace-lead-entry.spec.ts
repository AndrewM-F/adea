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
  /** The existing Work lead's pin instead of the device profile. */
  leadProfile?: Readonly<{ id: string; version: string }>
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
    lead: options.availableLead
      ? {
          ...leadFor(workspace.id),
          ...(options.leadProfile
            ? { profile: { ...options.leadProfile, state: 'available' } }
            : {}),
        }
      : null,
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
      // The roster's Customize save: the named agent takes the chosen profile.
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
    // The Profile picker reads the named model profiles when Customize opens; none exist here.
    if (url.pathname.endsWith('/model-profiles'))
      return route.fulfill({ contentType: 'application/json', json: { profiles: [] } })
    if (url.pathname.endsWith('/projects') || url.pathname.endsWith('/tasks'))
      return route.fulfill({ contentType: 'application/json', json: [] })
    if (url.pathname.includes('/read-state'))
      return route.fulfill({ contentType: 'application/json', json: { readState: [] } })
    if (url.pathname.endsWith('/artifacts')) {
      const paged = ['limit', 'before', 'ids'].some((parameter) => url.searchParams.has(parameter))
      return route.fulfill({
        contentType: 'application/json',
        json: paged ? { artifacts: [] } : [],
      })
    }
    if (
      url.pathname.endsWith('/channels') ||
      url.pathname.endsWith('/members') ||
      url.pathname.endsWith('/messages')
    )
      return route.fulfill({ contentType: 'application/json', json: [] })
    return route.fulfill({ contentType: 'application/json', json: {} })
  })
  await page.goto('/')
  return state
}

async function openAgents(page: Page) {
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click()
}

/** Opens the selected workspace's settings from the top bar's switcher. */
async function openWorkspaceSettings(page: Page) {
  await page.getByRole('button', { name: /^Switch workspace, current:/ }).click()
  await page.getByRole('menuitem', { name: 'Workspace settings…' }).click()
}

/**
 * The lead's setup status now lives only in Settings › Machines › Octy › Agent models; the Agents
 * roster provisions the lead without a visible status block.
 */
async function openAgentModels(page: Page) {
  await openWorkspaceSettings(page)
  const details = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(details).toBeVisible()
  await details.getByRole('tab', { name: 'Octy', exact: true }).click()
  await expect(details.getByRole('heading', { name: 'Agent models' })).toBeVisible()
  return details
}

const leadState = (page: Page) =>
  page.getByRole('dialog', { name: 'Settings', exact: true }).getByTestId('lead-setup-state')

async function closeSettings(page: Page) {
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0)
}

test('the Agents entry provisions the structural lead once and keeps the roster usable', async ({
  page,
}) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect.poll(() => state.posts, { timeout: 30_000 }).toBe(1)
  await expect(page.getByText('Research Agent').first()).toBeVisible()
  // The roster shows no lead status block: setup status is in Agent models.
  await expect(page.locator('#workspace-main').getByTestId('lead-setup-state')).toHaveCount(0)
  await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  // The available roster agent is not the lead: setup never reads as ready.
  await expect(leadState(page)).not.toHaveAttribute('data-state', 'setup_ready')
  expect(state.posts).toBe(1)
  expect(state.modelConnectionRequests).toEqual([])
})

test('re-entering Agents after a reload does not provision the lead again', async ({ page }) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect.poll(() => state.posts, { timeout: 30_000 }).toBe(1)
  await page.reload()
  await openAgents(page)
  await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  expect(state.posts).toBe(1)
  expect(state.gets).toBeGreaterThanOrEqual(2)
})

test('a failed lead provisioning shows a retryable error in Agent models while the roster stays usable', async ({
  page,
}) => {
  const state = await mountShell(page)
  // The Agents surface's attempt and the pane's own attempt both fail.
  state.postsFail = 2
  await openAgents(page)
  await expect.poll(() => state.posts, { timeout: 30_000 }).toBe(1)
  await expect(page.getByText('Research Agent').first()).toBeVisible()
  const details = await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'provisioning_failed', {
    timeout: 30_000,
  })
  await expect(leadState(page)).toContainText('Couldn’t set up the lead.')
  await details.getByRole('button', { name: 'Try again' }).click()
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked')
  expect(state.posts).toBe(3)
})

test('a non-member lead read is unavailable, never provisions, and offers no success state', async ({
  page,
}) => {
  const state = await mountShell(page, { nonMember: true })
  await openAgents(page)
  await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'unavailable', { timeout: 30_000 })
  await expect(leadState(page)).toContainText('Couldn’t read the lead’s status.')
  await expect(leadState(page)).not.toContainText('ready')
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
  await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })

  releaseWrite()
  // The Work write completes server-side, but Home's status must stay Home's own.
  await expect.poll(() => state.lead).not.toBeNull()
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked')
  // Home already has its lead (approved profile, no eligible model): the switch must not provision there, and Work's result must not show here.
  expect(state.home.posts).toBe(0)
  expect(state.posts).toBe(1)
})

test('refreshing agent models in workspace settings reloads the lead status', async ({ page }) => {
  const state = await mountShell(page)
  await openAgents(page)
  await expect.poll(() => state.posts, { timeout: 30_000 }).toBe(1)

  const details = await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  const before = state.gets

  await details.getByRole('button', { name: 'Refresh models', exact: true }).click()
  await expect.poll(() => state.gets).toBeGreaterThan(before)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked')
  expect(state.posts).toBe(1)
})

test('a lead left on a profile no machine runs switches back to Octy in Customize, and the save updates the mounted status without a reload', async ({
  page,
}) => {
  // A pin from before the workspace catalog was withdrawn: no machine runs it.
  const state = await mountShell(page, {
    availableLead: true,
    leadProfile: { id: 'prf_lead_approved', version: 'pfv_lead_v1' },
  })
  await openAgents(page)
  // The lead is a roster row, so Customize reaches the same agent.
  const leadCard = page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: 'Workspace lead', exact: true }) })
  await expect(leadCard).toBeVisible()
  // Only the lead carries the badge; the ordinary Agent does not.
  await expect(leadCard.getByText('Lead', { exact: true })).toBeVisible()
  await expect(page.getByRole('article').getByText('Lead', { exact: true })).toHaveCount(1)
  await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'profile_not_on_device', {
    timeout: 30_000,
  })
  await closeSettings(page)

  // Same-document marker: a reload would clear it.
  await page.evaluate(() => {
    ;(window as unknown as { journeyDocument: string }).journeyDocument = 'same'
  })
  await leadCard.getByRole('button', { name: /^Customize / }).click()
  const form = page.locator('form.conventional-agent-customization')
  await form.getByRole('combobox', { name: 'Profile' }).click()
  await page.getByRole('option', { name: /^Octy/ }).click()
  await form.getByRole('button', { name: 'Save changes' }).click()

  // The roster refetch and the status both settle on the device profile.
  await expect.poll(() => state.profileSaves).toBe(1)
  expect(state.profileSaveAgentId).toBe(state.lead?.id)
  expect(state.lead?.profile).toMatchObject({
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  })
  await expect(form).toHaveCount(0)
  // The roster card no longer prints available profiles. Reopen the form to verify
  // the refetched choice, not the selection left in the original form.
  await leadCard.getByRole('button', { name: /^Customize / }).click()
  await expect(form.getByRole('combobox', { name: 'Profile' })).toHaveText(/Octy\s*default/)
  await page
    .getByRole('dialog', { name: 'Customize Workspace lead' })
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  await closeSettings(page)
  // The lead already existed, so nothing was provisioned, and the document was never reloaded.
  expect(state.posts).toBe(0)
  expect(
    await page.evaluate(() => (window as unknown as { journeyDocument?: string }).journeyDocument)
  ).toBe('same')
})

test('without an approved machine the lead stays blocked before a key', async ({ page }) => {
  const state = await mountShell(page, { availableLead: true })
  await openAgents(page)
  // Agent models in workspace settings are unavailable here, and no lead model can be chosen.
  const details = await openAgentModels(page)
  await expect(leadState(page)).toHaveAttribute('data-state', 'funding_blocked', {
    timeout: 30_000,
  })
  await expect(
    details.getByText(
      'Couldn’t load model settings: this workspace’s machine isn’t connected yet.',
      { exact: true }
    )
  ).toBeVisible()
  await expect(details.getByRole('combobox', { name: /^Lead\b/ })).toBeDisabled()
  // The client refuses before sending: Adea is never asked for model connections.
  expect(state.modelConnectionRequests).toEqual([])
  expect(state.posts).toBe(0)
})
