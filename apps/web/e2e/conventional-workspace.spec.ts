// Workspace visual and flow gate.
//
// Baselines are committed per platform: `-darwin` snapshots for the
// hardware-backed workstation lane (`bun run test:e2e:visual` on macOS) and
// `-linux` snapshots for the `Workspace visual lane` workflow, which runs
// inside the pinned Playwright container so the rendering stays reproducible.
// A UI change that moves pixels updates both sets with `--update-snapshots`.
// The spec mocks every workspace API response, so no database is needed.
import { createHash } from 'node:crypto'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import { appAlert } from './support/fixtures'

import axe from 'axe-core'

// The visual helpers install transition suppression for every capture; see
// helpers/visual.ts for the race this closes.
import { expect, test, type Locator, type Page } from './helpers/visual'
import { workspaceSwitcher, workspaceSwitcherName } from './helpers/workspace-switcher'

import {
  accentRolesForSelection,
  themeById,
  themeCssVariables,
  tokensAsHex,
} from '@adea-ai/ui/lib/themes'
import { verifyRegistryArtifacts } from '../../../packages/workspace-ui/src/marketplace-catalog'
import { approveBrowser } from './helpers/approved-browser'
import { markUnread } from './support/chords'

const timestamp = '2026-08-30T12:00:00.000Z'
const snapshotTime = new Date('2026-08-30T13:00:00.000Z')
const modifierKey = (page: Page) =>
  page.evaluate(() => (/Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? '⌘' : 'Ctrl'))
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
  id: 'workspace-home-e2e',
  name: 'Home',
  scene: 'home',
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: timestamp,
}
const user = { kind: 'user' as const, userId: 'user-e2e' }

// The contextual sidebar is the shared Workspaces accordion (ADR 0011): the
// active workspace's projects form one tree, and a project's default
// conversation is its first leaf, named after the project.
const workspaceNav = (scope: Page | Locator) =>
  scope.getByRole('navigation', { name: 'Conversations' })
// The workspace is chosen in the top bar; the sidebar below only holds the
// selected workspace's own projects and conversations.
test('workspace selection locators preserve the visible choice when a mark contributes to its name', async ({
  page,
}) => {
  await page.setContent(`
    <button data-slot="workspace-switcher" aria-labelledby="action mark name">
      <span id="action">Switch workspace, current:</span>
      <span id="mark" aria-hidden="true"><svg role="img" aria-label="Work"></svg></span>
      <span id="name">Work</span>
    </button>
  `)
  const selected = workspaceSwitcher(page, 'Work')
  await expect(selected).toHaveAccessibleName('Switch workspace, current: Work Work')
  await expect(selected).toHaveAccessibleName(workspaceSwitcherName('Work'))
  await expect(workspaceSwitcher(page, 'Other')).toHaveCount(0)
  await page.locator('#name').evaluate((element) => {
    element.textContent = 'Work (A+B)'
  })
  await expect(workspaceSwitcher(page, 'Work')).toHaveCount(0)
  await expect(workspaceSwitcher(page, 'Work (A+B)')).toHaveAccessibleName(
    workspaceSwitcherName('Work (A+B)')
  )
})

const switchWorkspace = async (page: Page, name: string) => {
  await workspaceSwitcher(page).click()
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  await page.getByRole('menuitemradio', { name: new RegExp(`^${name}( |$)`) }).click()
}
// Agent view lists direct and group conversations only; a project
// conversation opens through workspace search.
const openProjectConversation = async (page: Page, name: string) => {
  // The rail's search button, not Ctrl+K: a shortcut pressed before the shell
  // hydrates is dropped, and a workspace may already open its first project.
  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'Search workspace' })
    .click()
  const search = page.getByRole('dialog', { name: 'Search workspace' })
  await search.getByRole('option', { name: `${name} Project conversation`, exact: true }).click()
  await expect(search).not.toBeVisible()
  await expect(page.getByRole('heading', { name, exact: true, level: 1 })).toBeVisible()
}
const agentPrincipal = { kind: 'agent' as const, agentId: 'agent-research' }

const marketplacePluginSpecs = [
  ['gmail', 'Gmail', 'productivity', 'connector'],
  ['github', 'GitHub', 'developer-tools', 'connector'],
  ['google-drive', 'Google Drive', 'productivity', 'connector'],
  ['google-calendar', 'Google Calendar', 'productivity', 'connector'],
  ['notion', 'Notion', 'productivity', 'connector'],
  ['slack', 'Slack', 'communication', 'connector'],
  ['asana', 'Asana', 'productivity', 'connector'],
  ['trello', 'Trello', 'productivity', 'connector'],
  ['project-summaries', 'Project Summaries', 'productivity', 'skill'],
  ['todoist', 'Todoist', 'productivity', 'connector'],
  ['calendly', 'Calendly', 'productivity', 'connector'],
  ['linear', 'Linear', 'developer-tools', 'connector'],
] as const

/**
 * Switches the running app's theme through the system setting, which these tests follow. Setting
 * the class alone keeps the colours the app wrote for the other theme.
 */
async function switchTheme(page: Page, theme: 'dark' | 'light') {
  await page.emulateMedia({ colorScheme: theme })
  await expect(page.locator('html')).toHaveAttribute('data-theme', `adea-${theme}`)
}

function marketplaceCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(marketplaceCanonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${marketplaceCanonicalJson(object[key])}`)
    .join(',')}}`
}

function marketplaceDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(marketplaceCanonicalJson(value)).digest('hex')}`
}

// Token values arrive as `#rrggbb`/`#rgb`; computed colors arrive as
// `rgb(r, g, b)`. Normalize both to an [r, g, b] tuple before comparing — the
// overlay band gate (below) asserts a computed paint equals its token.
/**
 * A colour's three channels, so two spellings of one colour compare equal. Computed styles write
 * oklch lightness as a number or a percentage and drop a leading zero; both read the same here.
 */
function parseColor(value: string): number[] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim())
  if (hex) {
    const digits = hex[1]
    const full = digits.length === 3 ? [...digits].map((d) => d + d).join('') : digits
    return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16))
  }
  const oklch = /^oklch\(/i.test(value.trim())
  // oklch's 100% is lightness 1 and chroma 0.4.
  const percentOf = [1, 0.4, 1]
  return (value.match(/-?(?:\d+(?:\.\d+)?|\.\d+)%?/g) ?? []).slice(0, 3).map((part, index) => {
    const number = Number.parseFloat(part)
    const scaled = oklch && part.endsWith('%') ? (number / 100) * percentOf[index]! : number
    return Math.round(scaled * 10_000) / 10_000
  })
}

function marketplaceFixture() {
  const plugins = marketplacePluginSpecs.map(([name, displayName, category, kind], index) => {
    const token = (index + 1).toString(16).padStart(2, '0').repeat(32)
    const releaseId = `release:${token}`
    const release = {
      capabilities: [
        {
          metadata: {},
          name: displayName,
          paths: [],
          securityImpact: 'low',
          type: kind === 'skill' ? 'skill' : 'connector',
        },
      ],
      canonicalContentDigest: `sha256:${token}`,
      contentResolution: 'complete',
      fileIndex: [],
      pluginSubdirectory: `plugins/${name}`,
      releaseId,
      releaseMetadata: { publishedAt: timestamp },
      requiredConnectors: [],
      requiredCredentials: [],
      resolvedCommitSha: token.slice(0, 40),
      resolvedRepositoryUrl: 'https://github.com/adea-ai/plugins',
    }
    return {
      authors: ['Registry fixture'],
      availableReleases: [release],
      capabilitySummary: { [kind]: 1 },
      categories: [category],
      currentReleaseId: releaseId,
      description: `${displayName} registry fixture.`,
      displayName,
      harnessCompatibility: { codex: { status: 'portable' } },
      icons: [],
      keywords: [name, category],
      license: { name: 'Apache-2.0' },
      pluginId: `plugin:openai-official:${name}`,
      productGroupingKey: name,
      provenance: {
        repositoryUrl: 'https://github.com/openai/plugins',
        resolvedCommitSha: token.slice(0, 40),
      },
      securityClassification: { level: 'standard' },
      sourceId: 'openai-official',
    }
  })
  const body = {
    generatedAt: timestamp,
    plugins,
    schemaVersion: 1,
    sources: [{ repository: 'https://github.com/openai/plugins', sourceId: 'openai-official' }],
  }
  const catalogId = `catalog:${marketplaceDigest(body).slice('sha256:'.length)}`
  const catalog = { ...body, catalogId }
  const catalogText = JSON.stringify(catalog)
  const summaryText = JSON.stringify({
    catalogId,
    generatedAt: timestamp,
    pluginCount: plugins.length,
    schemaVersion: 1,
  })
  const categoriesText = JSON.stringify({
    categories: [...new Set(plugins.flatMap((plugin) => plugin.categories))],
    catalogId,
    schemaVersion: 1,
  })
  const compatibilityText = JSON.stringify({ catalogId, plugins: [], schemaVersion: 1 })
  const lockText = JSON.stringify({ catalogId, schemaVersion: 1, sources: [] })
  const files = {
    'catalog-summary.v1.json': summaryText,
    'catalog.v1.json': catalogText,
    'categories.v1.json': categoriesText,
    'compatibility.v1.json': compatibilityText,
    'sources.lock.json': lockText,
  }
  const integrityFiles = Object.fromEntries(
    Object.entries(files).map(([name, value]) => [name, marketplaceDigest(value)])
  )
  const artifacts = {
    'catalog-summary.v1.json': summaryText,
    'catalog.v1.json': catalogText,
    'categories.v1.json': categoriesText,
    'compatibility.v1.json': compatibilityText,
    'integrity.json': JSON.stringify({ catalogId, files: integrityFiles, schemaVersion: 1 }),
    'sources.lock.json': lockText,
  }
  return { artifacts, catalog, catalogId, plugins }
}
const projects = [
  {
    createdAt: timestamp,
    iconKey: 'product',
    id: 'project-product',
    lifecycleState: 'active',
    name: 'Product',
    sortOrder: 0,
    updatedAt: timestamp,
    workspaceId: workspace.id,
  },
  {
    createdAt: timestamp,
    iconKey: 'support',
    id: 'project-support',
    lifecycleState: 'active',
    name: 'Support',
    sortOrder: 1,
    updatedAt: timestamp,
    workspaceId: workspace.id,
  },
]
const workspaceLead = {
  createdAt: timestamp,
  id: 'agent-workspace-lead',
  isWorkspaceLead: true,
  lifecycleState: 'active' as const,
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
  workspaceId: workspace.id,
}
const agents = [
  {
    createdAt: timestamp,
    id: 'agent-research',
    lifecycleState: 'active',
    name: 'Research Agent',
    presentationMetadata: {},
    profile: { id: 'profile-research', state: 'available', version: '1' },
    roleSummary: 'Customer and market research',
    projectId: 'project-product',
    updatedAt: timestamp,
    workspaceId: workspace.id,
  },
  {
    createdAt: timestamp,
    id: 'agent-writer',
    lifecycleState: 'active',
    name: 'Writer Agent',
    presentationMetadata: {},
    profile: { id: 'profile-writer', state: 'missing', version: '1' },
    roleSummary: 'Product copy',
    updatedAt: timestamp,
    workspaceId: workspace.id,
  },
]
const channels = [
  {
    createdAt: timestamp,
    id: 'channel-product',
    isPrimaryProjectChannel: true,
    kind: 'project',
    lifecycleState: 'active',
    participants: [user],
    projectId: 'project-product',
    sortOrder: 0,
    title: 'Product',
    updatedAt: timestamp,
    version: 1,
    visibility: 'workspace',
    workspaceId: workspace.id,
  },
  {
    createdAt: timestamp,
    id: 'channel-support',
    isPrimaryProjectChannel: true,
    kind: 'project',
    lifecycleState: 'active',
    participants: [user],
    projectId: 'project-support',
    sortOrder: 0,
    title: 'Support',
    updatedAt: timestamp,
    version: 1,
    visibility: 'workspace',
    workspaceId: workspace.id,
  },
  {
    agentId: 'agent-research',
    createdAt: timestamp,
    id: 'channel-agent',
    isPrimaryProjectChannel: false,
    kind: 'direct_agent',
    lifecycleState: 'active',
    participants: [user, agentPrincipal],
    sortOrder: 2,
    // The server's default direct title. The sidebar labels that lane with the
    // Agent's name; any other title reads "<Agent> · <title>" (#1294).
    title: 'Direct conversation',
    updatedAt: timestamp,
    version: 1,
    visibility: 'participants',
    workspaceId: workspace.id,
  },
  {
    createdAt: timestamp,
    id: 'channel-group',
    isPrimaryProjectChannel: false,
    kind: 'group',
    lifecycleState: 'active',
    participants: [user, agentPrincipal],
    sortOrder: 3,
    title: 'Launch group',
    updatedAt: timestamp,
    version: 1,
    visibility: 'participants',
    workspaceId: workspace.id,
  },
]
const tasks = [
  {
    agentId: 'agent-research',
    artifactRefs: ['artifact-brief'],
    conversation: { channelId: 'channel-product', messageId: 'message-task' },
    createdAt: timestamp,
    creator: user,
    dependencyIds: [],
    id: 'task-launch',
    lifecycleState: 'created',
    objective: 'Prepare the launch brief and confirm audience.',
    priority: 'high',
    projectId: 'project-product',
    title: 'Launch planning',
    updatedAt: timestamp,
    version: 1,
    workspaceId: workspace.id,
  },
  {
    artifactRefs: [],
    conversation: {},
    createdAt: timestamp,
    creator: user,
    dependencyIds: ['task-launch'],
    id: 'task-review',
    lifecycleState: 'queued',
    objective: 'Review the customer-facing plan.',
    priority: 'normal',
    title: 'Review launch',
    updatedAt: timestamp,
    version: 2,
    workspaceId: workspace.id,
  },
]
const artifacts = [
  {
    availability: 'available',
    checksumSha256: 'a'.repeat(64),
    createdAt: timestamp,
    deletionState: 'active',
    filename: 'launch-brief.md',
    id: 'artifact-brief',
    location: { reference: 'artifact://launch-brief', type: 'object_store' },
    mediaType: 'text/markdown',
    owner: user,
    provenance: { source: 'e2e' },
    retentionPolicy: 'standard',
    sensitivity: 'workspace',
    sizeBytes: 2048,
    sourceArtifactRef: 'artifact://launch-brief',
    sourcePrincipal: user,
    taskId: 'task-launch',
    updatedAt: timestamp,
    version: 1,
    workspaceId: workspace.id,
  },
]
function workspaceArtifactFixture(url: URL, page: typeof artifacts) {
  const ids = url.searchParams.get('ids')
  if (ids !== null) return { artifacts: page.filter(({ id }) => ids.split(',').includes(id)) }
  if (url.searchParams.has('limit') || url.searchParams.has('before')) return { artifacts: page }
  return page
}

const messages = [
  {
    artifactIds: [],
    bodyText: 'Welcome to the Product Project. This is durable workspace history.',
    channelId: 'channel-product',
    createdAt: timestamp,
    deleted: false,
    id: 'message-root',
    mentions: [],
    sender: { kind: 'system', systemId: 'agent-hq' },
    sequence: 1,
    updatedAt: timestamp,
    version: 1,
    workspaceId: workspace.id,
  },
  {
    artifactIds: ['artifact-brief'],
    bodyText: 'The launch brief is ready for review. @Research Agent',
    channelId: 'channel-product',
    createdAt: timestamp,
    deleted: false,
    id: 'message-task',
    mentions: [agentPrincipal],
    sender: user,
    sequence: 2,
    taskId: 'task-launch',
    updatedAt: timestamp,
    version: 1,
    workspaceId: workspace.id,
  },
  {
    artifactIds: [],
    bodyContentRefId: 'content-private',
    channelId: 'channel-product',
    createdAt: timestamp,
    deleted: false,
    id: 'message-private',
    mentions: [],
    sender: agentPrincipal,
    sequence: 3,
    updatedAt: timestamp,
    version: 1,
    workspaceId: workspace.id,
  },
]
const reply = {
  artifactIds: [],
  bodyText: 'I will add competitor evidence here.',
  channelId: 'channel-product',
  createdAt: timestamp,
  deleted: false,
  id: 'message-reply',
  mentions: [],
  replyToMessageId: 'message-root',
  sender: agentPrincipal,
  sequence: 4,
  threadRootMessageId: 'message-root',
  updatedAt: timestamp,
  version: 1,
  workspaceId: workspace.id,
}
const readState = [
  {
    channelId: 'channel-product',
    lastReadSequence: 0,
    latestTopLevelSequence: 3,
    manuallyUnread: false,
    threadUnreadCount: 1,
    threads: [
      {
        lastReadSequence: 0,
        latestSequence: 4,
        manuallyUnread: false,
        threadRootMessageId: 'message-root',
        unreadCount: 1,
      },
    ],
    topLevelUnreadCount: 3,
    unread: true,
    workspaceId: workspace.id,
  },
]

/**
 * The account-wide Agent and conversation lists are supplemental to the
 * canonical workspace lists. Serve empty pages so these captures never depend
 * on a missing account backend (which would retry into an error state).
 */
async function mockEmptyAccountDirectory(page: Page) {
  await page.route('**/api/v1/account/agents**', (route) =>
    route.fulfill({ contentType: 'application/json', json: { agents: [] } })
  )
  await page.route('**/api/v1/account/conversations**', (route) =>
    route.fulfill({ contentType: 'application/json', json: { conversations: [] } })
  )
}

type Approval = Awaited<ReturnType<typeof approveBrowser>>
const approvals = new WeakMap<Page, Promise<Approval>>()

/**
 * The page as a browser the workspace's main machine approved, once per page, so the one content
 * key it holds opens every body the mocks serve and seals every body it sends.
 */
function approvedBrowser(page: Page): Promise<Approval> {
  let approval = approvals.get(page)
  if (!approval) {
    approval = approveBrowser(page, {
      workspaceId: workspace.id,
      userId: user.userId,
      bootstrap: {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: user.userId },
        workspaces: [workspace],
      },
    })
    approvals.set(page, approval)
  }
  return approval
}

/** A fixture message as Adea serves it: the text its author wrote, sealed for this message. */
async function served<T extends { id: string; bodyText?: string }>(
  page: Page,
  { bodyText, ...message }: T
) {
  if (bodyText === undefined) return message
  return { ...message, bodySealed: await (await approvedBrowser(page)).seal(message.id, bodyText) }
}

/** The placeholder the workspace shows until its bootstrap names who is signed in. */
const openingWorkspace = (page: Page) =>
  page
    .getByRole('main')
    .filter({ has: page.getByRole('progressbar', { name: 'Opening workspace', exact: true }) })

async function mockWorkspace(page: Page, empty = false) {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('adea:e2e-initialized')) {
      localStorage.clear()
      localStorage.setItem('appearance', JSON.stringify({ version: 2, mode: 'system' }))
      // Explicit returning-user profile for optional-view journeys.
      localStorage.setItem(
        'adea:rail-preferences:v1',
        JSON.stringify({
          version: 1,
          order: ['virtual', 'agent', 'dev', 'kanban'],
          hidden: [],
        })
      )
      sessionStorage.setItem('adea:e2e-initialized', 'true')
    }
  })
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: { activeWorkspace: workspace, principal: { temporary: true }, workspaces: [workspace] },
    })
  )
  // Group conversations qualify each Agent by the workspace list's names.
  await page.route('**/api/workspaces', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ contentType: 'application/json', json: [workspace] })
      : route.fallback()
  )
  await page.route('**/api/v1/account/summary', (route) =>
    route.fulfill({ contentType: 'application/json', json: { workspaces: [] } })
  )
  await mockEmptyAccountDirectory(page)
  await page.route('**/api/v1/workspaces/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.includes('/read-state'))
      return route.fulfill({ contentType: 'application/json', json: { readState } })
    if (
      url.pathname.includes('/agents/agent-research/') &&
      ['PATCH', 'POST'].includes(route.request().method())
    ) {
      const body = route.request().postDataJSON() as Record<string, unknown>
      // Mirror the server: presentation and placement edits advance the Agent revision.
      const { expectedRevision, ...fields } = body
      const updated = {
        ...agents[0],
        ...(url.pathname.endsWith('/presentation') ? fields : {}),
        ...(url.pathname.endsWith('/project') ? { projectId: body.projectId } : {}),
        ...(url.pathname.endsWith('/presentation') || url.pathname.endsWith('/project')
          ? { revision: Number(expectedRevision) + 1 }
          : {}),
        ...(url.pathname.endsWith('/profile')
          ? {
              profile: {
                id: body.profileId,
                state: body.profileState ?? 'available',
                version: body.profileVersion,
              },
            }
          : {}),
      }
      return route.fulfill({ contentType: 'application/json', json: { agent: updated } })
    }
    if (url.pathname.endsWith('/agents/agent-research') && route.request().method() === 'DELETE')
      return route.fulfill({ contentType: 'application/json', json: { archived: true } })
    if (route.request().method() !== 'GET')
      return route.fulfill({ contentType: 'application/json', json: {} })
    if (url.pathname.endsWith('/search')) {
      const query = url.searchParams.get('q')?.toLocaleLowerCase() ?? ''
      const results = query.includes('brief')
        ? [
            {
              id: 'artifact-brief',
              kind: 'artifact',
              label: 'launch-brief.md',
              secondary: 'text/markdown',
              taskId: 'task-launch',
              workspaceId: workspace.id,
            },
          ]
        : []
      return route.fulfill({
        contentType: 'application/json',
        json: { results },
      })
    }
    if (url.pathname.endsWith('/projects'))
      return route.fulfill({ contentType: 'application/json', json: empty ? [] : projects })
    // The lead exists on the built-in device profile with no model yet, so the Agents
    // status shows the funding-blocked state. The lead is kept out of the roster list below.
    if (url.pathname.endsWith('/agents/lead'))
      return route.fulfill({
        contentType: 'application/json',
        json: { lead: empty ? null : workspaceLead },
      })
    if (url.pathname.endsWith('/agents'))
      return route.fulfill({ contentType: 'application/json', json: empty ? [] : agents })
    if (url.pathname.endsWith('/tasks'))
      return route.fulfill({ contentType: 'application/json', json: empty ? [] : tasks })
    if (url.pathname.endsWith('/artifacts'))
      return route.fulfill({
        contentType: 'application/json',
        json: workspaceArtifactFixture(url, empty ? [] : artifacts),
      })
    // The Profile picker reads the named model profiles when Customize opens; none exist here.
    if (url.pathname.endsWith('/model-profiles'))
      return route.fulfill({ contentType: 'application/json', json: { profiles: [] } })
    if (url.pathname.endsWith('/channels'))
      return route.fulfill({ contentType: 'application/json', json: empty ? [] : channels })
    // A task's detail reads its conversation's recent lead turns; none exist in this fixture.
    if (url.pathname.endsWith('/lead-turns'))
      return route.fulfill({ contentType: 'application/json', json: { leadTurns: [] } })
    // Group conversations read their addressed turns on open; none exist in this fixture.
    if (url.pathname.endsWith('/turns'))
      return route.fulfill({
        contentType: 'application/json',
        json: { nextAfter: null, turns: [] },
      })
    if (url.pathname.endsWith('/messages')) {
      const channelId = url.pathname.split('/').at(-2)
      const threadRoot = url.searchParams.get('threadRootMessageId')
      const channelMessages = empty
        ? []
        : channelId === 'channel-product'
          ? messages
          : [
              {
                ...messages[0],
                bodyText:
                  channelId === 'channel-agent'
                    ? 'Private planning with Research Agent.'
                    : 'Launch group coordination.',
                channelId,
                id: `message-${channelId}`,
              },
            ]
      const listed = threadRoot ? [reply] : channelMessages
      return route.fulfill({
        contentType: 'application/json',
        json: {
          messages: await Promise.all(listed.map((message) => served(page, message))),
          nextAfterSequence: null,
        },
      })
    }
    return route.fulfill({ contentType: 'application/json', json: {} })
  })
  // Messages are served sealed, so the browser holds the key that opens them.
  await approvedBrowser(page)
}

async function mockConnectedWorkspace(page: Page) {
  const mutableProjects = projects.map((project) => ({ ...project }))
  const mutableChannels = channels.map((channel) => ({ ...channel }))

  await page.addInitScript(() => {
    if (!sessionStorage.getItem('adea:e2e-initialized')) {
      localStorage.clear()
      localStorage.setItem('appearance', JSON.stringify({ version: 2, mode: 'system' }))
      // Explicit existing-user choices; fresh profiles default to Chat and Dev.
      localStorage.setItem(
        'adea:rail-preferences:v1',
        JSON.stringify({
          version: 1,
          order: ['virtual', 'agent', 'dev', 'kanban'],
          hidden: [],
        })
      )
      sessionStorage.setItem('adea:e2e-initialized', 'true')
    }
  })
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: 'user-e2e' },
        workspaces: [workspace, homeWorkspace],
      },
    })
  )
  // Counts-only status for the collapsed workspace chips and "Needs you".
  await page.route('**/api/v1/account/summary', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        workspaces: [
          { workspaceId: workspace.id, unreadChannels: 1, mentions: 0 },
          { workspaceId: homeWorkspace.id, unreadChannels: 2, mentions: 1 },
        ],
      },
    })
  )
  await mockEmptyAccountDirectory(page)
  await page.route('**/api/v1/workspaces/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'POST' && url.pathname.endsWith('/projects')) {
      const body = request.postDataJSON() as { iconKey: string; name: string }
      const createdProject = {
        createdAt: timestamp,
        iconKey: body.iconKey,
        id: 'project-created',
        lifecycleState: 'active' as const,
        name: body.name,
        sortOrder: mutableProjects.length,
        updatedAt: timestamp,
        workspaceId: workspace.id,
      }
      mutableProjects.push(createdProject)
      mutableChannels.push({
        createdAt: timestamp,
        id: 'channel-created-project',
        isPrimaryProjectChannel: true,
        kind: 'project',
        lifecycleState: 'active',
        participants: [user],
        projectId: createdProject.id,
        sortOrder: 0,
        title: createdProject.name,
        updatedAt: timestamp,
        version: 1,
        visibility: 'workspace',
        workspaceId: workspace.id,
      })
      return route.fulfill({
        contentType: 'application/json',
        json: { project: createdProject },
        status: 201,
      })
    }
    // A rename: the server applies the title and returns the channel at its next version.
    const renamed = url.pathname.match(/\/channels\/([^/]+)$/)
    if (request.method() === 'PATCH' && renamed) {
      const channel = mutableChannels.find((candidate) => candidate.id === renamed[1])
      if (!channel || String(channel.version) !== request.headers()['if-match'])
        return route.fulfill({ contentType: 'application/json', json: {}, status: 409 })
      Object.assign(channel, {
        ...(request.postDataJSON() as { title?: string }),
        version: channel.version + 1,
      })
      return route.fulfill({ contentType: 'application/json', json: { channel } })
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/channels')) {
      const body = request.postDataJSON() as {
        agentId?: string
        kind: string
        mode?: string
        projectId?: string
        title: string
      }
      if (body.kind === 'direct_agent' && body.mode === 'new_topic') {
        // New conversation: a fresh, named topic with the chosen Agent.
        const topic = {
          agentId: body.agentId,
          createdAt: timestamp,
          id: `channel-topic-${mutableChannels.length}`,
          isPrimaryProjectChannel: false,
          kind: 'direct_agent' as const,
          lifecycleState: 'active' as const,
          participants: [user, { agentId: body.agentId!, kind: 'agent' as const }],
          ...(body.projectId ? { projectId: body.projectId } : {}),
          sortOrder: mutableChannels.length,
          title: body.title,
          updatedAt: timestamp,
          version: 1,
          visibility: 'participants' as const,
          workspaceId: workspace.id,
        }
        mutableChannels.push(topic as (typeof mutableChannels)[number])
        return route.fulfill({
          contentType: 'application/json',
          json: { channel: topic },
          status: 201,
        })
      }
      if (body.kind === 'direct_agent') {
        const directChannel = mutableChannels.find(
          (channel) => channel.kind === 'direct_agent' && channel.agentId === body.agentId
        )
        return route.fulfill({
          contentType: 'application/json',
          json: { channel: directChannel },
          status: 201,
        })
      }
      const createdChannel = {
        createdAt: timestamp,
        id: 'channel-created-group',
        isPrimaryProjectChannel: false,
        kind: body.kind as 'group',
        lifecycleState: 'active' as const,
        participants: [user],
        sortOrder: mutableChannels.length,
        title: body.title,
        updatedAt: timestamp,
        version: 1,
        visibility: 'participants' as const,
        workspaceId: workspace.id,
      }
      mutableChannels.push(createdChannel)
      return route.fulfill({
        contentType: 'application/json',
        json: { channel: createdChannel },
        status: 201,
      })
    }
    if (request.method() !== 'GET')
      return route.fulfill({ contentType: 'application/json', json: {} })
    if (url.pathname.includes('/read-state'))
      return route.fulfill({ contentType: 'application/json', json: { readState } })
    if (url.pathname.endsWith('/members') && !url.pathname.includes('/projects'))
      return route.fulfill({
        contentType: 'application/json',
        json: {
          members: [
            { userId: 'user-e2e', displayName: 'E2E Owner', role: 'owner' },
            { userId: 'user-collaborator', displayName: 'Collaborator', role: 'member' },
          ],
        },
      })
    if (url.pathname.endsWith('/projects'))
      return route.fulfill({ contentType: 'application/json', json: mutableProjects })
    // The Profile picker reads the named model profiles when Customize opens; none exist here.
    if (url.pathname.endsWith('/model-profiles'))
      return route.fulfill({ contentType: 'application/json', json: { profiles: [] } })
    if (url.pathname.endsWith('/channels'))
      return route.fulfill({ contentType: 'application/json', json: mutableChannels })
    if (url.pathname.endsWith('/agents'))
      return route.fulfill({ contentType: 'application/json', json: agents })
    if (url.pathname.endsWith('/tasks'))
      return route.fulfill({ contentType: 'application/json', json: tasks })
    if (url.pathname.endsWith('/artifacts'))
      return route.fulfill({
        contentType: 'application/json',
        json: workspaceArtifactFixture(url, artifacts),
      })
    // A task's detail reads its conversation's recent lead turns; none exist in this fixture.
    if (url.pathname.endsWith('/lead-turns'))
      return route.fulfill({ contentType: 'application/json', json: { leadTurns: [] } })
    if (url.pathname.endsWith('/messages'))
      return route.fulfill({ contentType: 'application/json', json: { messages: [] } })
    return route.fulfill({ contentType: 'application/json', json: {} })
  })
}

async function captureMessageSubmissions(
  page: Page,
  failAttempts: readonly number[] = []
): Promise<Record<string, unknown>[]> {
  const submissions: Record<string, unknown>[] = []
  let attempt = 0
  // Adea takes only sealed bodies, so the browser sends as one its main machine approved.
  const approval = await approvedBrowser(page)
  await page.route('**/api/v1/workspaces/workspace-e2e/channels/*/messages', async (route) => {
    const request = route.request()
    if (request.method() !== 'POST') return route.fallback()

    attempt += 1
    const body = request.postDataJSON() as Record<string, unknown>
    const channelId = decodeURIComponent(new URL(request.url()).pathname.split('/').at(-2) ?? '')
    // Recorded as the person wrote it: the sealed body opened with the workspace content key.
    const { bodySealed, messageId, ...fields } = body
    submissions.push({
      ...fields,
      ...(bodySealed
        ? { bodyText: await approval.open(bodySealed as Parameters<typeof approval.open>[0]) }
        : {}),
      sealed: bodySealed !== undefined && body.bodyText === undefined,
      channelId,
      idempotencyKey: request.headers()['idempotency-key'],
    })
    if (failAttempts.includes(attempt)) {
      return route.fulfill({
        contentType: 'application/json',
        json: { error: 'temporary failure' },
        status: 503,
      })
    }

    // As the server answers: the message under the id the sender sealed it for, still sealed.
    const { bodyText: _root, ...root } = messages[0]!
    const message = {
      ...root,
      ...fields,
      bodySealed,
      channelId,
      id: messageId,
      sender: user,
      sequence: 20 + attempt,
    }
    return route.fulfill({
      contentType: 'application/json',
      json: { message },
      status: 201,
    })
  })
  return submissions
}

test('keeps a composition Enter from submitting a workspace message', async ({ page }) => {
  await mockWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  await page.goto('/')
  await openProjectConversation(page, 'Product')

  const composer = page.getByRole('textbox', { name: 'Message' }).first()
  await composer.fill('候補')
  await composer.evaluate((element) => {
    if (!(element instanceof HTMLTextAreaElement)) throw new Error('Composer is not a textarea')
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '候補' }))
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '候補' }))
    element.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', keyCode: 229 })
    )
  })

  await expect.poll(() => submissions.length, { timeout: 1_000 }).toBe(0)
  await expect(composer).toHaveValue('候補')
})

test('submits channel messages with mentions, artifacts, and Shift+Enter newlines', async ({
  page,
}) => {
  await mockWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  await page.goto('/')
  await openProjectConversation(page, 'Product')

  const composer = page.getByRole('textbox', { name: 'Message' }).first()
  const composerForm = page.locator('form[data-slot="composer-input-box"]').first()
  const describedBy = await composer.getAttribute('aria-describedby')
  expect(describedBy).toBeTruthy()
  await expect(page.locator(`#${describedBy}`)).toContainText(
    `Enter to send · Shift+Enter newline · ${await modifierKey(page)}+Shift+M focus`
  )
  await expect(composer).toHaveAttribute('id', 'composer-channel-product')
  // The browser's voice client drives the microphone; whether it can run depends on the browser.
  await expect(page.getByRole('button', { name: 'Dictate', exact: true }).first()).toBeVisible()
  await composerForm.evaluate((form) => {
    form.dataset.submitEventCount = '0'
    form.addEventListener(
      'submit',
      () => {
        form.dataset.submitEventCount = String(Number(form.dataset.submitEventCount) + 1)
      },
      { capture: true }
    )
  })
  await composer.fill('Ask @Research')
  const mentionMenu = page.getByRole('group', { name: 'Mention an Agent' })
  const mentionOption = mentionMenu.getByRole('option', { name: 'Research Agent', exact: true })
  // The field keeps focus and works the list with its arrows, naming the lit row.
  await composer.press('ArrowDown')
  await expect(composer).toHaveAttribute(
    'aria-activedescendant',
    (await mentionOption.getAttribute('id')) ?? 'missing'
  )
  await composer.press('Escape')
  await expect(mentionMenu).toBeHidden()
  await composer.fill('Ask')
  await composer.fill('Ask @Research')
  // A mention row is the shared menu row: at rest it is transparent with the
  // frame's foreground text, and hovering paints a real background.
  const readMentionRowPaint = () =>
    page.evaluate(() => {
      const row = document.querySelector<HTMLElement>(
        'form[data-slot="composer-input-box"] [data-slot="composer-menu"] [role="option"]'
      )
      const frame = row?.closest('.conventional-workspace')
      if (!row || !frame) return null
      const token = (name: string) => getComputedStyle(frame).getPropertyValue(name).trim()
      const style = getComputedStyle(row)
      return {
        color: style.color,
        background: style.backgroundColor,
        foreground: token('--foreground'),
      }
    })
  const restingMentionRow = await readMentionRowPaint()
  expect(parseColor(restingMentionRow!.color)).toEqual(parseColor(restingMentionRow!.foreground))
  expect(restingMentionRow!.background).toBe('rgba(0, 0, 0, 0)')
  await mentionOption.hover()
  const hoveredMentionRow = await readMentionRowPaint()
  expect(hoveredMentionRow!.background).not.toBe('rgba(0, 0, 0, 0)')
  // Dictation progress rides the shared composer's own live region — one
  // region per composer, never a second one racing the sending copy. The
  // muted/alert rungs are static utilities on the adapter's status lines
  // (lint-held), and speech recognition cannot run in this lane, so the
  // contract pinned here is the region itself.
  const composerStatus = page
    .locator('form[data-slot="composer-input-box"] > [data-slot="composer-status"]')
    .first()
  await expect(composerStatus).toBeAttached()
  // It says how many can be mentioned while the list is open, and nothing is being sent.
  await expect(composerStatus).toHaveText('1 Agent to mention, use the arrow keys')
  await mentionOption.click()
  expect(await composerForm.getAttribute('data-submit-event-count')).toBe('0')
  expect(submissions).toHaveLength(0)
  await expect(composer).toBeFocused()
  await composer.evaluate((element) => element.blur())
  await page.keyboard.press('Control+Shift+m')
  await expect(composer).toBeFocused()
  await composer.press('Shift+Enter')
  await composer.type('with attached notes')
  await page.getByRole('button', { name: 'Attach an Artifact' }).click()
  const attachmentMenu = page.getByRole('group', { name: 'Attach Artifact' })
  await attachmentMenu.getByRole('button', { name: 'launch-brief.md', exact: true }).click()
  await expect(
    attachmentMenu.getByRole('button', { name: 'launch-brief.md', exact: true })
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(
    page.getByRole('button', { name: '1 Artifact attached, add an Artifact' })
  ).toBeVisible()
  await page.getByRole('button', { name: 'Remove launch-brief.md' }).click()
  await expect(page.getByRole('button', { name: 'Attach an Artifact' })).toBeVisible()
  await expect(page.getByLabel('Selected attachments')).toHaveCount(0)
  await attachmentMenu.getByRole('button', { name: 'launch-brief.md', exact: true }).click()
  await expect(
    attachmentMenu.getByRole('button', { name: 'launch-brief.md', exact: true })
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(
    page.getByRole('button', { name: '1 Artifact attached, add an Artifact' })
  ).toBeVisible()
  await composer.press('Enter')

  await expect.poll(() => submissions.length).toBe(1)
  expect(submissions[0]).toMatchObject({
    artifactIds: ['artifact-brief'],
    bodyText: 'Ask @Research Agent \nwith attached notes',
    sealed: true,
    channelId: 'channel-product',
    mentions: [{ agentId: 'agent-research', kind: 'agent' }],
  })
  expect(submissions[0]?.idempotencyKey).toEqual(expect.any(String))
  await expect(composer).toHaveValue('')
  await expect(page.getByLabel('Selected attachments')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Attach an Artifact' })).toBeVisible()
})

test('loads older artifacts on demand and still resolves a transcript attachment by id', async ({
  page,
}) => {
  await mockWorkspace(page)
  const attached = artifacts[0]!
  const newest = Array.from({ length: 200 }, (_, index) => ({
    ...attached,
    id: `artifact-new-${index}`,
    filename: `new-document-${index}.md`,
    createdAt: new Date(Date.parse(attached.createdAt) + (200 - index) * 60_000).toISOString(),
  }))
  const older = { ...attached, id: 'artifact-older', filename: 'older-notes.md' }
  const oldest = { ...attached, id: 'artifact-oldest', filename: 'oldest-report.md' }
  const firstCursor = 'older=page/1'
  const lastCursor = 'older=page/2'
  const pageRequests: Array<{ before: string | null; limit: string | null }> = []
  const byId: string[] = []
  let unavailable = true
  await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/artifacts(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const url = new URL(route.request().url())
    const ids = url.searchParams.get('ids')
    if (ids !== null) {
      byId.push(ids)
      return route.fulfill({ json: { artifacts: ids === attached.id ? [attached] : [] } })
    }
    const before = url.searchParams.get('before')
    pageRequests.push({ before, limit: url.searchParams.get('limit') })
    if (before === null) return route.fulfill({ json: { artifacts: newest, next: firstCursor } })
    if (before === firstCursor) {
      if (unavailable) {
        unavailable = false
        return route.fulfill({ status: 503, json: { error: 'busy' } })
      }
      // The transcript already resolved this entry. The chooser must not show it twice.
      return route.fulfill({ json: { artifacts: [attached, older], next: lastCursor } })
    }
    if (before !== lastCursor) return route.fulfill({ status: 400, json: { error: 'bad cursor' } })
    return route.fulfill({ json: { artifacts: [oldest] } })
  })

  await page.goto('/?view=agent')
  await openProjectConversation(page, 'Product')
  const attachments = page.getByRole('list', { name: 'Attachments' })
  await expect.poll(() => byId[0]).toBe(attached.id)
  // Navigation can remount the workspace; a head read is always bounded, with no older cursor.
  expect(pageRequests[0]).toEqual({ before: null, limit: '200' })
  expect(pageRequests.every(({ before, limit }) => before === null && limit === '200')).toBe(true)
  await expect(attachments.getByText(attached.filename, { exact: true })).toBeVisible()
  await expect(attachments.getByText('Unavailable Artifact')).toHaveCount(0)

  await page.getByRole('button', { name: 'Attach an Artifact' }).click()
  const menu = page.getByRole('group', { name: 'Attach Artifact' })
  const load = menu.getByRole('button', { name: 'Load older', exact: true })
  await expect(load).toBeInViewport()
  await expect(menu.getByRole('button', { name: older.filename, exact: true })).toHaveCount(0)
  expect(pageRequests.filter(({ before }) => before !== null)).toHaveLength(0)

  await load.click()
  // The failure is a toast; the menu keeps its Load older button in place.
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Couldn’t load older artifacts. Try again.', { exact: true })
  ).toBeVisible()
  await expect(menu.getByRole('button', { name: 'new-document-0.md' })).toBeVisible()
  await load.click()
  const olderOption = menu.getByRole('button', { name: older.filename, exact: true })
  await expect(olderOption).toBeVisible()
  await expect(menu.getByRole('button', { name: attached.filename, exact: true })).toHaveCount(1)
  // Nothing is loading any more; the menu's search field keeps an empty status of its own.
  await expect(menu.getByRole('status').filter({ hasText: /\S/ })).toHaveCount(0)
  await olderOption.click()
  await expect(page.getByLabel('Selected attachments')).toContainText(older.filename)

  expect(pageRequests.some(({ before }) => before === lastCursor)).toBe(false)
  await load.click()
  await expect(menu.getByRole('button', { name: oldest.filename, exact: true })).toBeVisible()
  await expect(load).toHaveCount(0)
  await expect(olderOption).toHaveAttribute('aria-pressed', 'true')
  const olderRequests = pageRequests.filter(({ before }) => before !== null)
  expect(olderRequests.slice(0, 2)).toEqual([
    { before: firstCursor, limit: '200' },
    { before: firstCursor, limit: '200' },
  ])
  expect(olderRequests).toContainEqual({ before: lastCursor, limit: '200' })
  expect(
    olderRequests.every(
      ({ before, limit }) => limit === '200' && (before === firstCursor || before === lastCursor)
    )
  ).toBe(true)
  expect([...new Set(byId)]).toEqual([attached.id])
})

for (const permitted of [true, false]) {
  test(`keeps older staged attachments accurate after an artifact refresh (allowed: ${permitted})`, async ({
    page,
  }) => {
    await mockWorkspace(page)
    const submissions = await captureMessageSubmissions(page)
    const attached = artifacts[0]!
    const older = { ...attached, id: 'artifact-boundary-probe', filename: 'boundary-probe.md' }
    const first = Array.from({ length: 200 }, (_, i) => ({
      ...attached,
      id: 'head-' + i,
      filename: 'head-' + i + '.md',
    }))
    const inserted = { ...attached, id: 'head-inserted', filename: 'inserted-remotely.md' }
    let refresh = false
    let streams = 0
    const { promise: event, resolve: releaseStream } = Promise.withResolvers<void>()
    const olderReads: string[] = []
    const byIdReads: string[] = []
    await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/events(?:\?.*)?$/, async (route) => {
      streams++
      if (streams !== 1) return route.fulfill({ status: 204 })
      await event
      return route.fulfill({
        contentType: 'text/event-stream',
        body:
          'event: workspace.event\ndata: ' +
          JSON.stringify({
            workspaceSequence: 1,
            eventType: 'artifact.created',
            payload: { artifactId: inserted.id },
          }) +
          '\n\n',
      })
    })
    await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/artifacts(?:\?.*)?$/, async (route) => {
      const params = new URL(route.request().url()).searchParams
      const ids = params.get('ids')
      if (ids !== null) {
        byIdReads.push(ids)
        const rows = permitted ? [attached, older] : [attached]
        return route.fulfill({
          json: { artifacts: rows.filter((row) => ids.split(',').includes(row.id)) },
        })
      }
      const before = params.get('before')
      if (before === null)
        return route.fulfill({
          json: refresh
            ? { artifacts: [inserted, ...first.slice(0, 199)], next: 'cursor-B' }
            : { artifacts: first, next: 'cursor-A' },
        })
      olderReads.push(before)
      return route.fulfill({ json: { artifacts: [older] } })
    })

    await page.goto('/?view=agent')
    await openProjectConversation(page, 'Product')
    await expect.poll(() => streams).toBeGreaterThan(0)
    const composer = page.getByRole('textbox', { name: 'Message' }).first()
    const draft = 'Keep my older file in this draft.'
    await composer.fill(draft)
    await page.getByRole('button', { name: 'Attach an Artifact' }).click()
    const menu = page.getByRole('group', { name: 'Attach Artifact' })
    await menu.getByRole('button', { name: 'Load older', exact: true }).click()
    const option = menu.getByRole('button', { name: older.filename, exact: true })
    await option.click()
    const chips = page.getByLabel('Selected attachments')
    await expect(chips).toContainText(older.filename)

    refresh = true
    releaseStream()
    await expect(menu.getByRole('button', { name: inserted.filename, exact: true })).toBeVisible()
    await expect(option).toHaveCount(0)
    await expect(menu.getByRole('button', { name: 'Load older', exact: true })).toBeVisible()
    await expect.poll(() => byIdReads.filter((value) => value === older.id)).toHaveLength(1)
    await expect(chips).toContainText(permitted ? older.filename : 'Unavailable Artifact')
    if (!permitted) await expect(chips).not.toContainText(older.filename)
    expect(olderReads[0]).toBe('cursor-A')
    expect(olderReads).not.toContain('cursor-B')

    await page.keyboard.press('Escape')
    if (!permitted) {
      await chips.getByRole('button', { name: /remove/i }).click()
      await expect(chips).toHaveCount(0)
    }
    await composer.press('Enter')
    await expect.poll(() => submissions.length).toBe(1)
    expect(submissions[0]).toMatchObject({
      artifactIds: permitted ? [older.id] : [],
      bodyText: draft,
    })
  })
}

test('keeps the project draft and attachments after a failed send, then clears on retry', async ({
  page,
}) => {
  await mockWorkspace(page)
  const submissions = await captureMessageSubmissions(page, [1])
  await page.goto('/')
  await openProjectConversation(page, 'Product')

  const composer = page.getByRole('textbox', { name: 'Message' }).first()
  const draft = 'Keep this draft when the connection fails.'
  await composer.fill(draft)
  await page.getByRole('button', { name: 'Attach an Artifact' }).click()
  const attachmentMenu = page.getByRole('group', { name: 'Attach Artifact' })
  await attachmentMenu.getByRole('button', { name: 'launch-brief.md', exact: true }).click()
  await expect(
    attachmentMenu.getByRole('button', { name: 'launch-brief.md', exact: true })
  ).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Send message' }).first().click()

  // A failed send is a toast, never a row above the composer.
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Not sent. Your draft is kept.', { exact: true })
  ).toBeVisible()
  await expect(composer).toHaveValue(draft)
  await expect(page.getByLabel('Selected attachments')).toContainText('launch-brief.md')
  await composer.press('Enter')

  await expect.poll(() => submissions.length).toBe(2)
  expect(submissions[0]).toMatchObject({ artifactIds: ['artifact-brief'], bodyText: draft })
  expect(submissions[1]).toMatchObject({ artifactIds: ['artifact-brief'], bodyText: draft })
  expect(submissions[1]?.idempotencyKey).toBe(submissions[0]?.idempotencyKey)
  await expect(composer).toHaveValue('')
  await expect(page.getByLabel('Selected attachments')).toHaveCount(0)
})

test('sends with the modifier and Enter once chosen in Settings, and Enter then writes a new line', async ({
  page,
}) => {
  await mockWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  await page.goto('/')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  await page.evaluate(() => {
    window.location.hash = '#settings/input-notifications'
  })
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible()
  const modifier = await modifierKey(page)
  await settings
    .getByRole('group', { name: 'Send messages with' })
    .getByRole('button', {
      name: `${modifier}+Enter`,
      exact: true,
    })
    .click()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await openProjectConversation(page, 'Product')

  const composer = page.getByRole('textbox', { name: 'Message' }).first()
  const describedBy = await composer.getAttribute('aria-describedby')
  await expect(page.locator(`#${describedBy}`)).toContainText(
    `${modifier}+Enter to send · Enter newline`
  )
  await composer.click()
  await composer.type('first line')
  await composer.press('Enter')
  await composer.type('second line')
  await page.waitForTimeout(300)
  expect(submissions).toHaveLength(0)
  await expect(composer).toHaveValue('first line\nsecond line')

  await composer.press(modifier === '⌘' ? 'Meta+Enter' : 'Control+Enter')
  await expect.poll(() => submissions.length).toBe(1)
  expect(submissions[0]).toMatchObject({ bodyText: 'first line\nsecond line' })
  await expect(composer).toHaveValue('')

  // The choice is kept on this device: back to Enter sends again.
  await page.evaluate(() => {
    window.location.hash = '#settings/input-notifications'
  })
  await settings
    .getByRole('group', { name: 'Send messages with' })
    .getByRole('button', {
      name: 'Enter',
      exact: true,
    })
    .click()
  await page.keyboard.press('Escape')
  await composer.fill('plain enter')
  await composer.press('Enter')
  await expect.poll(() => submissions.length).toBe(2)
  expect(submissions[1]).toMatchObject({ bodyText: 'plain enter' })
})

test('keeps thread reply metadata separate from the project draft', async ({ page }) => {
  await mockWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  await page.goto('/')
  await openProjectConversation(page, 'Product')

  const pane = page.locator('[data-slot="conversation-pane"]').first()
  // A marker attribute: Solid 2 renders `true` as present and empty (Solid 1 wrote "true").
  await expect(pane).not.toHaveAttribute('data-conversation-thread-open')
  const projectComposer = page.getByRole('textbox', { name: 'Message' }).first()
  await projectComposer.fill('Project draft remains here.')
  await page.getByRole('button', { name: 'Thread', exact: true }).first().click()
  await expect(pane).toHaveAttribute('data-conversation-thread-open')
  const threadComposer = page.getByRole('textbox', { name: 'Message' }).nth(1)
  await expect(threadComposer).toHaveAttribute('id', 'composer-thread-message-root')
  const threadDescribedBy = await threadComposer.getAttribute('aria-describedby')
  expect(threadDescribedBy).toBeTruthy()
  await expect(page.locator(`#${threadDescribedBy}`)).toContainText(
    `Enter to send · Shift+Enter newline · ${await modifierKey(page)}+Shift+M focus`
  )
  // The reply strip names the thread the composer answers.
  await expect(page.getByText(/^Replying to /)).toBeVisible()
  await threadComposer.fill('Reply with the root identity preserved.')
  await threadComposer.evaluate((element) =>
    element.setAttribute('data-thread-composer-instance', 'original')
  )
  await threadComposer.press('Enter')

  await expect.poll(() => submissions.length).toBe(1)
  expect(submissions[0]).toMatchObject({
    bodyText: 'Reply with the root identity preserved.',
    channelId: 'channel-product',
    replyToMessageId: 'message-root',
    threadRootMessageId: 'message-root',
  })
  await expect(projectComposer).toHaveValue('Project draft remains here.')
  await expect(threadComposer).toHaveValue('')
  await expect(threadComposer).toHaveAttribute('data-thread-composer-instance', 'original')

  // The strip's dismissal closes the thread without touching the drafts.
  await page.getByRole('button', { name: 'Cancel reply' }).click()
  await expect(threadComposer).toHaveCount(0)
  await expect(pane).not.toHaveAttribute('data-conversation-thread-open')
  await expect(projectComposer).toHaveValue('Project draft remains here.')

  // A closed thread must also restore the conversation at overlay widths.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(projectComposer).toBeVisible()
  await page.getByRole('button', { name: 'Thread', exact: true }).first().click()
  await expect(pane).toHaveAttribute('data-conversation-thread-open')
  await expect(page.locator('#composer-thread-message-root')).toBeVisible()
  await expect(pane.locator('form[data-slot="composer-input-box"]').first()).toBeHidden()
  await page.getByRole('button', { name: 'Cancel reply' }).click()
  await expect(pane).not.toHaveAttribute('data-conversation-thread-open')
  await expect(projectComposer).toBeVisible()
  await expect(projectComposer).toHaveValue('Project draft remains here.')
})

test('Escape in search or the attach menu leaves the thread under it open', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/')
  await openProjectConversation(page, 'Product')
  await page.getByRole('button', { name: 'Thread', exact: true }).first().click()
  const thread = page.locator('[data-conventional-thread]').first()
  await expect(thread).toBeVisible()

  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: 'Search workspace' })
  await expect(search).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(search).toHaveCount(0)
  await expect(thread).toBeVisible()

  await thread.getByRole('button', { name: 'Attach an Artifact' }).click()
  const menu = page.getByRole('group', { name: 'Attach Artifact' })
  await menu.getByRole('button', { name: 'launch-brief.md', exact: true }).focus()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(thread).toBeVisible()

  // With nothing over it, Escape closes the thread.
  await thread.getByRole('textbox', { name: 'Message' }).focus()
  await page.keyboard.press('Escape')
  await expect(thread).toHaveCount(0)
})

for (const close of ['Escape', 'its Close button'] as const)
  test(`a thread closed with ${close} in a narrow window gives focus back to its button`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await mockWorkspace(page)
    await page.goto('/')
    await openProjectConversation(page, 'Product')
    const opener = page.getByRole('button', { name: 'Thread', exact: true }).first()
    await opener.focus()
    await page.keyboard.press('Enter')
    const closeButton = page.getByRole('button', { name: 'Close thread' })
    await expect(closeButton).toBeVisible()
    // The conversation is hidden under the thread, so the focus moves on into it.
    await expect(page.locator('[data-conventional-thread]:focus-within')).toHaveCount(1)
    if (close === 'Escape') await page.keyboard.press('Escape')
    else {
      await closeButton.focus()
      await page.keyboard.press('Enter')
    }
    await expect(closeButton).toHaveCount(0)
    await expect(opener).toBeFocused()
  })

test('renders empty and populated workspace states', async ({ page }) => {
  await page.clock.setFixedTime(snapshotTime)
  await mockWorkspace(page, true)
  // The agent marks are CSS masks, which no locator can wait for.
  const marks = Promise.all(
    ['grok-bot', 'openai-dot'].map((mark) =>
      page
        .waitForResponse((response) => response.url().endsWith(`/${mark}-mark.svg`))
        .then((response) => response.finished())
    )
  )
  await page.goto('/')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  // New conversation is the one way to start one; there is no separate "Start with an Agent" row.
  await expect(
    workspaceNav(page).getByRole('button', { name: 'New conversation', exact: true }).first()
  ).toBeVisible()
  await expect(workspaceNav(page).getByText('Start with an Agent')).toHaveCount(0)
  // The sidebar holds the selected workspace alone: no account-wide block.
  await expect(page.getByText('Across your workspaces')).toHaveCount(0)
  // Tasks holds no machine controls: the composer and Settings, Machines own them.
  const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
  await expect(tasksPanel.getByText('No tasks yet.', { exact: false })).toBeVisible({
    timeout: 15_000,
  })
  await expect(tasksPanel.getByRole('region', { name: 'Machine' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
  await expect(page.getByText('No Agents yet', { exact: true })).toBeVisible()
  await marks
  await expect(page).toHaveScreenshot('workspace-empty-light.png', { animations: 'disabled' })

  await page.unrouteAll({ behavior: 'wait' })
  await mockWorkspace(page)
  await page.reload()
  // Which conversation opens first depends on what loads first; open the project explicitly.
  await openProjectConversation(page, 'Product')
  // Park the pointer on empty canvas so the rail's search button paints no hover or tooltip.
  await page.mouse.move(640, 400)
  await expect(page.getByRole('tooltip')).toBeHidden()
  await expect(page.getByText('Private content unavailable')).toBeVisible()
  await expect(
    page.getByRole('list', { name: 'Attachments' }).getByText('launch-brief.md', { exact: true })
  ).toBeVisible()
  await expect(page).toHaveScreenshot('workspace-project-populated-light.png', {
    animations: 'disabled',
  })
})

test('New conversation opens an empty chat in place, not a dialog, at every width', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/')
  await expect(workspaceNav(page)).toBeVisible()
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ]) {
    await page.setViewportSize(viewport)
    // The published composition renders two structural variants: the desktop
    // aside in the workspace frame, and a mobile aside inside the sheet's
    // dialog content. Select the variant the viewport actually presents.
    const navigation =
      viewport.width > 768
        ? page.locator('aside[data-contextual-sidebar="desktop"]')
        : page
            .locator('[role="dialog"][data-expanded]')
            .locator('aside[data-contextual-sidebar="mobile"]')
    if (!(await navigation.isVisible())) {
      // Crossing below 48rem closed the shared navigation; reopen it through the
      // top-bar toggle, retrying while the crossing replaces the toggle.
      const toggle = page.getByRole('button', { name: 'Expand contextual sidebar' })
      for (let attempt = 0; attempt < 3 && !(await navigation.isVisible()); attempt += 1) {
        await toggle.click({ timeout: 2_000 }).catch(() => undefined)
        await expect(navigation)
          .toBeVisible({ timeout: 2_000 })
          .catch(() => undefined)
      }
    }
    await expect(navigation).toBeVisible()
    await navigation
      .getByRole('region', { name: 'Conversations' })
      .getByRole('button', { name: 'New conversation', exact: true })
      .first()
      .click()
    const main = page.locator('#workspace-main')
    await expect(main.getByRole('heading', { name: 'What should we work on?' })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'New conversation' })).toHaveCount(0)
    const composer = main.getByRole('textbox', { name: 'Message' })
    await expect(composer).toBeVisible()
    // The composer sits centred in the main column.
    const mainBox = (await main.boundingBox())!
    const box = (await composer.boundingBox())!
    expect(Math.abs(box.x + box.width / 2 - (mainBox.x + mainBox.width / 2))).toBeLessThanOrEqual(2)
    await expect(main.getByRole('group', { name: 'Suggested prompts' })).toBeVisible()
  }
  // The open empty chat is listed first in the sidebar as the current row.
  await expect(
    page.locator('aside[data-contextual-sidebar="desktop"] [data-new-conversation-row]')
  ).toHaveAttribute('data-active', '')
})

test('uses the published Adea Light semantic theme by default', async ({ page }) => {
  await mockConnectedWorkspace(page)
  await page.goto('/')
  const tokens = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement)
    return {
      background: styles.getPropertyValue('--background').trim(),
      primary: styles.getPropertyValue('--primary').trim(),
    }
  })
  // The palette is the published catalogue sheet, written in the catalogue's own
  // notation. The default accent is the Violet preset: the sheet's accent block
  // paints it first, and the provider repaints it inline as hex once it mounts,
  // so the primary is the same colour in whichever notation has landed.
  const light = themeById('adea-light')!
  const canonical = themeCssVariables(light)
  const violet = accentRolesForSelection('violet', 'light', undefined, {
    background: light.colors.background,
    floor: 3,
    variantId: light.id,
  })!
  // The browser may spell the same colour another way (oklch(1 0 0) is oklch(100% 0 0)).
  expect(parseColor(tokens.background)).toEqual(parseColor(canonical['--background']!))
  expect(
    [violet.primary, tokensAsHex({ '--primary': violet.primary })['--primary']!].map(parseColor)
  ).toContainEqual(parseColor(tokens.primary))
})

test('loads chat before secure-context-only authentication APIs are requested', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, 'randomUUID', {
      configurable: true,
      value: undefined,
    })
  })
  await mockConnectedWorkspace(page)
  await page.goto('/')

  await expect(workspaceNav(page)).toBeVisible()
})

/** Serves the workspace list from `listed()` and holds the first event stream until `send`. */
async function mockWorkspaceMembership(page: Page, listed: () => readonly unknown[]) {
  await mockConnectedWorkspace(page)
  await page.route('**/api/workspaces', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: listed() }) : route.fallback()
  )
  const { promise: frame, resolve: send } = Promise.withResolvers<string>()
  let streams = 0
  await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/events(?:\?.*)?$/, async (route) => {
    streams += 1
    if (streams > 1) return route.fulfill({ status: 403, json: { error: 'forbidden' } })
    return route.fulfill({ contentType: 'text/event-stream', body: await frame })
  })
  return { send, streaming: () => streams > 0 }
}

test('leaves a workspace the person was removed from while it was open', async ({ page }) => {
  let removed = false
  const { send, streaming } = await mockWorkspaceMembership(page, () =>
    removed ? [homeWorkspace] : [workspace, homeWorkspace]
  )
  await page.goto('/?view=agent')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  await expect.poll(streaming).toBe(true)

  removed = true
  send('event: stream_unavailable\ndata: {"reason":"membership-revoked"}\n\n')
  await expect(workspaceSwitcher(page)).toHaveAccessibleName(workspaceSwitcherName('Home'))
})

test('opens a workspace that joined the list after the app started', async ({ page }) => {
  const joined = { ...homeWorkspace, id: 'workspace-joined-e2e', name: 'Joined', sortOrder: 2 }
  let member = false
  const { send, streaming } = await mockWorkspaceMembership(page, () =>
    member ? [workspace, homeWorkspace, joined] : [workspace, homeWorkspace]
  )
  await page.goto('/?view=agent')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  await expect.poll(streaming).toBe(true)

  member = true
  send(
    `event: workspace.event\ndata: ${JSON.stringify({
      workspaceSequence: 1,
      eventType: 'workspace.updated',
      payload: {},
    })}\n\n`
  )
  await workspaceSwitcher(page, 'Work').click()
  await page.getByRole('menuitemradio', { name: /^Joined/ }).click()
  await expect(workspaceSwitcher(page)).toHaveAccessibleName(workspaceSwitcherName('Joined'))
})

test('inline workspace create keeps the name on failure and switches on success', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  const created = {
    ...homeWorkspace,
    id: 'workspace-side-quest-e2e',
    name: 'Side Quest',
    sortOrder: 2,
  }
  const requests: Array<{ body: unknown; key: string | null }> = []
  await page.route('**/api/workspaces', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    requests.push({
      body: route.request().postDataJSON(),
      key: route.request().headers()['idempotency-key'] ?? null,
    })
    if (requests.length === 1)
      return route.fulfill({ status: 503, contentType: 'application/json', json: { error: 'x' } })
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      json: { created: true, workspace: created },
    })
  })
  await page.goto('/')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()

  await workspaceSwitcher(page).click()
  await page.getByRole('menuitem', { name: 'New workspace', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New workspace', exact: true })
  const draft = dialog.getByRole('textbox', { name: 'Workspace name' })
  await expect(draft).toBeFocused()
  await draft.fill('Side Quest')
  await draft.press('Enter')
  // The failure is announced without closing the dialog or losing the draft.
  await expect(
    page
      .getByRole('region', { name: 'Notifications' })
      .getByText('Workspace could not be created. Try again.', { exact: true })
  ).toBeVisible()
  await expect(draft).toHaveValue('Side Quest')

  await draft.press('Enter')
  await expect(workspaceSwitcher(page, 'Side Quest')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(/scene=home/)
  // The second attempt keeps the idempotency key, so an answer that was lost cannot make the
  // workspace twice. Both ask for the home world.
  expect(requests).toHaveLength(2)
  expect(requests.map(({ body }) => body)).toEqual([
    { name: 'Side Quest', scene: 'home' },
    { name: 'Side Quest', scene: 'home' },
  ])
  expect(requests[0]!.key).toMatch(/^[0-9a-f-]{36}$/)
  expect(requests[1]!.key).toBe(requests[0]!.key)
})

test('the active workspace accent themes the app and a workspace without one keeps the app accent', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: { ...workspace, accent: 'green' },
        principal: { temporary: true, userId: 'user-e2e' },
        workspaces: [{ ...workspace, accent: 'green' }, homeWorkspace],
      },
    })
  )
  await page.goto('/')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  const roles = await page.evaluate(() => ({
    root: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
    body: getComputedStyle(document.body).getPropertyValue('--primary').trim(),
  }))
  // The workspace accent overrides the appearance accent while it is active;
  // a workspace without an accent keeps showing the appearance accent.
  expect(roles.body).not.toBe(roles.root)

  await switchWorkspace(page, 'Home')
  await expect(workspaceSwitcher(page, 'Home')).toBeVisible()
  await expect
    .poll(() => page.evaluate(() => document.body.style.getPropertyValue('--primary').trim()))
    .toBe('')
})

test('opens a conversation and resolves an attachment older than the newest 200 artifacts', async ({
  page,
}) => {
  await mockWorkspace(page)
  const oldArtifact = artifacts[0]!
  const newest = Array.from({ length: 200 }, (_, index) => ({
    ...oldArtifact,
    id: `artifact-new-${index}`,
    filename: `new-document-${index}.md`,
    createdAt: new Date(Date.parse(oldArtifact.createdAt) + (200 - index) * 60_000).toISOString(),
  }))
  const listRequests: Array<{ ids: string | null; limit: string | null }> = []
  let releaseRead!: () => void
  const holdRead = new Promise<void>((resolve) => {
    releaseRead = resolve
  })
  await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/artifacts(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const url = new URL(route.request().url())
    const ids = url.searchParams.get('ids')
    const limit = url.searchParams.get('limit')
    listRequests.push({ ids, limit })
    if (ids !== null) {
      await holdRead
      return route.fulfill({ json: { artifacts: ids === oldArtifact.id ? [oldArtifact] : [] } })
    }
    return route.fulfill({ json: { artifacts: newest, next: 'next-older-page' } })
  })

  try {
    await page.goto('/?view=agent')
    await openProjectConversation(page, 'Product')
    const attachments = page.getByRole('list', { name: 'Attachments' })
    await expect(attachments.getByText('Unavailable Artifact', { exact: true })).toBeVisible()
    await expect
      .poll(() => listRequests.filter(({ ids }) => ids !== null))
      .toEqual([{ ids: oldArtifact.id, limit: null }])
    expect(listRequests[0]).toEqual({ ids: null, limit: '200' })
    releaseRead()
    await expect(attachments.getByText(oldArtifact.filename, { exact: true })).toBeVisible()
    await expect(attachments.getByText('Unavailable Artifact', { exact: true })).toHaveCount(0)
    expect(listRequests.filter(({ ids }) => ids !== null)).toHaveLength(1)
  } finally {
    releaseRead()
  }
})

test('an Artifact found in search that cannot be opened says so and stays closed', async ({
  page,
}) => {
  await mockWorkspace(page)
  const old = { ...artifacts[0]!, id: 'artifact-archived', filename: 'archived-brief.md' }
  let refused = true
  await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/search(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        results: [
          {
            id: old.id,
            kind: 'artifact',
            label: old.filename,
            secondary: old.mediaType,
            workspaceId: 'workspace-e2e',
          },
        ],
      },
    })
  )
  await page.route(/\/api\/v1\/workspaces\/workspace-e2e\/artifacts\?(?:.*&)?ids=/, (route) =>
    refused
      ? route.fulfill({ status: 503, json: { error: 'busy' } })
      : route.fulfill({ json: { artifacts: [old] } })
  )
  await page.goto('/?view=agent')
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  await expect(page.locator('textarea[id^="composer-"]')).toBeVisible()
  const pick = async () => {
    await page.keyboard.press('Control+k')
    const search = page.getByRole('dialog', { name: 'Search workspace' })
    await search.getByRole('combobox', { name: 'Search workspace' }).fill('archived')
    await search.getByRole('option', { name: /archived-brief\.md/ }).click()
  }
  await pick()
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('The Artifact could not be opened. Try again.', { exact: true })
  ).toBeVisible()
  // The conversation is back, and the next pick opens it.
  await expect(page.locator('textarea[id^="composer-"]')).toBeVisible()
  refused = false
  await pick()
  await expect(page.locator('.conventional-artifact-detail')).toContainText(old.filename)
})

test('the artifact detail keeps the surface header composition', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/?view=agent')
  // The Agent view opens on the Agents list; a conversation brings its composer.
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  const composer = page.locator('textarea[id^="composer-"]')
  await expect(composer).toBeVisible()
  // Artifacts are found through workspace search; conversation search reads opened messages only.
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: 'Search workspace' })
  await search.getByRole('combobox', { name: 'Search workspace' }).fill('brief')
  await search.getByRole('option', { name: /launch-brief\.md/ }).click()
  const detail = page.locator('.conventional-artifact-detail')
  await expect(detail).toBeVisible()
  const composition = await page.evaluate(() => {
    const section = document.querySelector('.conventional-artifact-detail')
    const header = section?.querySelector('.conventional-surface-header')
    const h1 = section?.querySelector('h1')
    if (!section || !header || !h1) return null
    const sectionStyle = getComputedStyle(section)
    const sectionRect = section.getBoundingClientRect()
    const headerRect = header.getBoundingClientRect()
    return {
      sectionPaddingTop: sectionStyle.paddingTop,
      headerFullWidth:
        headerRect.left - sectionRect.left >= Number.parseFloat(sectionStyle.paddingLeft) - 2 &&
        headerRect.width > sectionRect.width * 0.6,
      h1Weight: getComputedStyle(h1).fontWeight,
    }
  })
  expect(composition).not.toBeNull()
  // The header keeps the standard surface inset and spans the view instead of
  // shrink-wrapping to its copy and centring the wrap.
  expect(Number.parseFloat(composition!.sectionPaddingTop)).toBeGreaterThan(0)
  expect(composition!.headerFullWidth).toBe(true)
  // The surface heading carries the published semibold role, not preflight's
  // inherited 400.
  expect(composition!.h1Weight).toBe('600')
})

test('New conversation talks to the existing lead Agent and the first message creates it', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  const createdAgents: string[] = []
  const createdChannels: Record<string, unknown>[] = []
  // The roster carries the lead like the product does; the empty chat defaults to it.
  await page.route('**/api/v1/workspaces/workspace-e2e/agents', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ contentType: 'application/json', json: [workspaceLead, ...agents] })
      : route.fallback()
  )
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && /\/agents\/?$/.test(path)) createdAgents.push(request.url())
    if (request.method() === 'POST' && path.endsWith('/channels'))
      createdChannels.push(request.postDataJSON() as Record<string, unknown>)
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'New conversation', exact: true }).click()
  const main = page.locator('#workspace-main')
  await expect(main.getByRole('heading', { name: 'What should we work on?' })).toBeVisible()
  await expect(main.getByRole('button', { name: 'Talking to: Workspace lead' })).toBeVisible()
  // Nothing exists on the server until the first message is sent.
  expect(createdChannels).toEqual([])
  // A suggestion fills the composer; it does not send by itself.
  await main.getByRole('button', { name: 'Plan the next milestone' }).click()
  const composer = main.getByRole('textbox', { name: 'Message' })
  await expect(composer).toHaveValue('Plan the next milestone')
  await composer.fill('Lead planning for the launch')
  await page.keyboard.press('Enter')
  await expect(main.getByRole('heading', { name: 'Workspace lead', exact: true })).toBeVisible()
  expect(createdChannels).toEqual([
    expect.objectContaining({
      agentId: workspaceLead.id,
      kind: 'direct_agent',
      mode: 'new_topic',
      // The first chat is the lead's main conversation, not a named topic.
      title: 'Direct conversation',
    }),
  ])
  // The first message goes through the ordinary send path, as a lead turn, into the new conversation.
  await expect.poll(() => submissions.length).toBe(1)
  expect(submissions[0]).toMatchObject({
    bodyText: 'Lead planning for the launch',
    channelId: expect.stringMatching(/^channel-topic-/),
    leadTurn: true,
    sealed: true,
  })
  await expect(
    page
      .getByRole('complementary', { name: 'Workspace navigation' })
      .getByRole('button', { name: 'Workspace lead', exact: true })
  ).toHaveAttribute('data-active', '')
  expect(createdAgents).toEqual([])
})

test('attachments stay with their conversation and leave with the message they were sent in', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  await page.route('**/api/v1/workspaces/workspace-e2e/agents', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ contentType: 'application/json', json: [workspaceLead, ...agents] })
      : route.fallback()
  )
  await page.goto('/')
  await openProjectConversation(page, 'Product')
  const main = page.locator('#workspace-main')
  const chips = main.getByLabel('Selected attachments')
  const composer = main.getByRole('textbox', { name: 'Message' }).first()
  const attach = async () => {
    await main.getByRole('button', { name: 'Attach an Artifact' }).click()
    await page
      .getByRole('group', { name: 'Attach Artifact' })
      .getByRole('button', { name: 'launch-brief.md', exact: true })
      .click()
    await page.keyboard.press('Escape')
    await expect(chips).toContainText('launch-brief.md')
  }
  const openNew = async () => {
    await page.getByRole('button', { name: 'New conversation', exact: true }).first().click()
    await expect(main.getByRole('heading', { name: 'What should we work on?' })).toBeVisible()
  }
  await composer.fill('Product draft')
  await attach()
  await page.getByRole('button', { name: 'Launch group', exact: true }).click()
  await expect(main.getByRole('heading', { name: 'Launch group', exact: true })).toBeVisible()
  await expect(chips).toHaveCount(0)

  // New conversation replaces the page; the draft comes back whole.
  await openNew()
  await expect(chips).toHaveCount(0)
  await openProjectConversation(page, 'Product')
  await expect(composer).toHaveValue('Product draft')
  await expect(chips).toContainText('launch-brief.md')

  // An opening message takes its attachments with it, out of both composers.
  await openNew()
  await attach()
  await composer.fill('Opening with a file')
  await page.keyboard.press('Enter')
  await expect.poll(() => submissions.length).toBe(1)
  expect(submissions[0]).toMatchObject({
    artifactIds: ['artifact-brief'],
    bodyText: 'Opening with a file',
  })
  await expect(main.getByRole('heading', { name: 'Workspace lead', exact: true })).toBeVisible()
  await expect(chips).toHaveCount(0)
  await openNew()
  await expect(chips).toHaveCount(0)
})

test('New conversation can start in a project chosen from the project pill', async ({ page }) => {
  await mockConnectedWorkspace(page)
  const submissions = await captureMessageSubmissions(page)
  const createdChannels: Record<string, unknown>[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path.endsWith('/channels'))
      createdChannels.push(request.postDataJSON() as Record<string, unknown>)
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'New conversation', exact: true }).click()
  const main = page.locator('#workspace-main')
  const pill = main.getByRole('button', { name: /^Project: / })
  // No project by default; the workspace's active projects are offered.
  await expect(pill).toHaveAccessibleName('Project: No project')
  await pill.click()
  await expect(page.getByRole('menuitemradio', { name: 'No project' })).toHaveAttribute(
    'aria-checked',
    'true'
  )
  await expect(page.getByRole('menuitemradio', { name: 'Support' })).toBeVisible()
  await page.getByRole('menuitemradio', { name: 'Product' }).click()
  await expect(pill).toHaveAccessibleName('Project: Product')
  const composer = main.getByRole('textbox', { name: 'Message' })
  await composer.fill('Plan the Product launch')
  await page.keyboard.press('Enter')
  await expect.poll(() => createdChannels.length).toBe(1)
  expect(createdChannels[0]).toMatchObject({
    kind: 'direct_agent',
    mode: 'new_topic',
    projectId: 'project-product',
    title: 'Plan the Product launch',
  })
  await expect.poll(() => submissions.length).toBe(1)
  expect(submissions[0]).toMatchObject({ bodyText: 'Plan the Product launch', sealed: true })
})

test('the top-bar title slot names the open conversation without adding a row', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockConnectedWorkspace(page)
  await page.goto('/')
  const toolbar = page.getByLabel('ADEA toolbar')
  const title = toolbar.locator('[data-topbar-title]')
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  const barBefore = await toolbar.boundingBox()

  await page.getByRole('button', { name: 'Launch group', exact: true }).click()
  const crumbs = title.getByRole('navigation', { name: 'Breadcrumb' })
  // The crumb lives in the existing title slot and names what it is for
  // assistive technology ahead of its label.
  await expect(crumbs.getByRole('listitem')).toHaveText([/Conversation: Launch group$/])
  await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Conversation: Launch group')
  // The workspace is named by the switcher beside the sidebar toggle, not by a crumb.
  await expect(crumbs.locator('.workspace-identity-mark')).toHaveCount(0)
  await expect(crumbs.getByRole('link')).toHaveCount(0)
  // No new row: the bar keeps its height and the crumb sits on its one line.
  const barAfter = await toolbar.boundingBox()
  expect(barAfter?.height).toBe(barBefore?.height)
  const crumbBox = await crumbs.boundingBox()
  expect(crumbBox!.y).toBeGreaterThanOrEqual(barAfter!.y)
  expect(crumbBox!.y + crumbBox!.height).toBeLessThanOrEqual(barAfter!.y + barAfter!.height)
  expect(await title.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe('nowrap')

  // App Library keeps its plain title.
  await page.goto('/?app=library')
  await expect(title).toHaveText('App Library')
  await expect(title.getByRole('navigation')).toHaveCount(0)
})

test('connects a conversation started from New conversation to its canonical views', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await captureMessageSubmissions(page)
  await page.goto('/')

  await page.getByRole('button', { name: 'New conversation', exact: true }).click()
  const main = page.locator('#workspace-main')
  // Without a lead the first active Agent is offered; the person can pick another.
  await main.getByRole('button', { name: /^Talking to: / }).click()
  await page.getByRole('menuitemradio', { name: /Research Agent/ }).click()
  await expect(main.getByRole('button', { name: 'Talking to: Research Agent' })).toBeVisible()
  await expect(main.getByRole('textbox', { name: 'Message' })).toHaveAttribute(
    'placeholder',
    'Message Research Agent…'
  )
  await main.getByRole('textbox', { name: 'Message' }).fill('Connected review')
  await page.keyboard.press('Enter')
  await expect(main.getByRole('heading', { name: 'Connected review', exact: true })).toBeVisible()
  // The open conversation's row carries the sidebar rung.
  const connectedReviewRow = page
    .getByRole('complementary', { name: 'Workspace navigation' })
    .getByRole('button', { name: 'Research Agent · Connected review', exact: true })
  await expect(connectedReviewRow).toHaveAttribute('data-active', '')

  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  // The Agents surface keeps no stale leaf rung: the highlight follows the
  // current leaf only, while the selection itself stays live for breadcrumbs.
  await expect(main.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
  await expect(connectedReviewRow).not.toHaveAttribute('data-active', '')
  await page
    .getByRole('button', { name: /^(Open conversation|Open chat)$/ })
    .first()
    .click()
  await expect(main.getByRole('heading', { name: 'Research Agent', exact: true })).toBeVisible()
})

test('Synced opens from the sidebar, says an unapproved browser has nothing to read, and survives a reload', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/')
  const main = page.locator('#workspace-main')

  await page.getByRole('button', { name: 'Synced', exact: true }).click()
  await expect(main.getByRole('heading', { name: 'Synced', exact: true })).toBeVisible()
  // This browser never trusted a main machine: no key, no request, and a plain way forward.
  await expect(main.getByText('Browser not approved yet')).toBeVisible()
  await expect(main.getByText('Approve this browser on another of your machines')).toBeVisible()
  await expect(main.getByRole('button', { name: 'Refresh' })).toHaveCount(0)

  await page.reload()
  await expect(main.getByRole('heading', { name: 'Synced', exact: true })).toBeVisible()

  // Opening a conversation leaves the section.
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(main.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
})

test('a New conversation draft stays with its own workspace', async ({ page }) => {
  await mockConnectedWorkspace(page)
  await page.goto('/')
  await page.getByRole('button', { name: 'New conversation', exact: true }).click()
  const composer = page.locator('#workspace-main').getByRole('textbox', { name: 'Message' })
  await composer.fill('Draft for Work')
  await expect(composer).toHaveValue('Draft for Work')
  await switchWorkspace(page, 'Home')
  await expect(page).toHaveURL(/scene=home/)
  // A different workspace is a different conversation: the empty chat closes.
  await expect(
    page.locator('#workspace-main').getByRole('heading', { name: 'What should we work on?' })
  ).toHaveCount(0)
  await page.getByRole('button', { name: 'New conversation', exact: true }).click()
  await expect(composer).toHaveValue('')
  // The draft was never sent, so it is still there in the workspace it was typed in.
  await switchWorkspace(page, 'Work')
  await expect(page).toHaveURL(/scene=work/)
  await page.getByRole('button', { name: 'New conversation', exact: true }).click()
  await expect(composer).toHaveValue('Draft for Work')
})

test('toggles Agent and Virtual views without losing shared selection or drafts', async ({
  page,
}) => {
  await page.clock.setFixedTime(snapshotTime)
  test.setTimeout(180_000)
  await mockConnectedWorkspace(page)
  await page.goto('/')
  const globalNavigation = page.getByRole('navigation', { name: 'ADEA navigation' })
  await expect(globalNavigation).toBeVisible()
  // The global rail renders permanently collapsed, where the shared rail draws
  // no chord glyph; the chord reaches assistive technology through
  // `aria-keyshortcuts`, which is the contract that must hold in that state.
  await expect(globalNavigation.getByRole('button', { name: 'Search workspace' })).toHaveAttribute(
    'aria-keyshortcuts',
    'Meta+K Control+K'
  )
  // Notifications lives in the top bar now, not on the global rail.
  await expect(page.getByRole('button', { name: /^Notifications(,|$)/ })).toBeVisible()
  await expect(
    globalNavigation.getByRole('button', { name: 'Notifications (coming soon)' })
  ).toHaveCount(0)
  // The workspace is chosen from the top bar's switcher; the rail keeps only
  // the static product mark and the sidebar holds the selected workspace alone.
  await expect(globalNavigation.getByRole('button', { name: /Switch workspace/ })).toHaveCount(0)
  await expect(page.locator('#workspace-switcher')).toHaveCount(0)
  await expect(page.locator('.conventional-topbar')).toHaveCount(0)
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  await expect(workspaceNav(page).getByText('Across your workspaces')).toHaveCount(0)
  await openProjectConversation(page, 'Product')
  await page.getByRole('textbox', { name: 'Message' }).fill('Keep this connected draft.')

  // Park the pointer on empty canvas so no row hover or tooltip paints.
  await page.mouse.move(640, 400)
  await expect(page.getByRole('tooltip')).toBeHidden()
  await expect(page).toHaveScreenshot('workspace-accordion.png', { animations: 'disabled' })
  await expect(page.getByText('Scenes', { exact: true })).toHaveCount(0)
  await switchWorkspace(page, 'Home')
  await expect(workspaceSwitcher(page, 'Home')).toBeVisible()
  await expect(page).toHaveURL(/scene=home/)
  // A switch starts a fresh workspace context: no composer carries the Work draft, whether the
  // Agent view lands on the Agents list or on a conversation.
  await expect
    .poll(() =>
      page
        .getByRole('textbox', { name: 'Message' })
        .evaluateAll((fields) =>
          fields.map((field) => (field as HTMLTextAreaElement).value).filter(Boolean)
        )
    )
    .toEqual([])

  await switchWorkspace(page, 'Work')
  await expect(page).toHaveURL(/scene=work/)
  await expect(workspaceSwitcher(page, 'Work')).toBeVisible()
  await openProjectConversation(page, 'Product')
  // The unsent message is still in its own conversation.
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(
    'Keep this connected draft.'
  )

  await globalNavigation.getByRole('button', { name: 'Virtual view' }).click()
  await expect(page).toHaveURL(/view=virtual/)
  // The engine is entitled per build: a packed Agent Sim renders its own room
  // region and controls, and every other build renders the documented offline
  // fallback. Both are correct, so the gate accepts either and only checks the
  // engine's room controls when the engine is actually there.
  const virtualRoom = page.getByRole('region', { name: 'Virtual Room' })
  const engineFallback = page.getByText('Agent Sim is not set up here', { exact: true })
  await expect(virtualRoom.or(engineFallback)).toBeVisible({ timeout: 30_000 })
  // Virtual view renders the same shared contextual sidebar as chat (main gave
  // it a separate "Virtual navigation" aside, which is why this used to assert
  // absence); the shared sidebar stays put across the view switch.
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
  if (await virtualRoom.count()) {
    // Scope to the room region: the shared sidebar also carries a "Product"
    // button, which would make a page-wide locator ambiguous.
    await expect(virtualRoom.getByRole('button', { name: 'Product', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  }

  await globalNavigation.getByRole('button', { name: 'Agent view' }).click()
  await expect(page).toHaveURL(/view=agent/)
  await expect(
    page.locator('#workspace-main').getByRole('heading', { name: 'Product', exact: true })
  ).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(
    'Keep this connected draft.'
  )
})

test('offers Plugins only once workspace bootstrap completes', async ({ page }) => {
  let releaseBootstrap!: () => void
  const bootstrapBlocked = new Promise<void>((resolve) => {
    releaseBootstrap = resolve
  })
  await page.route('**/api/workspaces/bootstrap', async (route) => {
    await bootstrapBlocked
    await route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: 'user-e2e' },
        workspaces: [workspace, homeWorkspace],
      },
    })
  })
  await page.goto('/?view=agent')
  const globalNavigation = page.getByRole('navigation', { name: 'ADEA navigation' })
  const pluginsButton = globalNavigation.getByRole('button', { name: 'Plugins' })
  // Until the bootstrap names who is signed in, the workspace holds its place and offers nothing:
  // no navigation, so no Plugins to open against a workspace that is not known yet.
  await expect(openingWorkspace(page)).toBeVisible()
  await expect(openingWorkspace(page)).toHaveAttribute('aria-busy', 'true')
  await expect(globalNavigation).toHaveCount(0)

  releaseBootstrap()
  await expect(openingWorkspace(page)).toHaveCount(0)
  await expect(pluginsButton).toBeEnabled()
})

test('browses the verified registry marketplace and submits an exact install request', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  const fixture = marketplaceFixture()
  await expect(verifyRegistryArtifacts(fixture.artifacts)).resolves.toBeTruthy()
  const installRequests: unknown[] = []
  await page.route('**/api/marketplace/catalog', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        artifacts: fixture.artifacts,
        catalogId: fixture.catalogId,
        releaseId: fixture.catalogId,
        state: 'ready',
      },
    })
  )
  await page.route('**/api/marketplace/installations/list', (route) =>
    route.fulfill({ contentType: 'application/json', json: { installations: [] } })
  )
  await page.route('**/api/marketplace/install', async (route) => {
    const request = route.request().postDataJSON() as {
      canonicalContentDigest: string
      idempotencyKey: string
      pluginId: string
      releaseId: string
      requestedHarness: string
    }
    installRequests.push(request)
    await route.fulfill({
      contentType: 'application/json',
      json: {
        canonicalContentDigest: request.canonicalContentDigest,
        installationId: 'ins_e2e-marketplace',
        message: 'Authorization is required before installation.',
        pluginId: request.pluginId,
        releaseId: request.releaseId,
        state: 'pending-authorization',
      },
    })
  })
  await page.goto('/?view=agent')
  const globalNavigation = page.getByRole('navigation', { name: 'ADEA navigation' })
  await globalNavigation.getByRole('button', { name: 'Plugins' }).click()
  const plugins = page.getByRole('dialog', { name: 'Plugins' })
  await expect(plugins).toBeVisible()
  await expect(plugins.getByRole('status').first()).toHaveText(/^\d+ plugins$/)

  const results = plugins.getByRole('region', { name: 'Plugin results', exact: true })
  await expect(results).toHaveAttribute('tabindex', '0')
  const pluginGroups = results.getByRole('region')
  const popularPlugins = pluginGroups.first()
  await expect(popularPlugins.getByRole('heading', { name: 'Popular' })).toBeVisible()
  await expect(popularPlugins.locator('[data-catalog-entry-id]')).toHaveCount(6)
  await expect(popularPlugins.getByRole('button', { name: /Gmail/ })).toBeVisible()
  await expect(popularPlugins.getByRole('button', { name: /GitHub/ })).toBeVisible()
  expect(
    await pluginGroups.evaluateAll((groups) =>
      groups.every((group) => group.querySelectorAll('[data-catalog-entry-id]').length <= 6)
    )
  ).toBe(true)

  const productivityPlugins = pluginGroups.filter({
    has: page.getByRole('heading', { name: 'Productivity', exact: true }),
  })
  await plugins.getByRole('button', { name: 'See Project Summaries, Todoist and more' }).click()
  await expect(productivityPlugins.locator('[data-catalog-entry-id]')).toHaveCount(9)
  await productivityPlugins.getByRole('button', { name: 'Show less' }).click()
  await expect(productivityPlugins.locator('[data-catalog-entry-id]')).toHaveCount(6)

  await plugins.getByRole('searchbox', { name: 'Search plugins' }).fill('github')
  await plugins.getByRole('button', { name: /GitHub/ }).click()
  await expect(plugins.getByRole('heading', { name: 'GitHub' })).toBeVisible()
  await expect(plugins.getByText('openai-official', { exact: true })).toBeVisible()
  await expect(plugins.getByText('MCP', { exact: true })).toBeVisible()
  await plugins.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(
    plugins.getByRole('button', { name: 'Authorization pending', exact: true })
  ).toBeVisible()
  expect(installRequests).toEqual([
    {
      canonicalContentDigest: `sha256:${'02'.repeat(32)}`,
      idempotencyKey:
        'marketplace:a6f55d19184dc1c1e0f3ed5765bc0fb1ca49437a32130aee7b6f9610953a9ad6',
      installationInstanceId:
        'marketplace:37f53eb6e39f6ecffb13eba915de46666a9403f31951ab444f3e17131cb57371',
      pluginId: 'plugin:openai-official:github',
      releaseId: `release:${'02'.repeat(32)}`,
      requestedHarness: 'codex',
      workspaceIdentity: { userId: 'user-e2e', workspaceId: workspace.id },
    },
  ])
  // The verified catalog is cached for stale-while-revalidate (the global
  // snapshot plus the per-workspace entry), so the assertion is about
  // what must never be persisted: installations, authorizations, and
  // credentials. Anything else plugin-shaped in storage fails this gate.
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).filter(
        (key) =>
          /plugin/i.test(key) &&
          key !== 'adea:plugin-catalog-cache:v2' &&
          key !== 'adea:plugin-catalog-global:v2'
      )
    )
  ).toEqual([])
  await plugins.getByRole('button', { name: 'Back to plugins' }).click()
  await expect(plugins.getByRole('button', { name: /GitHub/ })).toBeFocused()
  await plugins.getByRole('tab', { name: 'Installed' }).click()
  await expect(plugins.getByText('No plugins added yet')).toBeVisible()
})

test('navigates direct, group, and thread surfaces', async ({ page }) => {
  await page.clock.setFixedTime(snapshotTime)
  await mockWorkspace(page)
  await page.goto('/')
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  await expect(page.getByText('Direct Conversation', { exact: true })).toBeVisible()
  // The conversation shell is visible before the browser opens its sealed message body.
  await expect(
    page.getByText('Private planning with Research Agent.', { exact: true })
  ).toBeVisible()
  await expect(page).toHaveScreenshot('workspace-direct-agent.png', { animations: 'disabled' })

  await page.getByRole('button', { name: 'Launch group', exact: true }).click()
  await expect(
    page.locator('#workspace-main').getByText('Group conversation', { exact: true })
  ).toBeVisible()
  // The group controls load lazily; capture only once the roster and the picker are in place.
  await expect(page.getByRole('navigation', { name: 'People in this conversation' })).toBeVisible()
  await expect(
    page.getByRole('group', { name: 'Agents your next message addresses' })
  ).toBeVisible()
  // The Agent belongs to this workspace, which the mocked workspace list names.
  await expect(
    page
      .getByRole('navigation', { name: 'People in this conversation' })
      .getByRole('listitem', { name: 'Research Agent · Work' })
  ).toBeVisible()
  await expect(
    page
      .getByRole('group', { name: 'Agents your next message addresses' })
      .getByRole('button', { name: 'Research Agent · Work' })
  ).toBeVisible()
  await expect(
    page
      .getByRole('region', { name: 'Address Agents' })
      .getByRole('status')
      .filter({
        hasText: /Agents only answer when addressed[.] Pick them here or type @ and a name[.]$/,
      })
  ).toBeVisible()
  await expect(page).toHaveScreenshot('workspace-group.png', { animations: 'disabled' })

  await openProjectConversation(page, 'Product')
  // The conversation opens at its latest message, and the thread starts on its first one. Where
  // that message sits depends on text metrics: on macOS its Thread control is above the
  // scrollport, so the click scrolls it into view. That is the reader scrolling up, and the
  // transcript then rightly stays where they are, with "Jump to latest" offered. Read back to
  // the first message by hand, open the thread there, and come back down to the latest message,
  // so every platform takes the same path whatever the text measures.
  const transcript = page.locator('[data-conventional-transcript]')
  const threadControl = page.getByRole('button', { name: 'Thread', exact: true }).first()
  // The transcript holds still: offsets unchanged between two polls.
  const transcriptSettles = async () => {
    let previousOffsets = ''
    await expect
      .poll(
        async () => {
          const offsets = await transcript.evaluate(
            (node) => `${node.scrollTop},${node.scrollHeight},${node.clientHeight}`
          )
          const settled = offsets === previousOffsets
          previousOffsets = offsets
          return settled
        },
        { intervals: [100] }
      )
      .toBe(true)
  }
  const distanceFromLatest = () =>
    transcript.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop)
  await transcriptSettles()
  await threadControl.hover()
  await page.mouse.wheel(0, -2000)
  await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBe(0)
  await threadControl.click()
  // The shared thread panel titles itself through the aside's accessible name
  // ("Thread: <label>"); its visible "Thread" caption is a span, not a heading.
  await expect(
    page.getByRole('complementary', { name: 'Thread: Focused discussion' })
  ).toBeVisible()
  await expect(page.getByText('I will add competitor evidence here.')).toBeVisible()
  // The shared thread panel pads its own composer footer, so the composer
  // must not also carry the conversation transcript's 40px outer gutters.
  const threadComposerGutters = await page.evaluate(() => {
    const composer = document.querySelector<HTMLElement>(
      '[data-conventional-thread] form[data-slot="composer-input-box"]'
    )
    if (!composer) return null
    const style = getComputedStyle(composer)
    return { left: style.marginLeft, right: style.marginRight }
  })
  expect(threadComposerGutters).toEqual({ left: '0px', right: '0px' })
  await expect
    .poll(() =>
      page.evaluate(() => ({
        documentScroll: document.documentElement.scrollLeft,
        workspaceScroll: document.querySelector('.conventional-workspace')?.scrollLeft ?? -1,
      }))
    )
    .toEqual({ documentScroll: 0, workspaceScroll: 0 })
  // Opening the panel narrows the transcript and reflows it taller. Scrolling back down to the
  // end re-arms follow, and the transcript stays at its latest message: no "Jump to latest" once
  // it has settled.
  await transcriptSettles()
  await page.mouse.wheel(0, 2000)
  await transcriptSettles()
  expect(await distanceFromLatest()).toBeLessThanOrEqual(1)
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0)
  await expect(page).toHaveScreenshot('workspace-thread.png', { animations: 'disabled' })
  await page.getByRole('button', { name: 'Close thread' }).click()
  // Closing the panel widens the transcript and reflows it shorter; a reader following the end
  // stays at it.
  await expect(page.getByRole('complementary', { name: 'Thread: Focused discussion' })).toHaveCount(
    0
  )
  await expect.poll(distanceFromLatest).toBeLessThanOrEqual(1)
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0)
})

test('restores a channel reading position without rearming transcript follow', async ({ page }) => {
  await mockWorkspace(page)
  await page.route('**/api/v1/workspaces/workspace-e2e/channels/*/messages**', async (route) => {
    const requestUrl = new URL(route.request().url())
    const channelId = requestUrl.pathname.split('/').at(-2)
    if (route.request().method() !== 'GET' || channelId !== 'channel-product') {
      return route.fallback()
    }

    const history = Array.from({ length: 60 }, (_, index) => ({
      ...messages[0],
      bodyText: `Synthetic history row ${index + 1}. ${'Readable transcript content. '.repeat(5)}`,
      channelId,
      createdAt: new Date(Date.UTC(2026, 8, 30, 12, index)).toISOString(),
      id: `scroll-history-${index + 1}`,
      sequence: index + 1,
    }))
    return route.fulfill({
      contentType: 'application/json',
      json: {
        messages: await Promise.all(history.map((message) => served(page, message))),
        nextAfterSequence: null,
      },
    })
  })

  await page.goto('/')
  await openProjectConversation(page, 'Product')
  const transcript = page.locator('[data-conventional-transcript]')
  await expect.poll(() => transcript.evaluate((node) => node.scrollHeight)).toBeGreaterThan(1000)
  await transcript.evaluate((node) => {
    node.scrollTop = 420
    node.dispatchEvent(new Event('scroll'))
  })
  // Rows above the reader are measured as they come into range, and the scroller keeps what the
  // reader sees where it was by adjusting scrollTop (here 420 settles a little lower). The
  // reading position is therefore the settled value, not the number just written: wait for the
  // scrollport to hold still for a few frames, then keep that value.
  const settledTop = await transcript.evaluate(
    (node) =>
      new Promise<number>((resolve) => {
        let last = Number.NaN
        let steady = 0
        const frame = () => {
          const key = node.scrollTop * 1e6 + node.scrollHeight
          steady = key === last ? steady + 1 : 0
          last = key
          if (steady >= 8) resolve(node.scrollTop)
          else requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      })
  )
  const farFromLatest = await transcript.evaluate(
    (node) => node.scrollHeight - node.clientHeight - node.scrollTop
  )
  expect(farFromLatest).toBeGreaterThan(1000)
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible()

  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Research Agent', exact: true })).toBeVisible()
  await openProjectConversation(page, 'Product')

  await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBe(settledTop)
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible()
})

test('opens the Task panel beside the board and restores focus on dismissal', async ({ page }) => {
  await page.clock.setFixedTime(snapshotTime)
  await mockWorkspace(page)
  await page.goto('/?view=agent&app=kanban')
  const taskTrigger = page.getByRole('button', { name: 'Launch planning', exact: true })
  await taskTrigger.click()
  const detail = page.getByRole('dialog', { name: 'Edit task', exact: true })
  await expect(detail.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Launch planning'
  )
  // The panel shares the Appearance panel's shape: header, scrolling body, footer.
  const body = detail.locator('[data-slot="sheet-body"]')
  await expect(body).toHaveCSS('overflow-y', 'auto')
  // Nothing to save until something changes.
  await expect(detail.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  const rootFontSize = await page
    .locator('html')
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize))
  expect(
    await detail.evaluate((element) => Number.parseFloat(getComputedStyle(element).width))
  ).toBeCloseTo(32 * rootFontSize, 1)
  // Docked inside the main view: below the top bar, one equal gap from the top
  // bar, the end edge and the bottom of the window.
  const topBar = await page.getByLabel('ADEA toolbar').boundingBox()
  // Measure the settled panel, not a frame of its slide-in.
  await detail.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished))
  )
  const panelBox = (await detail.boundingBox())!
  const viewport = page.viewportSize()!
  const gap = viewport.width - (panelBox.x + panelBox.width)
  expect(gap).toBeGreaterThan(0)
  expect(panelBox.y - (topBar!.y + topBar!.height)).toBeCloseTo(gap, 0)
  expect(viewport.height - (panelBox.y + panelBox.height)).toBeCloseTo(gap, 0)
  await detail.getByRole('textbox', { name: 'Title', exact: true }).focus()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await expect(page).toHaveScreenshot('workspace-task-detail.png', { animations: 'disabled' })

  await page.setViewportSize({ width: 390, height: 480 })
  expect(
    await detail.evaluate((element) => Number.parseFloat(getComputedStyle(element).width))
  ).toBeCloseTo(390 - 2 * gap, 0)
  await expect
    .poll(() => body.evaluate((element) => element.scrollHeight > element.clientHeight))
    .toBe(true)
  await body.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)

  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(taskTrigger).toBeFocused()

  await page.setViewportSize({ width: 1280, height: 720 })
  await taskTrigger.click()
  const reopenedDetail = page.getByRole('dialog', { name: 'Edit task', exact: true })
  await reopenedDetail.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(reopenedDetail).toHaveCount(0)
  await expect(taskTrigger).toBeFocused()
})

test('creates a Task from a side panel without moving the board', async ({ page }) => {
  await mockWorkspace(page)
  const created: unknown[] = []
  const boardTasks = tasks.map((task) => ({ ...task }))
  const refetch = { released: false, waiting: new Set<() => void>() }
  await page.route('**/api/v1/workspaces/**/tasks', async (route) => {
    if (route.request().method() === 'GET') {
      if (created.length > 0 && !refetch.released)
        await new Promise<void>((resolve) => {
          refetch.waiting.add(resolve)
        })
      return route.fulfill({ contentType: 'application/json', json: boardTasks })
    }
    if (route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as { title: string }
    created.push(body)
    const task = { ...tasks[0]!, id: 'task-new', title: body.title, version: 1 }
    boardTasks.push(task)
    return route.fulfill({
      contentType: 'application/json',
      json: { task },
    })
  })
  await page.goto('/?view=agent&app=kanban')
  // A CSS locator: the open modal panel hides the board from role queries.
  const board = page.locator('[role="region"][aria-label="Task board"]')
  await expect(board).toBeVisible()
  const before = await board.boundingBox()
  await page.getByRole('button', { name: 'New task', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'New task', exact: true })
  await expect(panel).toBeVisible()
  expect(await board.boundingBox()).toEqual(before)
  // Create is offered only once the task has a title.
  const create = panel.getByRole('button', { name: 'Create task', exact: true })
  await expect(create).toBeDisabled()
  await panel.getByRole('textbox', { name: 'Title', exact: true }).fill('   ')
  await expect(create).toBeDisabled()
  await panel.getByRole('textbox', { name: 'Title', exact: true }).fill('Write release notes')
  await expect(create).toBeEnabled()
  try {
    await panel.getByRole('button', { name: 'Create task', exact: true }).click()
    await expect(panel).toHaveCount(0)
    await expect.poll(() => created.length).toBe(1)
    await expect.poll(() => refetch.waiting.size).toBeGreaterThan(0)
    // The server's create result supplies the card even while list reconciliation is held.
    await expect(
      board.getByRole('button', { name: 'Write release notes', exact: true })
    ).toBeVisible()
  } finally {
    refetch.released = true
    for (const release of refetch.waiting) release()
    refetch.waiting.clear()
  }
})

/**
 * A lazily loaded module, as the dev server serves it (its source file) or as the build emits it
 * (its chunk, named for the module with an eight-character hash).
 */
const lazyModule = (name: string) => new RegExp(`/${name}(?:\\.tsx|-[\\w-]{8}\\.js)(?:\\?|$)`)

test('a failed board load offers Retry, which reloads into the board', async ({ page }) => {
  await mockWorkspace(page)
  // The board implementation is its own chunk; fail it until the person retries.
  // A browser keeps a failed module fetch for the life of the page, so Retry
  // reloads the page.
  let failBoard = true
  await page.route(lazyModule('task-board'), (route) =>
    failBoard ? route.abort('failed') : route.fallback()
  )
  await page.goto('/?view=agent&app=kanban')
  const failure = appAlert(page).filter({ hasText: 'Something interrupted the workspace' })
  await expect(failure).toBeVisible()
  await expect(page.getByRole('region', { name: 'Task board', exact: true })).toHaveCount(0)
  failBoard = false
  await failure.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Launch planning', exact: true })).toBeVisible()
  await expect(failure).toHaveCount(0)
})

test('a failed Task panel load reports on the board and a reload recovers', async ({ page }) => {
  await mockWorkspace(page)
  let failPanel = true
  await page.route(lazyModule('task-detail'), (route) =>
    failPanel ? route.abort('failed') : route.fallback()
  )
  await page.goto('/?view=agent&app=kanban')
  const card = page.getByRole('button', { name: 'Launch planning', exact: true })
  await card.click()
  // Told in a toast, so the board keeps its layout.
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Couldn’t load task details. Reload.', { exact: true })
  ).toBeVisible()
  // The board stays usable: no panel opened and nothing is left selected.
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Task board', exact: true })).toBeVisible()
  failPanel = false
  await page.reload()
  await card.click()
  const detail = page.getByRole('dialog', { name: 'Edit task', exact: true })
  await expect(detail.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Launch planning'
  )
})

test('Chat does not fetch the board or the Task panel until Tasks opens', async ({ page }) => {
  await mockWorkspace(page)
  const fetched: string[] = []
  page.on('request', (request) => {
    for (const name of ['task-board', 'task-board-surface', 'task-detail'])
      if (lazyModule(name).test(request.url())) fetched.push(name)
  })
  await page.goto('/?view=agent')
  // The Agent view opens on the Agents list; a conversation brings its composer.
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Message' }).first()).toBeVisible()
  expect(fetched.filter((name) => name !== 'task-board-surface')).toEqual([])
  // Opening the board downloads it, and the panel only when a task opens.
  await page.goto('/?view=agent&app=kanban')
  await expect(page.getByRole('button', { name: 'Launch planning', exact: true })).toBeVisible()
  expect(fetched).toContain('task-board')
  expect(fetched).not.toContain('task-detail')
  await page.getByRole('button', { name: 'Launch planning', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Edit task', exact: true })).toBeVisible()
  expect(fetched).toContain('task-detail')
})

test('switching between Agent view and Kanban keeps both built', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/?view=agent')
  // The Agent view opens on the Agents list; a conversation brings its composer.
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  const rail = page.getByRole('navigation', { name: 'Adea navigation' })
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  const composer = page.getByRole('textbox', { name: 'Message' }).first()
  await expect(composer).toBeVisible()
  await composer.fill('Kept while the board shows')
  // Tag the built nodes: a rebuilt sidebar or transcript would come back untagged.
  await sidebar.evaluate((node) => Object.assign(node, { keptMark: true }))
  await composer.evaluate((node) => Object.assign(node, { keptMark: true }))
  await rail.getByRole('button', { name: 'Kanban', exact: true }).click()
  const board = page.getByRole('region', { name: 'Task board', exact: true })
  await expect(board).toBeVisible()
  // The kept conversation side is out of sight and out of the accessibility tree.
  await expect(sidebar).toHaveCount(0)
  await expect(composer).toBeHidden()
  await board.evaluate((node) => Object.assign(node, { keptMark: true }))
  await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
  await expect(composer).toBeVisible()
  await expect(composer).toHaveValue('Kept while the board shows')
  expect(await sidebar.evaluate((node) => 'keptMark' in node)).toBe(true)
  expect(await composer.evaluate((node) => 'keptMark' in node)).toBe(true)
  await expect(board).toHaveCount(0)
  await rail.getByRole('button', { name: 'Kanban', exact: true }).click()
  await expect(board).toBeVisible()
  expect(await board.evaluate((node) => 'keptMark' in node)).toBe(true)
})

test('Virtual view says why the sim did not start where the map does not cover it', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/?view=virtual')
  const map = page.getByRole('region', { name: 'Workspace map' })
  await expect(map.getByRole('button', { name: 'Hide workspace map' })).toBeVisible()
  const title = page.locator('[data-agent-sim-notice]').getByText('Agent Sim', { exact: false })
  await expect(title.first()).toBeVisible()
  const mapBox = (await map.boundingBox())!
  const titleBox = (await title.first().boundingBox())!
  expect(titleBox.y).toBeGreaterThan(mapBox.y + mapBox.height)
})

test('Virtual view keeps its sidebar, scene and map while another view shows', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/?view=agent')
  // The Agent view opens on the Agents list; a conversation brings its composer.
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  const rail = page.getByRole('navigation', { name: 'Adea navigation' })
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  const scene = page.locator('.workspace-scene-viewport')
  const map = page.getByRole('region', { name: 'Workspace map' })
  await expect(sidebar.getByRole('button', { name: 'Mark all read' })).toBeVisible()
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(scene).toBeVisible()
  await expect(map).toBeVisible()
  await expect(sidebar).toHaveCount(1)
  // Tag the built nodes: a rebuilt sidebar, scene or map would come back untagged.
  for (const node of [sidebar, scene, map])
    await node.evaluate((element) => Object.assign(element, { keptMark: true }))
  await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Message' }).first()).toBeVisible()
  // The kept view's sidebar, scene and map are out of sight and out of the accessibility tree.
  await expect(scene).toHaveCount(1)
  await expect(scene).toBeHidden()
  await expect(map).toHaveCount(0)
  await expect(sidebar).toHaveCount(1)
  expect(await sidebar.evaluate((node) => 'keptMark' in node)).toBe(false)
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(scene).toBeVisible()
  for (const node of [sidebar, scene, map])
    expect(await node.evaluate((element) => 'keptMark' in element)).toBe(true)
})

test('a kept view waits skipped rather than undisplayed, so showing it keeps its styles', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.goto('/?view=agent')
  // The Agent view opens on the Agents list; a conversation brings its composer.
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  const rail = page.getByRole('navigation', { name: 'Adea navigation' })
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(sidebar.getByRole('button', { name: 'Mark all read' })).toBeVisible()
  // content-visibility: hidden keeps a hidden element's computed styles and layout, where
  // display: none or leaving the document throws them away and restyles every row on return.
  const kept = (selector: string) =>
    page.locator(selector).evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return {
          kept: node.hasAttribute('data-kept-hidden'),
          contentVisibility: getComputedStyle(node).contentVisibility,
          displayed: getComputedStyle(node).display !== 'none',
          ariaHidden: node.getAttribute('aria-hidden'),
          hit: Boolean(hit && node.contains(hit)),
        }
      })
    )

  await rail.getByRole('button', { name: 'Kanban', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Task board', exact: true })).toBeVisible()
  const keptSidebar = await kept('.conventional-workspace > [data-conventional-sidebar]')
  expect(keptSidebar).toEqual([
    { kept: true, contentVisibility: 'hidden', displayed: true, ariaHidden: 'true', hit: false },
  ])
  await expect(sidebar).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCount(0)

  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(page.locator('.workspace-scene-viewport')).toBeVisible()
  const views = await kept('.workspace-view-keepalive')
  expect(views.map(({ kept: hidden, contentVisibility }) => [hidden, contentVisibility])).toEqual([
    [true, 'hidden'],
    [false, 'visible'],
  ])
  expect(views[0]?.hit).toBe(false)
  // Only the showing view's sidebar is a landmark.
  await expect(sidebar).toHaveCount(1)

  await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Message' }).first()).toBeVisible()
  expect((await kept('.workspace-view-keepalive')).map(({ kept: hidden }) => hidden)).toEqual([
    false,
    true,
  ])
  expect(
    (await kept('.conventional-workspace > [data-conventional-sidebar]')).map(
      ({ kept: hidden, ariaHidden }) => [hidden, ariaHidden]
    )
  ).toEqual([[false, null]])
  await expect(sidebar.getByRole('button', { name: 'Mark all read' })).toBeVisible()
})

test('a task link opens the lazy board and panel inside Chat while Kanban is off', async ({
  page,
}) => {
  await mockWorkspace(page)
  // Explicitly disable Kanban: the link still opens the board inside Chat.
  await page.goto('/?app=library')
  await page.getByRole('button', { name: 'Disable Kanban', exact: true }).click()
  await page.goto('/?view=agent&task=task-launch')
  const detail = page.getByRole('dialog', { name: 'Edit task', exact: true })
  await expect(detail.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Launch planning'
  )
  await expect(page).not.toHaveURL(/app=kanban/)
  await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(detail).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Task board', exact: true })).toBeVisible()
})

test('edits a Task with first-click selects and closes on Save without reopening', async ({
  page,
}) => {
  await mockWorkspace(page)
  const updates: unknown[] = []
  const boardTasks = tasks.map((task) => ({ ...task }))
  await page.route('**/api/v1/workspaces/**/tasks**', async (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    if (method === 'GET' && url.pathname.endsWith('/tasks'))
      return route.fulfill({ contentType: 'application/json', json: boardTasks })
    if (method !== 'PATCH' || !url.pathname.endsWith('/tasks/task-launch')) return route.fallback()
    updates.push(route.request().postDataJSON())
    const index = boardTasks.findIndex(({ id }) => id === 'task-launch')
    const task = {
      ...boardTasks[index]!,
      priority: 'urgent',
      version: boardTasks[index]!.version + 1,
    }
    boardTasks.splice(index, 1, task)
    return route.fulfill({ contentType: 'application/json', json: { task } })
  })
  await page.goto('/?view=agent&app=kanban')
  const card = page.getByRole('button', { name: 'Launch planning', exact: true })
  await card.click()
  const detail = page.getByRole('dialog', { name: 'Edit task', exact: true })
  const save = detail.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeDisabled()

  // The Type and Priority rows carry the tint their card badge speaks as a
  // leading swatch dot (aria-hidden; the word carries the meaning).
  await detail.getByRole('combobox', { name: 'Type', exact: true }).click()
  const typeListbox = page.getByRole('listbox', { name: 'Type' })
  await expect(typeListbox).toBeVisible()
  const typeSwatch = (name: string) =>
    typeListbox
      .getByRole('option', { name, exact: true })
      .locator('span[aria-hidden="true"]:not([data-slot="select-indicator"])')
  await expect(typeSwatch('Feature')).toHaveClass(/bg-info/)
  await expect(typeSwatch('Bug')).toHaveClass(/bg-destructive/)
  await expect(typeSwatch('Chore')).toHaveClass(/bg-muted-foreground/)
  await typeListbox.getByRole('option', { name: 'Feature', exact: true }).click()

  // The Priority select opens on the first click and stays open.
  await detail.getByRole('combobox', { name: 'Priority', exact: true }).click()
  const listbox = page.getByRole('listbox', { name: 'Priority' })
  await expect(listbox).toBeVisible()
  const prioritySwatch = (name: string) =>
    listbox
      .getByRole('option', { name, exact: true })
      .locator('span[aria-hidden="true"]:not([data-slot="select-indicator"])')
  await expect(prioritySwatch('Urgent')).toHaveClass(/bg-destructive/)
  await expect(prioritySwatch('High')).toHaveClass(/bg-warning/)
  await expect(prioritySwatch('Normal')).toHaveClass(/bg-muted-foreground/)
  await page.waitForTimeout(300)
  await expect(listbox).toBeVisible()
  await listbox.getByRole('option', { name: 'Urgent', exact: true }).click()
  await expect(detail.getByRole('combobox', { name: 'Priority', exact: true })).toContainText(
    'Urgent'
  )
  await expect(detail.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await expect(save).toBeEnabled()

  // Save closes the panel once, for good: count every dialog that mounts after it.
  await page.evaluate(() => {
    const seen = { count: 0 }
    ;(window as unknown as { kanbanDialogMounts: typeof seen }).kanbanDialogMounts = seen
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof HTMLElement && node.querySelector('[role="dialog"]')) seen.count++
    }).observe(document.body, { childList: true, subtree: true })
  })
  await save.click()
  await expect(detail).toHaveCount(0)
  await expect(page.getByLabel('Priority: Urgent')).toBeVisible()
  await expect.poll(() => updates.length).toBe(1)
  await page.waitForTimeout(500)
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { kanbanDialogMounts: { count: number } }).kanbanDialogMounts.count
    )
  ).toBe(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('Task board preserves task data and moves cards with keyboard and drag', async ({
  page,
}, testInfo) => {
  await mockWorkspace(page)
  let boardTasks = tasks.map((task) => ({ ...task }))
  const taskActions: string[] = []
  const nextStateByAction = {
    cancel: 'cancelled',
    complete: 'completed',
    queue: 'queued',
    review: 'in_review',
    start: 'in_progress',
  } as const
  await page.route('**/api/v1/workspaces/**/tasks**', async (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    if (method === 'GET' && url.pathname.endsWith('/tasks'))
      return route.fulfill({ contentType: 'application/json', json: boardTasks })

    const action = url.pathname.split('/').at(-1) ?? ''
    const taskId = url.pathname.split('/').at(-2) ?? ''
    const nextState = nextStateByAction[action as keyof typeof nextStateByAction]
    if (method === 'POST' && nextState) {
      const taskIndex = boardTasks.findIndex((task) => task.id === taskId)
      if (taskIndex < 0) return route.fulfill({ status: 404, json: { error: 'Task not found' } })
      taskActions.push(`${taskId}/${action}`)
      const task = {
        ...boardTasks[taskIndex]!,
        lifecycleState: nextState,
        version: boardTasks[taskIndex]!.version + 1,
      }
      boardTasks.splice(taskIndex, 1, task)
      return route.fulfill({ contentType: 'application/json', json: { task } })
    }
    return route.fallback()
  })

  await page.goto('/?view=agent&app=kanban')
  const board = page.getByRole('region', { name: 'Task board' })
  const planned = board.getByRole('region', { name: 'Planned' })
  const queued = board.getByRole('region', { name: 'Queued' })
  const inProgress = board.getByRole('region', { name: 'In progress' })
  const completed = board.getByRole('region', { name: 'Completed' })
  const taskTrigger = planned.getByRole('button', { name: 'Launch planning', exact: true })

  await expect(taskTrigger).toBeVisible()
  await expect(planned.locator('[data-slot="board-column-count"]')).toHaveText('1')
  await expect(queued.locator('[data-slot="board-column-count"]')).toHaveText('1')
  await expect(planned.getByLabel('Priority: High')).toBeVisible()
  // Empty lanes fold to a sideways label; lanes holding cards stay open.
  await expect(inProgress).toHaveAttribute('data-collapsed', '')
  await expect(planned).not.toHaveAttribute('data-collapsed', '')
  await expect(planned.getByText('Prepare the launch brief and confirm audience.')).toBeVisible()
  await expect(planned.getByText('Research Agent')).toBeVisible()
  await expect(planned.getByText('Product', { exact: true })).toBeVisible()
  await expect(queued.getByRole('button', { name: 'Review launch', exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('task-board.png'), animations: 'disabled' })

  await taskTrigger.focus()
  await page.keyboard.press('Control+ArrowRight')
  await expect(queued.getByRole('button', { name: 'Launch planning', exact: true })).toBeVisible()
  await expect(planned.locator('[data-slot="board-column-count"]')).toHaveText('0')
  await expect(queued.locator('[data-slot="board-column-count"]')).toHaveText('2')
  await expect.poll(() => taskActions).toContain('task-launch/queue')
  const queuedCard = queued
    .getByRole('button', { name: 'Launch planning', exact: true })
    .locator('xpath=ancestor::article[@aria-roledescription="Draggable card"]')
  await expect(queuedCard).toBeFocused()
  await queuedCard.dragTo(planned)
  await expect(planned.locator('[data-slot="board-column-count"]')).toHaveText('0')
  await expect(queued.locator('[data-slot="board-column-count"]')).toHaveText('2')
  await expect.poll(() => taskActions).toEqual(['task-launch/queue'])

  await queuedCard.focus()
  await page.keyboard.press('Control+ArrowRight')
  await expect(
    inProgress.getByRole('button', { name: 'Launch planning', exact: true })
  ).toBeVisible()
  await expect(queued.locator('[data-slot="board-column-count"]')).toHaveText('1')
  await expect(inProgress.locator('[data-slot="board-column-count"]')).toHaveText('1')
  await expect.poll(() => taskActions).toContain('task-launch/start')

  const inReview = board.getByRole('region', { name: 'In review' })
  const launchCard = inProgress
    .getByRole('button', { name: 'Launch planning', exact: true })
    .locator('xpath=ancestor::article[@aria-roledescription="Draggable card"]')
  await inReview.scrollIntoViewIfNeeded()
  await launchCard.dragTo(inReview)
  await expect(inReview.getByRole('button', { name: 'Launch planning', exact: true })).toBeVisible()
  await expect(inProgress.locator('[data-slot="board-column-count"]')).toHaveText('0')
  await expect(inReview.locator('[data-slot="board-column-count"]')).toHaveText('1')
  await expect.poll(() => taskActions).toContain('task-launch/review')
  const inReviewCard = inReview
    .getByRole('button', { name: 'Launch planning', exact: true })
    .locator('xpath=ancestor::article[@aria-roledescription="Draggable card"]')
  await expect(inReviewCard).toBeFocused()
  await page.keyboard.press('Control+ArrowRight')
  await expect(
    completed.getByRole('button', { name: 'Launch planning', exact: true })
  ).toBeVisible()
  await expect(inReview.locator('[data-slot="board-column-count"]')).toHaveText('0')
  await expect(completed.locator('[data-slot="board-column-count"]')).toHaveText('1')
  await expect.poll(() => taskActions).toContain('task-launch/complete')
  const completedCard = completed
    .getByRole('button', { name: 'Launch planning', exact: true })
    .locator('xpath=ancestor::article[@aria-roledescription="Draggable card"]')
  await expect(completedCard).toBeFocused()
})

test('supports narrow navigation, keyboard search, and dark mode', async ({ page }) => {
  await page.clock.setFixedTime(snapshotTime)
  await page.setViewportSize({ width: 390, height: 844 })
  await mockWorkspace(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Expand contextual sidebar' })).toBeVisible()
  await page.getByRole('button', { name: 'Expand contextual sidebar' }).click()
  const navigation = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(navigation).toBeVisible()
  // The modal sheet marks the frame aria-hidden, so the toolbar toggle is
  // unreachable for role queries; match it through the DOM instead. The DOM
  // query must be scoped: the default trailing toggle also carries the
  // contextual-sidebar label while its group is display:none below 48rem.
  await expect(
    page
      .locator('[data-slot="shell-top-bar-leading"]')
      .locator('[aria-label="Collapse contextual sidebar"]')
  ).toHaveAttribute('aria-expanded', 'true')
  await expect(navigation.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(navigation.getByRole('region', { name: 'Conversations' })).toBeVisible()
  // Capture the navigation sheet itself; the obscured workspace can finish loading underneath it.
  await expect(page.getByRole('dialog')).toHaveScreenshot('workspace-narrow-light.png', {
    animations: 'disabled',
  })
  // The published sheet owns the close chrome next to the navigation aside.
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
  const contextualToggle = page.getByRole('button', { name: 'Expand contextual sidebar' })
  // Finish the sheet's close/focus-restoration transition before opening the
  // next overlay, so Search captures a persistent opener rather than its
  // departing close button.
  await expect(navigation).not.toBeVisible()
  await expect(contextualToggle).toBeFocused()

  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog', { name: 'Search workspace' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Search workspace' })).not.toBeVisible()
  await expect(contextualToggle).toBeFocused()
  const workspaceMain = page.locator('#workspace-main')
  await workspaceMain.focus()
  await expect(workspaceMain).toBeFocused()
  // Dismissing the sheet mounts the collapsed toggle under the parked pointer;
  // move to the empty page corner before capturing the settled dark workspace.
  await page.mouse.move(0, 0)
  await expect(page.getByRole('tooltip')).toHaveCount(0)

  await switchTheme(page, 'dark')
  await expect(page).toHaveScreenshot('workspace-narrow-dark.png', { animations: 'disabled' })
})

test('keeps contextual section actions visible on touch devices', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  })

  try {
    const page = await context.newPage()
    await mockWorkspace(page)
    await page.goto('/')
    await page.getByRole('button', { name: 'Expand contextual sidebar' }).click()

    const navigation = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(navigation.getByRole('button', { name: 'New conversation' })).toBeVisible()
  } finally {
    await context.close()
  }
})

test('operates unread actions and deep-linked search entirely by keyboard', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/')
  // Which conversation opens first depends on what loads first; open the project explicitly.
  await openProjectConversation(page, 'Product')

  await page.keyboard.press('Control+k')
  const globalSearch = page.getByRole('dialog', { name: 'Search workspace' })
  const searchInput = globalSearch.getByRole('combobox', { name: 'Search workspace' })
  const results = globalSearch.getByRole('listbox', { name: 'Search results' })
  const options = results.getByRole('option')
  await expect(searchInput).toBeFocused()
  await expect(options).toHaveCount(13)

  const supportPrefetch = page.waitForRequest((request) =>
    request.url().includes('/channels/channel-support/messages')
  )
  await searchInput.press('ArrowDown')
  await searchInput.press('ArrowDown')
  await searchInput.press('ArrowDown')
  const supportChannel = globalSearch.getByRole('option', {
    name: /Support Project conversation/,
  })
  await expect(supportChannel).toHaveAttribute('aria-selected', 'true')
  expect(await searchInput.getAttribute('aria-controls')).toBe(await results.getAttribute('id'))
  expect(await searchInput.getAttribute('aria-activedescendant')).toBe(
    await supportChannel.getAttribute('id')
  )
  await supportPrefetch

  await searchInput.fill('launch-brief')
  await expect(globalSearch.getByRole('option', { name: /launch-brief\.md/ })).toBeVisible()
  await expect(searchInput).toBeFocused()
  await expect(globalSearch.getByRole('option', { name: /launch-brief\.md/ })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'launch-brief.md' })).toBeVisible()
  await page.keyboard.press('Escape')

  await page.keyboard.press('Control+f')
  const conversationSearch = page.getByRole('dialog', { name: 'Search this conversation' })
  await conversationSearch
    .getByRole('combobox', { name: 'Search this conversation' })
    .fill('durable')
  await expect(conversationSearch.getByRole('option', { name: /durable workspace/ })).toBeVisible()
  await page.keyboard.press('Enter')
  // The jumped-to Message sits in a band drawn with design tokens, and is
  // programmatically focusable.
  const jumpedTo = page.locator('[data-message-id="message-root"]')
  await expect(page.locator('[data-highlighted]', { has: jumpedTo })).toHaveClass(
    /bg-primary-subtle/
  )
  await expect(jumpedTo).toHaveAttribute('tabindex', '-1')

  const unreadRequest = page.waitForRequest((request) =>
    request.url().includes('/read-state/channels/channel-product')
  )
  await page.keyboard.press(await markUnread(page))
  expect((await unreadRequest).postDataJSON()).toEqual({ action: 'unread' })
})

test('mark shortcuts say so when the server refuses them', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await mockWorkspace(page)
  await page.route('**/api/v1/workspaces/workspace-e2e/read-state**', (route) =>
    route.request().method() === 'GET'
      ? route.fallback()
      : route.fulfill({
          contentType: 'application/json',
          json: { error: 'temporary failure' },
          status: 503,
        })
  )
  await page.route('**/api/v1/workspaces/workspace-e2e/read-state/**', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: { error: 'temporary failure' },
      status: 503,
    })
  )
  await page.goto('/')
  await openProjectConversation(page, 'Product')
  const notices = page.getByRole('region', { name: /^Notifications/ })
  // Opening the conversation marks it read on its own; that refusal is not the person's business.
  await expect(page.locator('[data-message-id="message-root"]')).toBeVisible()
  await expect(notices.getByText(/could not be marked/)).toHaveCount(0)
  await page.keyboard.press(await markUnread(page))
  await expect(
    notices.getByText('The conversation could not be marked unread.', { exact: true })
  ).toBeVisible()
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: 'Search workspace' })
  await search.getByRole('combobox', { name: 'Search workspace' }).fill('mark all')
  await search.getByRole('option', { name: /Mark all/i }).click()
  await expect(
    notices.getByText('Unread conversations could not be marked as read.', { exact: true })
  ).toBeVisible()
  expect(errors).toEqual([])
})

test('the same search hit can be opened again after scrolling away', async ({ page }) => {
  await mockWorkspace(page)
  await page.route('**/api/v1/workspaces/workspace-e2e/channels/*/messages**', async (route) => {
    const channelId = new URL(route.request().url()).pathname.split('/').at(-2)
    if (route.request().method() !== 'GET' || channelId !== 'channel-product')
      return route.fallback()
    const history = Array.from({ length: 60 }, (_, index) => ({
      ...messages[0],
      bodyText: `${index === 9 ? 'The needle.' : `Row ${index + 1}.`} ${'Readable content. '.repeat(8)}`,
      channelId,
      id: `scroll-history-${index + 1}`,
      sequence: index + 1,
    }))
    return route.fulfill({
      contentType: 'application/json',
      json: {
        messages: await Promise.all(history.map((message) => served(page, message))),
        nextAfterSequence: null,
      },
    })
  })
  await page.goto('/')
  await openProjectConversation(page, 'Product')
  await expect(page.locator('[data-message-id="scroll-history-60"]')).toBeInViewport()
  const hit = page.locator('[data-message-id="scroll-history-10"]')
  const openHit = async () => {
    await page.keyboard.press('Control+f')
    const search = page.getByRole('dialog', { name: 'Search this conversation' })
    await search.getByRole('combobox', { name: 'Search this conversation' }).fill('needle')
    await search.getByRole('option', { name: /needle/ }).click()
  }
  await openHit()
  await expect(hit).toBeInViewport()
  await page.getByRole('button', { name: 'Jump to latest' }).click()
  await expect(hit).not.toBeInViewport()
  await openHit()
  await expect(hit).toBeInViewport()
})

test('shared sidebar reports failed mark-all-read actions and preserves Virtual status', async ({
  page,
}) => {
  await mockWorkspace(page)
  let refusedMarks = 0
  await page.route('**/api/v1/workspaces/workspace-e2e/read-state', async (route) => {
    if (route.request().method() === 'POST') {
      refusedMarks += 1
      await route.fulfill({
        contentType: 'application/json',
        json: { error: 'temporary failure' },
        status: 503,
      })
      return
    }
    await route.fallback()
  })
  await page.goto('/?view=agent')

  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(sidebar.getByRole('button', { name: 'Mark all read' })).toBeEnabled()
  // The failure is told in a toast, not a bar inside the sidebar, so the sidebar keeps its layout.
  const failed = page
    .getByRole('region', { name: /^Notifications/ })
    .getByText('Unread conversations could not be marked as read.', { exact: true })
  await sidebar.getByRole('button', { name: 'Mark all read' }).click()
  await expect(failed).toBeVisible()
  await expect(sidebar.getByRole('alert')).toHaveCount(0)

  const toolbar = page.getByLabel('ADEA toolbar')
  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'Virtual view', exact: true })
    .click()
  const virtualSidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(virtualSidebar.getByRole('button', { name: 'Mark all read' })).toBeEnabled()
  await virtualSidebar.getByRole('button', { name: 'Mark all read' }).click()
  await expect.poll(() => refusedMarks).toBe(2)
  // One toast for the subject: a repeated failure replaces it rather than stacking a copy.
  await expect(failed).toHaveCount(1)
  await toolbar.getByRole('button', { name: 'Collapse contextual sidebar' }).click()
  await expect(virtualSidebar).toBeHidden()
  const viewportWidth = await page
    .locator('.workspace-scene-viewport')
    .evaluate((element) => element.getBoundingClientRect().width)
  const shellWidth = await page
    .locator('.workspace-shell--contextual')
    .evaluate((element) => element.getBoundingClientRect().width)
  expect(viewportWidth).toBeGreaterThanOrEqual(shellWidth - 1)
  await toolbar.getByRole('button', { name: 'Expand contextual sidebar' }).click()
  await expect(virtualSidebar).toBeVisible()
  await expect(virtualSidebar.getByRole('button', { name: 'Mark all read' })).toBeEnabled()
})

test('workspace search keeps duplicate destination labels tied to their domain identity', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.goto('/')
  // Control+k pressed during the first paint lands before the workspace
  // installs its shortcut listener, so anchor on loaded chrome first.
  await openProjectConversation(page, 'Product')
  await page.keyboard.press('Control+k')

  const dialog = page.getByRole('dialog', { name: 'Search workspace' })
  const input = dialog.getByRole('combobox', { name: 'Search workspace' })
  const results = dialog.getByRole('listbox', { name: 'Search results' })
  const project = results.getByRole('option', { name: 'Support Project', exact: true })
  const channel = results.getByRole('option', { name: 'Support Project conversation', exact: true })
  await expect(results.getByRole('option')).toHaveCount(13)

  const channelPrefetch = page.waitForRequest((request) =>
    request.url().includes('/channels/channel-support/messages')
  )
  await channel.hover()
  await channelPrefetch
  await expect(channel).toHaveAttribute('aria-selected', 'true')
  await expect(project).toHaveAttribute('aria-selected', 'false')
  // The result label's emphasis draws the dialog's real foreground token;
  // an undefined custom property would silently fall back to inheritance.
  const emphasisPaint = await page.evaluate(() => {
    const searchField = document.querySelector<HTMLInputElement>(
      'input[placeholder="Find a Project, conversation, Agent, or Task"]'
    )
    const option = searchField
      ?.closest('[role="dialog"]')
      ?.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]')
    const emphasis = option?.querySelector('strong')
    if (!emphasis) return null
    // The dialog portals outside the workspace frame; the --cw-* aliases
    // resolve at :root (#1115), so read the token where the emphasis sits.
    return {
      emphasis: getComputedStyle(emphasis).color,
      text: getComputedStyle(emphasis).getPropertyValue('--cw-text').trim(),
    }
  })
  expect(parseColor(emphasisPaint!.emphasis)).toEqual(parseColor(emphasisPaint!.text))
  expect(await input.getAttribute('aria-activedescendant')).toBe(await channel.getAttribute('id'))
})

test('global rail opens workspace search from Virtual and Dev', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/?view=virtual')
  await expect(workspaceNav(page)).toBeVisible({ timeout: 20_000 })

  const searchDialog = page.getByRole('dialog', { name: 'Search workspace' })
  await page.keyboard.press('Control+k')
  await expect(searchDialog).toBeVisible({ timeout: 20_000 })
  // The palette opens over the current view; only a result that lives in Agent view brings it
  // forward.
  await expect(page).toHaveURL(/view=virtual/)
  await page.keyboard.press('Escape')
  await expect(searchDialog).toBeHidden()

  await page.goto('/?view=dev&devE2e=preserved')
  await expect(page.getByRole('button', { name: 'Dev view', exact: true })).toBeVisible({
    timeout: 20_000,
  })
  await page.keyboard.press('Control+k')
  await expect(searchDialog).toBeVisible({ timeout: 20_000 })
  await expect(page).toHaveURL(/view=dev/)
})

test('retains drafts across navigation and reloads at supported breakpoints', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/')
  await openProjectConversation(page, 'Product')
  const draft = 'Evidence to preserve while I check another conversation.'
  await page.getByRole('textbox', { name: 'Message' }).fill(draft)
  await page.getByRole('button', { name: 'Research Agent', exact: true }).click()
  await openProjectConversation(page, 'Product')
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(draft)
  await page.reload()
  // A reload opens on the Agents list (7020781e3); the draft waits in the project conversation.
  await openProjectConversation(page, 'Product')
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(draft)

  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(page.locator('.conventional-workspace')).toBeVisible()
    const viewport = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    }))
    expect(viewport.documentWidth).toBe(viewport.viewportWidth)
  }
})

test('the live appearance popover previews the visible workspace at wide and narrow widths', async ({
  page,
}) => {
  await page.clock.setFixedTime(snapshotTime)
  await mockWorkspace(page)
  const popup = page.getByRole('dialog', { name: 'Appearance', exact: true })
  const appearanceControl = page.getByRole('button', { name: 'Appearance settings', exact: true })
  // The control lazy-loads the appearance panel, and the cold-server flake can
  // strike at any point of that import: the SSR shell renders the same button
  // enabled (a click there lands on no listener), and a dev-server reload
  // drops a hydrated page back to the shell. Drive the open as a self-healing
  // loop — re-navigate to a hydrated workspace whenever the shell regressed,
  // then open through the trigger's own state.
  await expect(async () => {
    const hydrated = await page
      .getByRole('complementary', { name: 'Workspace navigation' })
      .isVisible()
      .catch(() => false)
    if (!hydrated) {
      await page.goto('/?view=agent&scene=work', { timeout: 30_000 })
    }
    await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible({
      timeout: 30_000,
    })
    await expect(appearanceControl).toBeEnabled({ timeout: 30_000 })
    // Gate on the trigger's own state: isVisible lags the portal mount on a
    // loaded machine, and a blind re-click would toggle the popover closed.
    if ((await appearanceControl.getAttribute('aria-expanded')) !== 'true') {
      await appearanceControl.click()
    }
    await expect(popup).toBeVisible()
  }).toPass({ timeout: 120_000 })
  const modes = popup.getByRole('radiogroup', { name: 'Appearance mode' })
  // The editor's sheet body is the scroll container, and pointer or focus
  // work during the open loop can leave it scrolled; a taller option list
  // scrolls farther, so each capture pins the scroll to the top first to
  // stay deterministic.
  const settleSheet = async () => {
    await popup
      .locator('div.overflow-y-auto')
      .first()
      .evaluate((node) => {
        node.scrollTop = 0
      })
    await page.waitForTimeout(150)
  }
  await modes.getByText('Light', { exact: true }).click()
  await settleSheet()
  await expect(page).toHaveScreenshot('workspace-appearance-popover-light.png', {
    animations: 'disabled',
  })
  await modes.getByText('Dark', { exact: true }).click()
  await settleSheet()
  await expect(page).toHaveScreenshot('workspace-appearance-popover-dark.png', {
    animations: 'disabled',
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await settleSheet()
  await expect(page).toHaveScreenshot('workspace-appearance-popover-narrow.png', {
    animations: 'disabled',
  })
})

// The two-toned overlay bands (packages/ui/src/styles/theme.css) paint --muted
// on the published sheet header/footer and the settings dialog header. The
// pixel lanes cannot gate them: the band's contrast against the panel surface
// sits far below toHaveScreenshot's perceptual threshold, and a dev-server
// cold start can transiently serve a page whose stylesheet predates the route
// CSS assembly (the 2026-10-06 linux-lane divergence). This gate therefore
// asserts the computed paint directly, so a selector drift, a cascade demotion
// below the published utilities, or an incompletely assembled stylesheet fails
// loudly instead of silently baking a flat render into the baselines.
test('overlay bands paint the muted rung on sheets and the settings dialog', async ({ page }) => {
  await mockWorkspace(page)
  const probeSheetBands = () =>
    page.evaluate(() => {
      const header = document.querySelector("[data-slot='sheet-header']")
      const footer = document.querySelector("[data-slot='sheet-footer']")
      const body = document.querySelector("[data-slot='sheet-body']")
      return {
        mutedToken: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(),
        sheetHeader: header ? getComputedStyle(header).backgroundColor : null,
        sheetFooter: footer ? getComputedStyle(footer).backgroundColor : null,
        sheetBody: body ? getComputedStyle(body).backgroundColor : null,
      }
    })

  // The appearance sheet carries all three published sheet parts.
  const popup = page.getByRole('dialog', { name: 'Appearance', exact: true })
  const appearanceControl = page.getByRole('button', { name: 'Appearance settings', exact: true })
  await expect(async () => {
    const hydrated = await page
      .getByRole('complementary', { name: 'Workspace navigation' })
      .isVisible()
      .catch(() => false)
    if (!hydrated) {
      await page.goto('/?view=agent&scene=work', { timeout: 30_000 })
    }
    await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible({
      timeout: 30_000,
    })
    await expect(appearanceControl).toBeEnabled({ timeout: 30_000 })
    if ((await appearanceControl.getAttribute('aria-expanded')) !== 'true') {
      await appearanceControl.click()
    }
    await expect(popup).toBeVisible()
  }).toPass({ timeout: 120_000 })
  const modes = popup.getByRole('radiogroup', { name: 'Appearance mode' })
  await modes.getByText('Light', { exact: true }).click()
  const sheet = await probeSheetBands()
  const muted = parseColor(sheet.mutedToken)
  expect(muted.length).toBe(3)
  expect(parseColor(sheet.sheetHeader!)).toEqual(muted)
  expect(parseColor(sheet.sheetFooter!)).toEqual(muted)
  expect(parseColor(sheet.sheetBody!)).not.toEqual(muted)

  // The settings dialog's band is the published ModalDialog settings header,
  // so it is probed on its own surface.
  await page.goto('/#settings/privacy-data')
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible()
  const dialogBands = await settings.evaluate((dialog) => {
    const header = dialog?.querySelector("[data-slot='dialog-header']")
    return {
      mutedToken: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(),
      header: header ? getComputedStyle(header).backgroundColor : null,
      panel: dialog ? getComputedStyle(dialog).backgroundColor : null,
    }
  })
  const dialogMuted = parseColor(dialogBands.mutedToken)
  expect(dialogMuted.length).toBe(3)
  expect(parseColor(dialogBands.header!)).toEqual(dialogMuted)
  expect(parseColor(dialogBands.header!)).not.toEqual(parseColor(dialogBands.panel!))
})

test('deep-links settings and customizes an Agent without fabricating runtime status', async ({
  page,
}, testInfo) => {
  await page.clock.setFixedTime(snapshotTime)
  await mockWorkspace(page)
  const profileId = 'prf_01JABCDEF0123456789ABCDEFG'
  await page.route('**/api/v1/workspaces/*/agents', (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      json: [
        {
          ...agents[0],
          profile: {
            ...agents[0]!.profile,
            id: profileId,
            version: 'pfv_01JABCDEF0123456789ABCDEFG',
            revision: 0,
          },
        },
        ...agents.slice(1),
      ],
    })
  })
  await page.goto('/#settings/privacy-data')
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible()
  // The framework dialog names each section's panel by its tab; the panel has no heading of its own.
  await expect(settings.getByRole('tabpanel', { name: 'Privacy & data' })).toBeVisible()
  await expect(settings.getByText('Unavailable in this app or on this computer.')).toBeVisible()

  await settings.getByRole('tab', { name: 'Input & notifications' }).click()
  await expect(settings.getByRole('button', { name: 'Check microphone' })).toHaveCount(0)
  const mentionSwitch = settings.getByRole('switch', { name: 'Approval needed' })
  const mentionSwitchControl = mentionSwitch.locator('xpath=following-sibling::*[1]')
  await mentionSwitchControl.click()
  await expect(mentionSwitch).not.toBeChecked()
  await mentionSwitch.press('Space')
  await expect(mentionSwitch).toBeChecked()
  await mentionSwitch.press('Space')
  await expect(mentionSwitch).not.toBeChecked()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem('adea:workspace-preferences:v1')
        return raw ? JSON.parse(raw).notifyApprovals : undefined
      })
    )
    .toBe(false)
  await page.reload()
  const reloadedSettings = page.getByRole('dialog', { name: 'Settings' })
  await expect(reloadedSettings).toBeVisible()
  await expect(reloadedSettings.getByRole('switch', { name: 'Approval needed' })).not.toBeChecked()
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await expect(page).toHaveScreenshot('workspace-settings-light.png', { animations: 'disabled' })
  await switchTheme(page, 'dark')
  await expect(page).toHaveScreenshot('workspace-settings-dark.png', { animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  // Crossing below 48rem swaps the rail for one dropdown per group; that path must not
  // dismiss the dialog the test is capturing.
  await expect(reloadedSettings).toBeVisible()
  await expect(page).toHaveScreenshot('workspace-settings-narrow.png', { animations: 'disabled' })
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth === window.innerWidth)
  ).toBe(true)
  await page.setViewportSize({ width: 1280, height: 720 })
  await switchTheme(page, 'light')

  await settings.getByRole('tab', { name: 'Agents' }).focus()
  await page.keyboard.press('End')
  // Archived sessions closes the list, so it owns the End edge.
  await expect(settings.getByRole('tab', { name: 'Archived sessions' })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(settings.getByRole('tab', { name: 'Account & app' })).toBeFocused()
  await settings.getByRole('tab', { name: 'Agents' }).click()
  await settings.getByRole('button', { name: 'Customize Agents' }).click()

  const configured = page.getByText('Ready', { exact: true }).first()
  await expect(configured).toBeVisible()
  await expect(page.getByText('Runtime unknown', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Activity unknown', { exact: true })).toHaveCount(0)
  expect((await page.getByRole('article').allTextContents()).join(' ')).not.toMatch(
    /online|working/i
  )

  await page
    .getByRole('button', { name: /^Customize (?!Agents)/ })
    .first()
    .click()
  const form = page.locator('form.conventional-agent-customization')
  // The controls keep the normal weight, and the native select fills its grid
  // column so its chevron sits at the select's edge instead of the column's end.
  const fieldPaint = await form.evaluate((formElement) => {
    const input = formElement.querySelector<HTMLInputElement>('input[name="name"]')
    const select = formElement.querySelector<HTMLSelectElement>('select[name="projectId"]')
    const selectWrapper = select?.parentElement
    if (!input || !select || !selectWrapper) return null
    return {
      inputWeight: getComputedStyle(input).fontWeight,
      selectWidth: getComputedStyle(select).width,
      wrapperWidth: getComputedStyle(selectWrapper).width,
    }
  })
  expect(fieldPaint).not.toBeNull()
  expect(fieldPaint!.inputWeight).toBe('400')
  expect(fieldPaint!.selectWidth).toBe(fieldPaint!.wrapperWidth)
  await form.getByLabel('Name').fill('Research Lead')
  await form.getByLabel('Role or persona').fill('Market evidence and customer research')
  await form.getByLabel('Project').selectOption('project-support')
  await form.getByRole('combobox', { name: 'Profile' }).click()
  await page.getByRole('option', { name: /^Octy/ }).click()
  const presentation = page.waitForRequest((request) => request.url().endsWith('/presentation'))
  const project = page.waitForRequest((request) => request.url().endsWith('/project'))
  const profile = page.waitForRequest((request) => request.url().endsWith('/profile'))
  await form.getByRole('button', { name: 'Save changes' }).click()
  expect((await presentation).postDataJSON()).toMatchObject({
    expectedRevision: 0,
    name: 'Research Lead',
  })
  // The placement edit chains the revision the presentation response returned.
  expect((await project).postDataJSON()).toEqual({
    expectedRevision: 1,
    projectId: 'project-support',
  })
  expect((await profile).postDataJSON()).toMatchObject({
    profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
    profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    expectedRevision: 0,
  })

  // The saved dialog closes after its last request resolves.
  await expect(form).toBeHidden()
  await page
    .getByRole('button', { name: /^Customize (?!Agents)/ })
    .first()
    .click()
  await expect(page.getByRole('dialog', { name: /^Customize / })).toBeVisible()
  await page.getByRole('button', { name: 'Archive Agent' }).click()
  await expect(page.getByRole('alertdialog', { name: 'Archive Research Agent' })).toBeVisible()
  // The confirmation focuses its first choice, and the focus ring is a rendering detail no
  // reader needs in the baseline; the other settings captures blur it the same way. One frame
  // lets Kobalte's focus scope settle first, so the blur lands after it rather than before.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          ;(document.activeElement as HTMLElement | null)?.blur()
          resolve()
        })
      )
  )
  // Nothing in the customization panel may overflow it sideways: a horizontal scrollport lets
  // a focus change scroll the form, which shifts every control in the capture.
  await expect
    .poll(() =>
      page
        .getByRole('dialog', { name: 'Customize Research Agent' })
        .evaluate((panel) => panel.scrollWidth - panel.clientWidth)
    )
    .toBe(0)
  await expect(page).toHaveScreenshot('workspace-agent-customization.png', {
    animations: 'disabled',
  })
  await page
    .getByRole('alertdialog', { name: 'Archive Research Agent' })
    .getByRole('button', { name: 'Cancel' })
    .click()
  // The dialog returns focus to its trigger when it closes. Wait for that, or a slow
  // machine presses Tab below and then has focus pulled back to "Archive Agent".
  await expect(page.getByRole('alertdialog', { name: 'Archive Research Agent' })).toBeHidden()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const mode of ['light', 'dark']) {
    await page.evaluate((theme) => {
      document.documentElement.classList.remove('light', 'dark')
      document.documentElement.classList.add(theme)
    }, mode)
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      const version = form.getByRole('combobox', { name: 'Profile' })
      await version.focus()
      await page.keyboard.press('Tab')
      await expect(form.getByRole('button', { name: 'New profile' })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(form.getByRole('button', { name: 'Save changes' })).toBeFocused()
      const bounds = await version.boundingBox()
      expect(bounds).not.toBeNull()
      expect(bounds!.x).toBeGreaterThanOrEqual(0)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
      ).toBe(true)
      await page.screenshot({ path: testInfo.outputPath(`agent-profile-${mode}-${width}.png`) })
      if (width === 320) {
        await version.scrollIntoViewIfNeeded()
        await page.screenshot({ path: testInfo.outputPath(`agent-profile-${mode}-320-fields.png`) })
      }
    }
  }
  // The production client surfaces the opening-revision conflict, with no provider text.
  await page.route('**/agents/agent-research/profile', (route) =>
    route.fulfill({
      status: 409,
      contentType: 'application/json',
      json: { code: 'AGENT_PROFILE_CONFLICT', message: 'private-provider-canary' },
    })
  )
  await form.getByRole('combobox', { name: 'Profile' }).click()
  await page.getByRole('option', { name: /^Octy/ }).click()
  await form.getByRole('button', { name: 'Save changes' }).click()
  // The refusal is a toast, so the form keeps its place.
  const toasts = page.getByRole('region', { name: 'Notifications' })
  await expect(toasts).toContainText('review the current version')
  await expect(toasts).not.toContainText('private-provider-canary')
  await expect(form).not.toContainText('private-provider-canary')
})

test('Agent profile remediation preserves the exact pin across blocked states and catalog outages', async ({
  page,
}, testInfo) => {
  await mockWorkspace(page)
  const states = [
    'deprecated',
    'revoked',
    'missing',
    'incompatible',
    'unapproved',
    'unavailable',
  ] as const
  const profileId = 'prf_01JABCDEF0123456789ABCDEFG'
  const profileVersion = 'pfv_01JABCDEF0123456789ABCDEFG'
  await page.route('**/api/v1/workspaces/*/agents', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: states.map((state) => ({
        ...agents[0],
        id: `agent-${state}`,
        name: `${state} Agent`,
        profile: {
          id: profileId,
          version: profileVersion,
          revision: 7,
          state,
          checkedAt: timestamp,
        },
      })),
    })
  )
  await page.goto('/#settings/agents')
  await page
    .getByRole('dialog', { name: 'Settings' })
    .getByRole('button', { name: 'Customize Agents' })
    .click()
  for (const state of states) {
    const card = page
      .getByRole('article')
      .filter({ has: page.getByRole('heading', { name: `${state} Agent`, exact: true }) })
    // The card shows no profile line; the blocked state is its warning chip, and the exact pin
    // stays on the customization form (checked below).
    await expect(card).not.toContainText('Ready')
    await expect(card.locator('[data-slot="status-chip"][title]')).toHaveAttribute(
      'title',
      state === 'unavailable' ? /selected version is unchanged/ : /Customize/
    )
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.classList.remove('light', 'dark')
      document.documentElement.classList.add(value)
    }, theme)
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
      ).toBe(true)
      await page.screenshot({
        path: testInfo.outputPath(`profile-remediation-${theme}-${width}.png`),
      })
    }
  }
  const revoked = page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: 'revoked Agent', exact: true }) })
  await revoked.getByRole('button', { name: 'Customize revoked Agent' }).focus()
  await page.keyboard.press('Enter')
  const form = page.locator('form.conventional-agent-customization')
  // The blocked pin stays selected as the current profile; nothing re-pins it on open.
  await expect(form.getByRole('combobox', { name: 'Profile' })).toContainText('Current profile')
  await expect(form.locator('input[name="profile"]')).toHaveValue(`${profileId}|${profileVersion}`)
})

test('the settings dialog survives re-selecting its active tab and keeps its dismissal contract', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  await mockWorkspace(page)
  await page.goto('/#settings/account')
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible()

  // Re-clicking the already-selected trigger must keep the dialog open (#601):
  // re-writing the current `#settings/…` hash re-resolved the route, whose
  // server-only entry loader then ran on the client, crashed the route, and
  // unmounted the whole workspace behind the error surface.
  await settings.getByRole('tab', { name: 'Account & app' }).click()
  await expect(settings).toBeVisible()
  await expect(settings.getByRole('tab', { name: 'Account & app' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(page.locator('.conventional-workspace')).toBeVisible()
  await expect(page).toHaveURL(/#settings\/account$/)

  // Escape dismisses per the dialog convention and leaves no inert background.
  await page.keyboard.press('Escape')
  await expect(settings).not.toBeVisible()
  await expect(page.locator('.conventional-workspace')).toBeVisible()
  expect(await page.locator('[inert]').count()).toBe(0)

  // Outside pointerdown dismisses per the same convention.
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(settings).toBeVisible()
  // For half a second after it opens, a press outside counts as part of the double click that opened it.
  await page.waitForTimeout(600)
  await page.mouse.click(24, 400)
  await expect(settings).not.toBeVisible()
  await expect(page.locator('.conventional-workspace')).toBeVisible()
  expect(await page.locator('[inert]').count()).toBe(0)
  expect(pageErrors).toEqual([])
})

test('the address names the open Settings page after a link and the Settings shortcut', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.goto('/')
  await page.getByRole('button', { name: 'User settings' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings.getByRole('tab', { name: 'Account & app' })).toBeVisible()
  const prompts = settings.getByRole('tab', { name: 'Prompt templates' })
  const link = () => page.evaluate(() => (window.location.hash = '#settings/prompts'))
  await link()
  await expect(prompts).toHaveAttribute('aria-selected', 'true')
  // The shortcut goes back to the first page, and the address with it.
  await page.keyboard.press('Control+,')
  await expect(settings.getByRole('tab', { name: 'Account & app' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(page).toHaveURL(/#settings\/account$/)
  // So the same link opens its page again.
  await link()
  await expect(prompts).toHaveAttribute('aria-selected', 'true')
})

test("a reload on an installed app's Settings page opens it once the app has loaded", async ({
  page,
}) => {
  await mockWorkspace(page)
  // The module on the dev server, or its chunk in the e2e build (E2E_SERVER=build), where other
  // modules named registry have chunks too.
  const registryUrls: string[] = []
  page.on('request', (request) => {
    if (/\/app-sdk\/(?:src|dist)\/registry\.[jt]s|\/registry-[\w-]+\.js/.test(request.url()))
      registryUrls.push(request.url())
  })
  await page.goto('/#settings/dev-example-late-settings')
  const settings = page.getByRole('dialog', { name: 'Settings' })
  const account = settings.getByRole('tab', { name: 'Account & app' })
  await expect(account).toHaveAttribute('aria-selected', 'true')
  // The app joins the page's own registry, as the desktop app adds an installed one after start.
  await page.evaluate(async (urls) => {
    const modules = await Promise.all(urls.map((url) => import(/* @vite-ignore */ url)))
    // The build shortens export names, so registerApps is known by the error only it throws.
    const registerApps = modules
      .flatMap((module) => Object.values(module))
      .find((value) => typeof value === 'function' && /is already registered/.test(String(value)))
    if (typeof registerApps !== 'function') throw new Error('the page loaded no app registry')
    registerApps(
      [
        {
          id: 'dev.example.late',
          name: 'Late app',
          description: 'An app that loads after the page',
          icon: () => null,
          settings: [{ key: 'wrap', label: 'Wrap lines', type: 'switch', default: true }],
        },
      ],
      'installed'
    )
  }, registryUrls)
  await expect(settings.getByRole('tab', { name: 'Late app' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(page).toHaveURL(/#settings\/dev-example-late-settings$/)
})

test('history back closes Settings that a link opened', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'User settings' })).toBeVisible()
  await page.evaluate(() => (window.location.hash = '#settings/prompts'))
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible()
  await expect(settings.getByRole('tab', { name: 'Prompt templates' })).toBeVisible()
  await page.goBack()
  await expect(settings).toBeHidden()
  await page.goForward()
  await expect(settings).toBeVisible()
})

for (const { width, fontSize } of [
  { width: 768, fontSize: '100%' },
  { width: 1440, fontSize: '100%' },
]) {
  test(`settings tabs keep shared keyboard focus at ${width}px and ${fontSize}`, async ({
    page,
  }) => {
    // The shared settings layout is a vertical rail from 48rem of viewport width up; below it each
    // group is a dropdown, which the next tests cover.
    const next = 'ArrowDown'
    await page.setViewportSize({ width, height: 900 })
    await mockWorkspace(page)
    await page.goto('/#settings/account')
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await expect(settings).toBeVisible()
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size
    }, fontSize)

    const tablist = settings.getByRole('tablist', { name: 'Settings sections' })
    const account = tablist.getByRole('tab', { name: 'Account & app', exact: true })
    const globalAppearance = tablist.getByRole('tab', { name: 'Global', exact: true })
    const workspacesTab = tablist.getByRole('tab', { name: 'Your workspaces', exact: true })
    const agentsTab = tablist.getByRole('tab', { name: 'Agents', exact: true })
    const archived = tablist.getByRole('tab', { name: 'Archived sessions', exact: true })
    await expect(tablist).toHaveAttribute('data-slot', 'settings-navigation')
    await expect(tablist).toHaveAttribute('aria-orientation', 'vertical')

    await account.focus()

    // The Machines group sits right after Account, before Workspaces. Every arrow moves the
    // real focus, selects the tab, and navigates its own settings route.
    for (const [label, href] of [
      ['Your machines', /#settings\/machines$/],
      ['Execution', /#settings\/machine-execution$/],
      ['Harnesses', /#settings\/machine-agents$/],
      ['Providers', /#settings\/machine-providers$/],
      ['Octy', /#settings\/machine-octy$/],
      ['Connections', /#settings\/machine-connections$/],
      ['Permissions & capabilities', /#settings\/machine-permissions$/],
    ] as const) {
      await page.keyboard.press(next)
      const machineTab = tablist.getByRole('tab', { name: label, exact: true })
      await expect(machineTab).toBeFocused()
      await expect(machineTab).toHaveAttribute('aria-selected', 'true')
      await expect(page).toHaveURL(href)
    }

    // The Workspaces group (directory, then the selected workspace's own
    // sections) sits between Machines and Agents & input in the same tab order.
    await page.keyboard.press(next)
    await expect(workspacesTab).toBeFocused()
    await expect(workspacesTab).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/#settings\/workspaces$/)
    for (const section of [
      'workspace-general',
      'workspace-machines',
      'workspace-overrides',
      'workspace-memory',
    ]) {
      await page.keyboard.press(next)
      await expect(page).toHaveURL(new RegExp(`#settings/${section}$`))
    }
    await page.keyboard.press(next)
    await expect(agentsTab).toBeFocused()
    await expect(agentsTab).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/#settings\/agents$/)

    for (const section of [
      'source-control',
      'input-notifications',
      'voice',
      'prompts',
      'keyboard',
    ]) {
      await page.keyboard.press(next)
      await expect(page).toHaveURL(new RegExp(`#settings/${section}$`))
    }

    // The Appearance group sits below Agents & input: Top bar, Global, Terminal and Code.
    await page.keyboard.press(next)
    await expect(tablist.getByRole('tab', { name: 'Top bar', exact: true })).toBeFocused()
    await expect(page).toHaveURL(/#settings\/top-bar$/)
    await page.keyboard.press(next)
    await expect(globalAppearance).toBeFocused()
    await expect(globalAppearance).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/#settings\/appearance$/)
    for (const section of ['terminal', 'code']) {
      await page.keyboard.press(next)
      await expect(page).toHaveURL(new RegExp(`#settings/${section}$`))
    }

    await page.keyboard.press('Home')
    await expect(account).toBeFocused()
    await expect(page).toHaveURL(/#settings\/account$/)

    // Archived sessions closes the list.
    await page.keyboard.press('End')
    await expect(archived).toBeFocused()
    // Fractional line heights can leave the scrolled-in tab a sub-pixel outside the viewport;
    // require the focus target to be visible, not pixel-exact.
    await expect(archived).toBeInViewport({ ratio: 0.99 })
    // The selected panel opens at its top: its heading is in view.
    await expect(
      settings
        .getByRole('tabpanel', { name: 'Archived sessions' })
        .getByRole('heading', { name: 'Archived sessions', exact: true })
    ).toBeInViewport({ ratio: 0.99 })
    await expect(page).toHaveURL(/#settings\/archived-sessions$/)

    await page.keyboard.press(next)
    await expect(account).toBeFocused()
    await expect(account).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/#settings\/account$/)
  })
}

for (const fontSize of ['100%', '200%']) {
  test(`settings groups are dropdowns at 320px and ${fontSize}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 })
    await mockWorkspace(page)
    await page.goto('/#settings/account')
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await expect(settings).toBeVisible()
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size
    }, fontSize)

    const navigation = settings.getByRole('navigation', { name: 'Settings sections' })
    const group = (label: string) =>
      navigation.getByRole('button', { name: new RegExp(`^${label}`) })
    await expect(settings.getByRole('tablist', { name: 'Settings sections' })).toHaveCount(0)
    await expect(group('Account & app')).toHaveAttribute('aria-current', 'page')
    // The row wraps and never scrolls sideways. Very large text stacks it past its height cap, where
    // it scrolls down and leaves room for the section.
    if (fontSize === '100%')
      for (const label of [
        'Machines',
        'Workspaces',
        'Agents & input',
        'Appearance',
        'Data & access',
      ])
        await expect(group(label)).toBeInViewport({ ratio: 0.99 })
    expect(await navigation.evaluate((nav) => nav.scrollWidth <= nav.clientWidth)).toBe(true)

    // Each group lists its own sections, and choosing one opens its route and names it on the button.
    for (const [label, sections, choice, href] of [
      [
        'Machines',
        [
          'Your machines',
          'Execution',
          'Harnesses',
          'Providers',
          'Octy',
          'Connections',
          'Permissions & capabilities',
        ],
        'Connections',
        /#settings\/machine-connections$/,
      ],
      [
        'Workspaces',
        ['Your workspaces', 'General', 'Machines', 'Overrides', 'Memory'],
        'Memory',
        /#settings\/workspace-memory$/,
      ],
      ['Appearance', ['Top bar', 'Global', 'Terminal', 'Code'], 'Top bar', /#settings\/top-bar$/],
    ] as const) {
      await group(label).click()
      const menu = page.getByRole('menu', { name: label, exact: true })
      await expect(menu.getByRole('menuitemradio')).toHaveText([...sections])
      await menu.getByRole('menuitemradio', { name: choice, exact: true }).click()
      await expect(menu).toBeHidden()
      await expect(page).toHaveURL(href)
      await expect(group(label)).toHaveText(new RegExp(`${choice}$`))
      await expect(group(label)).toHaveAttribute('aria-current', 'true')
      await expect(group(label)).toBeFocused()
    }

    // The keyboard opens a group and picks its last section.
    await group('Data & access').focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menu', { name: 'Data & access', exact: true })).toBeVisible()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/#settings\/archived-sessions$/)
    await expect(
      settings
        .getByRole('tabpanel', { name: 'Archived sessions' })
        .getByRole('heading', { name: 'Archived sessions', exact: true })
    ).toBeInViewport({ ratio: 0.99 })
  })
}

for (const choice of ['Global', 'Terminal', 'Code']) {
  test(`${choice} in the narrow Settings dropdown opens the Appearance panel`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await mockWorkspace(page)
    await page.goto('/#settings/account')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    const navigation = settings.getByRole('navigation', { name: 'Settings sections' })
    const panel = page.getByRole('dialog', { name: 'Appearance', exact: true })
    // The pointer and the keyboard both hand over.
    await navigation.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('menuitemradio', { name: choice, exact: true }).click()
    await expect(settings).toBeHidden()
    await expect(panel.getByRole('tab', { name: choice, exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await expect.poll(() => panel.evaluate((e) => e.contains(document.activeElement))).toBe(true)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()

    // Settings comes back on the section it was on, not on the one that only hands over.
    await page.goto('/#settings/account')
    await expect(navigation.getByRole('button', { name: 'Account & app' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    await navigation.getByRole('button', { name: 'Appearance', exact: true }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('menuitemradio', { name: choice, exact: true }).focus()
    await page.keyboard.press('Enter')
    await expect(settings).toBeHidden()
    await expect(panel.getByRole('tab', { name: choice, exact: true })).toBeVisible()
  })
}

test('the top-bar switcher opens the Settings Workspaces sections for the selected workspace', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  await mockWorkspace(page)
  await page.goto('/')
  await page.getByRole('button', { name: /^Switch workspace, current:/ }).click()
  await page.getByRole('menuitem', { name: 'Workspace settings…' }).click()
  const details = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(details).toBeVisible()
  await expect(page).toHaveURL(/#settings\/workspace-general$/)
  const tablist = details.getByRole('tablist', { name: 'Settings sections' })
  const general = tablist.getByRole('tab', { name: 'General', exact: true })
  await expect(general).toHaveAttribute('aria-selected', 'true')
  // The active target is named on the section itself.
  await expect(details.getByText(`Settings for ${workspace.name}`, { exact: true })).toBeVisible()
  await expect(details.getByRole('textbox', { name: 'Workspace name' })).toHaveValue(workspace.name)
  await expect(details.getByText('Changes save as you make them.')).toBeVisible()

  await general.focus()
  // Machines and Overrides follow General, then Memory.
  for (const [name, section] of [
    ['Machines', 'workspace-machines'],
    ['Overrides', 'workspace-overrides'],
    ['Memory', 'workspace-memory'],
  ] as const) {
    await page.keyboard.press('ArrowDown')
    await expect(tablist.getByRole('tab', { name, exact: true })).toBeFocused()
    await expect(page).toHaveURL(new RegExp(`#settings/${section}$`))
  }

  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  expect(new URL(page.url()).hash).toBe('')
  expect(await page.locator('[inert]').count()).toBe(0)
  expect(pageErrors).toEqual([])
})

test('integrated chrome keeps the global rail while Virtual navigation collapses', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=virtual')
  const toolbar = page.getByLabel('ADEA toolbar')
  await expect(toolbar).toBeVisible()
  const navigation = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(navigation).toBeVisible()
  await expect(page.getByRole('main')).toHaveCount(1)
  await toolbar.getByRole('button', { name: 'Collapse contextual sidebar' }).click()
  await expect(navigation).toBeHidden()
  await expect(page.getByRole('navigation', { name: 'ADEA navigation' })).toBeVisible()
  await toolbar.getByRole('button', { name: 'Expand contextual sidebar' }).click()
  await expect(navigation).toBeVisible()
  const bounds = await page.locator('.workspace-frame').evaluate((frame) => {
    const bar = frame.querySelector('[data-slot="shell-top-bar"]')!.getBoundingClientRect()
    const rail = frame.querySelector('[data-slot="shell-rail"]')!.getBoundingClientRect()
    return {
      sameWidth: bar.width === frame.getBoundingClientRect().width,
      below: rail.top >= bar.bottom,
    }
  })
  expect(bounds).toEqual({ sameWidth: true, below: true })
})

for (const designer of ['roomDesigner', 'characterDesigner'] as const) {
  test(`Virtual ${designer} keeps the global rail without contextual sidebars`, async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.goto(`/?view=agent&${designer}=1`)
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(page.getByText('Agent Sim is not set up here', { exact: true })).toBeVisible()
    // Edit mode drops the contextual sidebar on purpose: the designer fills the
    // viewport, and the top bar plus the designer's own close are the way back.
    await expect(sidebar).toHaveCount(0)
    await expect(page.getByRole('main')).toHaveCount(1)
    const fallback = page.locator('.workspace-scene-viewport').locator('div').first()
    expect(
      await fallback.evaluate((element) => {
        const viewport = element.closest('.workspace-scene-viewport')!
        return {
          fillsViewport:
            element.getBoundingClientRect().height === viewport.getBoundingClientRect().height,
          height: element.getBoundingClientRect().height,
        }
      })
    ).toEqual({ fillsViewport: true, height: expect.any(Number) })
    expect(
      await fallback.evaluate((element) => element.getBoundingClientRect().height)
    ).toBeGreaterThan(600)
    const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
    await expect(rail).toBeVisible()
    await expect(
      page.getByRole('complementary', { name: 'Shared developer utilities' })
    ).toHaveCount(0)
    const toolbar = page.getByLabel('ADEA toolbar')
    await expect(
      toolbar.getByRole('button', { name: /(?:Collapse|Expand) (?:contextual|utility) sidebar/ })
    ).toHaveCount(0)
    const bounds = await page.locator('.workspace-frame').evaluate((frame) => {
      const railBounds = frame.querySelector('[data-slot="shell-rail"]')!.getBoundingClientRect()
      const surface = frame.querySelector('.workspace-frame__surface')!.getBoundingClientRect()
      return { railWidth: railBounds.width, gap: Math.abs(surface.left - railBounds.right) }
    })
    expect(bounds.railWidth).toBeGreaterThan(0)
    expect(bounds.gap).toBeLessThanOrEqual(1)
    await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
    await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
    await expect(rail).toBeVisible()
    await expect(page).not.toHaveURL(/(?:roomDesigner|characterDesigner)=1/)
    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`${designer}=1`))
    await expect(page.getByText('Agent Sim is not set up here', { exact: true })).toBeVisible()
    await expect(sidebar).toHaveCount(0)
    await expect(rail).toBeVisible()
    await expect(
      toolbar.getByRole('button', { name: /(?:Collapse|Expand) (?:contextual|utility) sidebar/ })
    ).toHaveCount(0)
  })
}

test('Agent and Virtual use the same resizable sidebar and preserve selection and thread state', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.setViewportSize({ width: 1280, height: 840 })
  await page.goto('/?view=agent')

  const toolbar = page.getByLabel('ADEA toolbar')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  const chatSidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  const expectAlignedDivider = async () => {
    for (const width of [1024, 1280]) {
      await page.setViewportSize({ width, height: 840 })
      await expect
        .poll(async () => {
          const sidebar = await chatSidebar.boundingBox()
          const divider = await toolbar.locator('[data-slot="shell-top-bar-divider"]').boundingBox()
          if (!sidebar || !divider) return Number.POSITIVE_INFINITY
          return Math.abs(divider.x - (sidebar.x + sidebar.width))
        })
        .toBeLessThanOrEqual(1)
    }
  }
  await expect(
    chatSidebar.getByRole('button', { name: 'Research Agent', exact: true })
  ).toBeVisible()
  await expect(chatSidebar.getByRole('button', { name: 'Launch group', exact: true })).toBeVisible()
  await expectAlignedDivider()

  await chatSidebar.getByRole('button', { name: 'Research Agent', exact: true }).click()
  await expect(page.getByText('Direct Conversation', { exact: true })).toBeVisible()
  const resizeHandle = page.getByRole('separator', { name: 'Resize workspace navigation' })
  const initialWidth = await chatSidebar.evaluate(
    (element) => element.getBoundingClientRect().width
  )
  await resizeHandle.focus()
  await page.keyboard.press('ArrowRight')
  await expect
    .poll(() => chatSidebar.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThan(initialWidth)
  const resizedWidth = await chatSidebar.evaluate(
    (element) => element.getBoundingClientRect().width
  )
  await expectAlignedDivider()

  // The keyboard resize leaves :focus-visible on the handle, which is
  // interaction state rather than rendering identity; drop it so the capture
  // compares the sidebar itself.
  await resizeHandle.evaluate((element) => element.blur())
  // Capture each sidebar immediately after its own view switch: a freshly
  // mounted view rasterizes identically, while capturing chat straight after
  // the keyboard reflow can round the unread pill's antialiasing differently.
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(rail.getByRole('button', { name: 'Virtual view', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  const virtualSidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(virtualSidebar).toBeVisible()
  await expectAlignedDivider()
  await expect(
    virtualSidebar.getByRole('button', { name: 'Research Agent', exact: true })
  ).toHaveAttribute('aria-current', 'page')
  expect(await virtualSidebar.evaluate((element) => element.getBoundingClientRect().width)).toBe(
    resizedWidth
  )
  // Virtual renders the same conversation list, so the two sidebars share
  // structure and width, not pixels.
  await expect(virtualSidebar.getByRole('region', { name: 'Conversations' })).toBeVisible()

  await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
  await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(page.getByText('Direct Conversation', { exact: true })).toBeVisible()
  expect(await chatSidebar.evaluate((element) => element.getBoundingClientRect().width)).toBe(
    resizedWidth
  )

  await openProjectConversation(page, 'Product')
  await page.getByRole('button', { name: 'Thread', exact: true }).first().click()
  // The shared thread panel titles itself through the aside's accessible name
  // ("Thread: <label>"); its visible "Thread" caption is a span, not a heading.
  await expect(
    page.getByRole('complementary', { name: 'Thread: Focused discussion' })
  ).toBeVisible()
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(rail.getByRole('button', { name: 'Virtual view', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
  await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(
    page.getByRole('complementary', { name: 'Thread: Focused discussion' })
  ).toBeVisible()

  await page.setViewportSize({ width: 390, height: 840 })
  // Narrow layouts start with the contextual sidebar collapsed, so the collapse
  // control is already gone; only click it if the sidebar survived the resize.
  if (await chatSidebar.isVisible()) {
    await toolbar.getByRole('button', { name: 'Collapse contextual sidebar' }).click()
  }
  await expect(chatSidebar).toBeHidden()
  await toolbar.getByRole('button', { name: 'Expand contextual sidebar' }).click()
  await expect(chatSidebar).toBeVisible()
  await expect(chatSidebar.getByRole('region', { name: 'Conversations' })).toBeVisible()
  // At this width the expanded sidebar is a modal sheet that hides the rest of
  // the app (aria-hidden), so dismiss it before touching the rail.
  await page.keyboard.press('Escape')
  await expect(chatSidebar).toBeHidden()
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(rail.getByRole('button', { name: 'Virtual view', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  if (!(await virtualSidebar.isVisible())) {
    await toolbar.getByRole('button', { name: 'Expand contextual sidebar' }).click()
  }
  await expect(virtualSidebar).toBeVisible()
  await expect(virtualSidebar.getByRole('region', { name: 'Conversations' })).toBeVisible()
  // Exercise tooltip teardown while switching views repeatedly. A stale Show
  // accessor in the portalled rail tooltip previously replaced the workspace
  // with the root error page during this sequence.
  await page.keyboard.press('Escape')
  await expect(virtualSidebar).toBeHidden()
  const chatView = rail.getByRole('button', { name: 'Agent view', exact: true })
  const virtualView = rail.getByRole('button', { name: 'Virtual view', exact: true })
  for (let i = 0; i < 5; i++) {
    await chatView.hover()
    await chatView.click()
    await virtualView.hover()
    await virtualView.click()
    await expect(rail).toBeVisible()
  }
  await expect(virtualView).toHaveAttribute('aria-pressed', 'true')
})

test('Virtual sidebar New conversation opens the empty chat in Agent view', async ({ page }) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=virtual')
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(sidebar).toBeVisible()
  await sidebar.getByRole('button', { name: 'New conversation' }).click()
  await expect(page).toHaveURL(/view=agent/)
  await expect(
    page.locator('#workspace-main').getByRole('heading', { name: 'What should we work on?' })
  ).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'New conversation' })).toHaveCount(0)
})

test('renames a conversation from its row menu, keeps the rename on the server version, and labels the row', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  const patches: { ifMatch: string | undefined; body: unknown }[] = []
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/channels/'))
      patches.push({ ifMatch: request.headers()['if-match'], body: request.postDataJSON() })
  })
  await page.goto('/?view=agent')
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await sidebar.getByRole('button', { name: 'Conversation options for Research Agent' }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rename conversation', exact: true })
  await dialog.getByLabel('Conversation name').fill('Pricing research')
  await dialog.getByRole('button', { name: 'Save title', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(patches).toEqual([{ ifMatch: '1', body: { title: 'Pricing research' } }])
  // The default lane read as the Agent; a named topic reads "<Agent> · <title>".
  await expect(
    sidebar.getByRole('button', {
      name: 'Conversation options for Research Agent · Pricing research',
    })
  ).toBeVisible()
  // A second rename carries the new version, so it is not a stale write.
  await sidebar
    .getByRole('button', { name: 'Conversation options for Research Agent · Pricing research' })
    .click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await dialog.getByLabel('Conversation name').fill('Pricing and plans')
  await dialog.getByRole('button', { name: 'Save title', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(patches.at(-1)).toEqual({ ifMatch: '2', body: { title: 'Pricing and plans' } })
})

test.describe('touch workspace sidebar actions', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  })

  test('exposes row actions without hover and opens the conversation menu by touch', async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.goto('/?view=agent')

    // The frame-only opener is display:none in this layout, so open the
    // navigation through the top-bar toggle instead.
    const openNavigation = page.getByRole('button', { name: 'Expand contextual sidebar' })
    await expect(openNavigation).toBeVisible()
    await openNavigation.tap()

    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    const conversationOptions = sidebar.getByRole('button', {
      name: 'Conversation options for Research Agent',
    })
    await expect(conversationOptions).toBeVisible()

    const conversationActions = conversationOptions.locator(
      'xpath=ancestor::*[@data-slot="sidebar-nav-row-actions"]'
    )
    // Row actions show on a coarse pointer without hover.
    await expect
      .poll(() => conversationActions.evaluate((node) => getComputedStyle(node).opacity))
      .toBe('1')

    await conversationOptions.tap()
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible()
  })

  test('keeps a navigation opened during boot open when the sidebar mounts', async ({ page }) => {
    await mockConnectedWorkspace(page)
    // Hold the chat entry chunk. While it loads, the frame renders its own
    // fallback (top bar and toggle present, sidebar absent): the window in
    // which a boot-time press arms the store's open flag.
    let releaseEntry: (() => void) | undefined
    const entryGate = new Promise<void>((resolve) => {
      releaseEntry = resolve
    })
    await page.route(lazyModule('conventional-workspace-entry'), async (route) => {
      await entryGate
      return route.fallback()
    })

    // The held chunk keeps load from firing in WebKit, so go on once the document commits; the
    // assertions below wait for the boot fallback.
    await page.goto('/?view=agent', { waitUntil: 'commit' })
    const toolbar = page.getByLabel('ADEA toolbar')
    const navigationToggle = toolbar.getByRole('button', {
      name: /^(Expand|Collapse) contextual sidebar$/,
    })
    await expect(openingWorkspace(page)).toBeVisible()
    await expect(navigationToggle).toBeVisible()

    await navigationToggle.press('Enter')

    // The entry chunk lands and the sidebar mounts with the open flag armed.
    // The viewport guard used to misread that mount as a desktop-to-narrow
    // crossing and force-close the flag, so the Sheet never appeared at all.
    releaseEntry!()
    const navigationDialog = page.getByRole('dialog')
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(navigationDialog).toHaveAttribute('data-expanded', '')
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('button:not(:disabled)').first()).toBeFocused()

    // Give any late boot churn time to land, then re-assert: the Sheet must
    // not flip closed on its own.
    await page.waitForTimeout(1000)
    await expect(navigationDialog).toHaveAttribute('data-expanded', '')
    await expect(sidebar).toBeVisible()
  })

  test('keeps Agent and Virtual navigation controls inside a 320px viewport at 200% root size', async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 320, height: 800 })
    await page.goto('/?view=agent')
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%'
    })

    const toolbar = page.getByLabel('ADEA toolbar')
    const navigationToggle = toolbar.getByRole('button', {
      name: /^(Expand|Collapse) contextual sidebar$/,
    })
    await expect(navigationToggle).toBeVisible()
    const toggleBounds = await navigationToggle.boundingBox()
    expect(toggleBounds).not.toBeNull()
    expect(toggleBounds!.x).toBeGreaterThanOrEqual(0)
    expect(toggleBounds!.x + toggleBounds!.width).toBeLessThanOrEqual(320)

    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    const assertSidebarFits = async () => {
      const layout = await sidebar.evaluate((element) => {
        const panel = element.getBoundingClientRect()
        const title = element.querySelector('h1')
        const titleBounds = title?.getBoundingClientRect()
        // The published sheet owns the close chrome; it sits in the dialog,
        // not inside the navigation aside.
        const close = document.querySelector('[role="dialog"] [aria-label="Close"]')
        const closeBounds = close?.getBoundingClientRect()
        const actionButtons = Array.from(
          element.querySelectorAll('[data-slot="sidebar-nav-row-actions"] button')
        )
        const labels = Array.from(
          element.querySelectorAll('[data-slot="sidebar-nav-label"]')
        ).filter((label) => label.closest('button'))
        const withinPanel = (bounds: DOMRect) =>
          bounds.left >= panel.left - 1 && bounds.right <= panel.right + 1

        return {
          actionBounds: actionButtons.map((button) => {
            // The sheet content scrolls at this size; bring each control into
            // view so the hit test measures the control, not the pinned
            // footer band or the viewport edge covering it off-screen.
            button.scrollIntoView({ block: 'center' })
            const bounds = button.getBoundingClientRect()
            const hitTarget = document.elementFromPoint(
              bounds.left + bounds.width / 2,
              bounds.top + bounds.height / 2
            )
            return {
              fits: withinPanel(bounds),
              receivesHit: hitTarget === button || button.contains(hitTarget),
            }
          }),
          closeFits: closeBounds ? withinPanel(closeBounds) : false,
          titleFits: titleBounds ? withinPanel(titleBounds) : false,
          labelBounds: labels.map((label) => {
            const bounds = label.getBoundingClientRect()
            const style = getComputedStyle(label)
            return {
              fits: withinPanel(bounds),
              minWidth: style.minWidth,
              textOverflow: style.textOverflow,
              name: label.textContent?.trim() ?? '',
              width: bounds.width,
              whiteSpace: style.whiteSpace,
            }
          }),
          panel: { left: panel.left, right: panel.right, width: panel.width },
          documentWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
        }
      })

      expect(layout.documentWidth).toBe(layout.viewportWidth)
      expect(layout.panel.left).toBeGreaterThanOrEqual(0)
      expect(layout.panel.right).toBeLessThanOrEqual(layout.viewportWidth + 1)
      expect(layout.closeFits).toBe(true)
      expect(layout.titleFits).toBe(true)
      expect(layout.actionBounds.length).toBeGreaterThan(0)
      expect(layout.actionBounds.every(({ fits, receivesHit }) => fits && receivesHit)).toBe(true)
      expect(layout.labelBounds.length).toBeGreaterThan(0)
      expect(
        layout.labelBounds.every(
          ({ fits, minWidth, textOverflow, width, whiteSpace }) =>
            fits &&
            width > 0 &&
            minWidth === '0px' &&
            textOverflow === 'ellipsis' &&
            whiteSpace === 'nowrap'
        )
      ).toBe(true)
      return layout
    }

    await navigationToggle.tap()
    await expect(sidebar).toBeVisible()
    await expect(sidebar.getByRole('button', { name: 'Research Agent', exact: true })).toBeVisible()
    await expect(
      sidebar.getByRole('button', { name: 'Conversation options for Research Agent' })
    ).toBeVisible()
    await expect
      .poll(() => sidebar.evaluate((element) => element.getBoundingClientRect().left))
      .toBeGreaterThanOrEqual(0)
    const chatLayout = await assertSidebarFits()

    // The published sheet owns the close chrome next to the navigation aside.
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).tap()
    await page
      .getByRole('navigation', { name: 'ADEA navigation' })
      .getByRole('button', { name: 'Virtual view', exact: true })
      .tap()
    const expandVirtualNavigation = toolbar.getByRole('button', {
      name: 'Expand contextual sidebar',
    })
    await expect(expandVirtualNavigation).toBeVisible()
    await expandVirtualNavigation.tap()
    await expect(sidebar).toBeVisible()
    await expect
      .poll(() => sidebar.evaluate((element) => element.getBoundingClientRect().left))
      .toBeGreaterThanOrEqual(0)
    const virtualLayout = await assertSidebarFits()
    expect(virtualLayout.panel).toEqual(chatLayout.panel)
    expect(virtualLayout.actionBounds.length).toBe(chatLayout.actionBounds.length)
    // The views may expose different conversations. Compare the widths of the
    // same labels while retaining the independent fit and hit checks for every row.
    const chatWidths = new Map(chatLayout.labelBounds.map(({ name, width }) => [name, width]))
    const sharedLabels = virtualLayout.labelBounds.filter(({ name }) => chatWidths.has(name))
    expect(sharedLabels.length).toBeGreaterThan(0)
    for (const { name, width } of sharedLabels) {
      expect(width, name).toBe(chatWidths.get(name))
    }
  })

  test('mobile navigation traps focus, closes with Escape, and restores focus', async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/?view=agent')

    const toolbar = page.getByLabel('ADEA toolbar')
    const navigationToggle = toolbar.getByRole('button', {
      name: /^(Expand|Collapse) contextual sidebar$/,
    })
    // Keyboard activation through the locator, not focus + a raw keypress:
    // the toolbar re-renders as boot responses land, a focus captured earlier
    // can be dropped before the keypress fires, and on loaded runners the
    // Enter then hits nothing and the sheet never opens. press() resolves the
    // button again under actionability right before pressing.
    await navigationToggle.press('Enter')

    const navigationDialog = page.getByRole('dialog')
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    const sidebarButtons = sidebar.locator('button:not(:disabled)')
    // Kobalte marks the open dialog with data-expanded rather than aria-modal;
    // the Tab-wrap assertions below prove the modality behaviorally.
    await expect(navigationDialog).toHaveAttribute('data-expanded', '')
    await expect(sidebar).toBeVisible()
    await expect(sidebarButtons.first()).toBeFocused()

    await page.keyboard.press('Shift+Tab')
    // The sheet's own close is the dialog's trailing focusable, so the wrap
    // backwards from the navigation content reaches it first.
    await expect(
      page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true })
    ).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(sidebarButtons.first()).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(sidebar).not.toBeVisible()
    await expect(navigationToggle).toBeFocused()

    await navigationToggle.press('Enter')
    await expect(sidebar).toBeVisible()

    // New conversation is an empty chat in the main column, so the sheet closes onto it and the
    // composer takes focus, ready to type.
    await sidebar.getByRole('button', { name: 'New conversation' }).click()
    await expect(sidebar).not.toBeVisible()
    await expect(
      page.locator('#workspace-main').getByRole('textbox', { name: 'Message' })
    ).toBeFocused()
    await navigationToggle.press('Enter')
    await expect(sidebar).toBeVisible()

    await sidebar.getByRole('button', { name: 'Research Agent', exact: true }).click()
    await expect(sidebar).not.toBeVisible()
    await expect(navigationToggle).toBeFocused()
    await expect(page.locator('#workspace-main')).toContainText('Research Agent')
  })

  test('selecting navigation closes the shared mobile sheet in Chat and Virtual', async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 390, height: 844 })

    for (const view of ['agent', 'virtual'] as const) {
      await page.goto(`/?view=${view}`)
      const toolbar = page.getByLabel('ADEA toolbar')
      const navigationToggle = toolbar.getByRole('button', {
        name: /^(Expand|Collapse) contextual sidebar$/,
      })
      await navigationToggle.press('Enter')

      const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
      await expect(sidebar).toBeVisible()
      await sidebar.getByRole('button', { name: 'Research Agent', exact: true }).click()
      await expect(sidebar).not.toBeVisible()
      await expect(navigationToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(navigationToggle).toBeFocused()
    }
  })

  test('switching Virtual to Chat never detaches the workspace frame', async ({ page }) => {
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 390, height: 844 })
    // A frame that leaves <body> blurs whatever it holds. Queries that mount
    // with the new view must settle behind the view's own Suspense boundary,
    // not the route's, or the toolbar toggle is swapped out under the sheet's
    // focus restoration.
    await page.addInitScript(() => {
      const detached = { count: 0 }
      Reflect.set(window, '__workspaceFrameDetachments', detached)
      new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.removedNodes)
            if (node instanceof Element && node.classList.contains('workspace-frame'))
              detached.count += 1
      }).observe(document, { childList: true, subtree: true })
    })

    await page.goto('/?view=virtual')
    const navigationToggle = page
      .getByLabel('ADEA toolbar')
      .getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
    await navigationToggle.press('Enter')
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(sidebar).toBeVisible()
    await sidebar.getByRole('button', { name: 'Research Agent', exact: true }).click()

    await expect(page.locator('.workspace-frame--agent')).toBeVisible()
    await expect(page.locator('#workspace-main')).toContainText('Research Agent')
    expect(
      await page.evaluate(
        () => (Reflect.get(window, '__workspaceFrameDetachments') as { count: number }).count
      )
    ).toBe(0)
  })

  test('the toolbar toggle stays attached and focused when Chat mounts after a held chunk and query', async ({
    page,
  }) => {
    test.setTimeout(120_000)
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 390, height: 844 })

    // Hold the Chat chunk, then a Chat query, so the Virtual to Chat switch
    // finishes long after the sheet closed and returned focus to the toggle.
    // That is the order that used to lose focus: the route Suspense boundary
    // swapped the whole frame out of <body> when Chat's observers mounted.
    const { promise: chunkHeld, resolve: releaseChunk } = Promise.withResolvers<void>()
    const { promise: queryHeld, resolve: releaseQuery } = Promise.withResolvers<void>()
    let holdQuery = false
    await page.route('**/conventional-workspace-entry*', async (route) => {
      await chunkHeld
      await route.fallback()
    })
    await page.route('**/api/v1/account/conversations**', async (route) => {
      if (holdQuery) await queryHeld
      await route.fallback()
    })
    // Record every removed node that is, or contains, the toolbar toggle: the
    // framework may detach the toggle itself or any ancestor up to the frame.
    await page.addInitScript(() => {
      const detached: string[] = []
      Reflect.set(window, '__toggleDetachments', detached)
      new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.removedNodes)
            if (
              node instanceof Element &&
              (node.matches('[data-slot="shell-top-bar-toggle"] button') ||
                node.querySelector('[data-slot="shell-top-bar-toggle"] button'))
            )
              detached.push(`${node.tagName.toLowerCase()}.${String(node.className)}`)
      }).observe(document, { childList: true, subtree: true })
    })
    const detachments = () =>
      page.evaluate(() => (Reflect.get(window, '__toggleDetachments') as string[]).slice())

    await page.goto('/?view=virtual')
    const navigationToggle = page
      .getByLabel('ADEA toolbar')
      .getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    const globalNavigation = page.getByRole('navigation', { name: 'ADEA navigation' })
    const virtualRoom = page.getByRole('region', { name: 'Virtual Room' })
    const engineFallback = page.getByText('Agent Sim is not set up here', { exact: true })
    await expect(virtualRoom.or(engineFallback)).toBeVisible({ timeout: 30_000 })
    await expect(navigationToggle).toBeVisible()

    await navigationToggle.press('Enter')
    await expect(sidebar).toBeVisible()
    await sidebar.getByRole('button', { name: 'Research Agent', exact: true }).click()
    // The switch is pending on the held chunk: the view shows its loading
    // state, the sheet is closed and focus is back on the toggle.
    await expect(
      page.getByRole('progressbar', { name: 'Opening workspace', exact: true })
    ).toBeVisible()
    await expect(sidebar).not.toBeVisible()
    await expect(navigationToggle).toBeFocused()
    const beforeChunk = await detachments()

    holdQuery = true
    releaseChunk()
    // Chat has mounted and its conversations query is still pending.
    await expect(page.locator('#workspace-main')).toBeVisible()
    await expect(page).toHaveURL(/view=agent/)
    expect(await detachments()).toEqual(beforeChunk)
    await expect(navigationToggle).toBeFocused()
    releaseQuery()
    await expect(page.locator('#workspace-main')).toContainText('Research Agent')
    expect(await detachments()).toEqual(beforeChunk)
    await expect(navigationToggle).toBeFocused()

    // Switch back and forth, closing the sheet by selection and by Escape.
    for (const round of [1, 2]) {
      await globalNavigation.getByRole('button', { name: 'Virtual view' }).click()
      await expect(virtualRoom.or(engineFallback)).toBeVisible({ timeout: 30_000 })
      await navigationToggle.press('Enter')
      await expect(sidebar).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(sidebar).not.toBeVisible()
      await expect(navigationToggle).toBeFocused()

      await navigationToggle.press('Enter')
      await expect(sidebar).toBeVisible()
      await sidebar.getByRole('button', { name: 'Research Agent', exact: true }).click()
      await expect(sidebar).not.toBeVisible()
      await expect(page).toHaveURL(/view=agent/)
      await expect(page.locator('#workspace-main')).toContainText('Research Agent')
      await expect(navigationToggle, `round ${round}`).toBeFocused()
      expect(await detachments(), `round ${round}`).toEqual(beforeChunk)
    }
  })

  test('mobile Sheet reparenting preserves the persisted inline sidebar width', async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.addInitScript(() => {
      localStorage.setItem('adea:workspace-sidebar-width', '320')
    })
    await page.goto('/?view=agent')

    const toolbar = page.getByLabel('ADEA toolbar')
    const navigationToggle = toolbar.getByRole('button', {
      name: /^(Expand|Collapse) contextual sidebar$/,
    })
    await navigationToggle.press('Enter')
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(sidebar).toBeVisible()

    await page.setViewportSize({ width: 1280, height: 844 })
    // Crossing to a wide viewport reparents the navigation into the inline
    // desktop aside; the mobile sheet instance stays mounted but hidden, so
    // target the desktop instance for the inline assertions.
    const inlineSidebar = page.locator('aside[data-contextual-sidebar="desktop"]')
    await expect(inlineSidebar).toBeVisible()
    await expect(
      page.getByRole('separator', { name: 'Resize workspace navigation' })
    ).toBeAttached()
    await expect
      .poll(() => inlineSidebar.evaluate((element) => element.getBoundingClientRect().width))
      .toBe(320)
  })

  test('a wide stored sidebar is drawn narrower in a small window and keeps its stored width', async ({
    page,
  }) => {
    await mockConnectedWorkspace(page)
    await page.setViewportSize({ width: 900, height: 640 })
    await page.addInitScript(() => {
      localStorage.setItem('adea:workspace-sidebar-width', '448')
    })
    await page.goto('/?view=agent')

    const width = (selector: string) =>
      page.locator(selector).evaluate((element) => element.getBoundingClientRect().width)
    const sidebar = 'aside[data-contextual-sidebar="desktop"]'
    await expect(page.locator(sidebar)).toBeVisible()
    await expect.poll(() => width(sidebar)).toBeLessThan(448)
    // The view beside it keeps 20rem.
    await expect.poll(() => width('#workspace-main')).toBeGreaterThanOrEqual(320)

    await page.setViewportSize({ width: 1600, height: 900 })
    await expect.poll(() => width(sidebar)).toBe(448)
    expect(await page.evaluate(() => localStorage.getItem('adea:workspace-sidebar-width'))).toBe(
      '448'
    )
  })
})

test('collapsed Chat navigation is absent from keyboard and accessibility navigation', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 840 })
    const toolbar = page.getByLabel('ADEA toolbar')
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    const toggle = toolbar.getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
    if (width < 768) {
      // Crossing below 48rem closes the sheet-backed navigation, so settle
      // that contract, reopen it, then collapse through the dialog's own
      // dismissal — the modal sheet hides the toolbar from role queries.
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await toggle.click()
      await expect(sidebar).toBeVisible()
      await page.keyboard.press('Escape')
    } else {
      await expect(sidebar).toBeVisible()
      await toggle.click()
    }
    await expect(sidebar).toBeHidden()
    await expect(sidebar).toHaveCount(0)
    // A zero-width grid column alone clips pixels but leaves its controls in
    // the focus order and native accessibility tree. Below 48rem the panel
    // unmounts entirely; both cases must leave nothing focusable behind.
    expect(
      await page.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>(
          '[data-conventional-sidebar] button'
        )
        if (!button) return false
        button.focus()
        return button === document.activeElement
      })
    ).toBe(false)
    await toolbar.getByRole('button', { name: 'Expand contextual sidebar' }).click()
    await expect(sidebar).toBeVisible()
  }
})

test('App Library enables views separately from Plugins and remains reachable with all apps disabled', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  const library = page.getByRole('main', { name: 'App Library' })
  await expect(library).toBeVisible()
  // App Library sits below the workspace views, outside their group: opening it selects it alone.
  const viewGroup = rail.getByRole('group', { name: 'Workspace views' })
  await expect(viewGroup.locator('button[aria-pressed="true"]')).toHaveCount(0)
  const selectedRailActions = rail.locator('button[aria-pressed="true"]')
  await expect(selectedRailActions).toHaveCount(1)
  await expect(selectedRailActions).toHaveAttribute('aria-label', 'App Library')
  for (const name of ['Virtual', 'Agent', 'Dev']) {
    await library.getByRole('button', { name: `Disable ${name}`, exact: true }).click()
  }
  await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toHaveCount(0)
  await expect(rail.getByRole('button', { name: 'Dev view', exact: true })).toHaveCount(0)
  await expect(rail.getByRole('button', { name: 'Virtual view', exact: true })).toHaveCount(0)
  await page.reload()
  await expect(library).toBeVisible()
  // Search left the toolbar for the rail; the rail entry still routes to the
  // Library's app search when every app is disabled.
  await rail.getByRole('button', { name: 'Search workspace', exact: true }).click()
  await expect(library.getByRole('searchbox', { name: 'Search apps', exact: true })).toBeFocused()
  await library.getByRole('button', { name: 'Enable Agent', exact: true }).click()
  await library.getByRole('button', { name: 'Open Agent', exact: true }).click()
  await expect(page.locator('.conventional-workspace')).toBeVisible()
  await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toBeVisible()
  await rail.getByRole('button', { name: 'Plugins', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Plugins', exact: true })).toBeVisible()
  await expect(page.getByRole('main', { name: 'App Library' })).toHaveCount(0)
})

test('top bar history traverses app destinations and truncates a forward branch', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  const toolbar = page.getByLabel('ADEA toolbar')
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  await expect(page.getByRole('main', { name: 'App Library' })).toBeVisible()
  await toolbar.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.locator('.conventional-workspace')).toBeVisible()
  await expect(toolbar.getByRole('button', { name: 'Forward', exact: true })).toBeEnabled()
  await toolbar.getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(page.getByRole('main', { name: 'App Library' })).toBeVisible()
  await toolbar.getByRole('button', { name: 'Back', exact: true }).click()
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
  await expect(toolbar.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled()
})

test('top bar Back, Forward and the context toggle each take their own hits at 320px', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  const toolbar = page.getByLabel('ADEA toolbar')
  const back = toolbar.getByRole('button', { name: 'Back', exact: true })
  const forward = toolbar.getByRole('button', { name: 'Forward', exact: true })
  // Chat -> Virtual -> App Library, then Back to Virtual: both history
  // controls are enabled (a disabled control takes no pointer hits) on a
  // view whose bar carries the context toggle.
  await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  await expect(page.getByRole('main', { name: 'App Library' })).toBeVisible()
  await back.click()
  await expect(page.getByRole('main', { name: 'App Library' })).toHaveCount(0)
  await expect(back).toBeEnabled()
  await expect(forward).toBeEnabled()

  await page.setViewportSize({ width: 320, height: 800 })
  const toggle = toolbar.getByRole('button', {
    name: /^(Expand|Collapse) contextual sidebar$/,
  })
  for (const fontSize of ['100%', '200%']) {
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size
    }, fontSize)
    for (const [name, control] of [
      ['Back', back],
      ['Forward', forward],
      ['context toggle', toggle],
    ] as const) {
      await expect(control, `${name} renders at 320px`).toBeVisible()
      // The auto start column used to squeeze these controls until a neighbour
      // painted over their edges; every sample across each one must hit it.
      const hits = await control.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return {
          width: rect.width,
          height: rect.height,
          inViewport: rect.left >= 0 && rect.right <= window.innerWidth,
          samples: [0.05, 0.25, 0.5, 0.75, 0.95].map((fraction) => {
            const probe = document.elementFromPoint(
              rect.x + rect.width * fraction,
              rect.y + rect.height / 2
            )
            return probe === element || element.contains(probe)
          }),
        }
      })
      expect(hits.inViewport, `${name} stays inside the 320px viewport`).toBe(true)
      expect(
        Math.min(hits.width, hits.height),
        `${name} pointer target minimum`
      ).toBeGreaterThanOrEqual(24)
      expect(hits.samples, `${name} fully usable at 320px, ${fontSize} root size`).toEqual([
        true,
        true,
        true,
        true,
        true,
      ])
    }
  }
})

// #1563: the leading group grew a workspace selector, and the narrow bar's
// content-sized end tracks then laid the trailing controls out past the right
// edge at 390px. Check the selector, context toggle, Notifications and utility
// toggle bounds. Interactive controls take their own hits; the intentionally
// disabled Notifications control is checked for geometry only.
test('top bar keeps the workspace selector and trailing controls inside a 390px viewport', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  const currentWorkspace = { ...workspace, name: 'Chat Visual Evidence' }
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: currentWorkspace,
        principal: { temporary: true, userId: 'user-e2e' },
        workspaces: [currentWorkspace, homeWorkspace],
      },
    })
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?view=agent')
  const toolbar = page.getByLabel('ADEA toolbar')
  const workspaceSelector = toolbar.locator('[data-slot="workspace-switcher"]')
  const contextToggle = toolbar.getByRole('button', {
    name: /^(Expand|Collapse) contextual sidebar$/,
  })
  const notifications = toolbar.getByRole('button', { name: /^Notifications(,|$)/ })
  const utilityToggle = toolbar.getByRole('button', {
    name: /^(Expand|Collapse) tasks$/,
  })

  await expect(workspaceSelector).toHaveAccessibleName(workspaceSwitcherName(currentWorkspace.name))
  // The bell opens the notifications sheet (Needs you), so it is a live control.
  await expect(notifications).toBeEnabled()
  for (const [name, control, interactive] of [
    ['workspace selector', workspaceSelector, true],
    ['context toggle', contextToggle, true],
    ['Notifications', notifications, true],
    ['Tasks toggle', utilityToggle, true],
  ] as const) {
    await expect(control, `${name} renders at 390px`).toBeVisible()
    const hits = await control.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return {
        width: rect.width,
        height: rect.height,
        inViewport: rect.left >= 0 && rect.right <= window.innerWidth,
        samples: [0.05, 0.25, 0.5, 0.75, 0.95].map((fraction) => {
          const probe = document.elementFromPoint(
            rect.x + rect.width * fraction,
            rect.y + rect.height / 2
          )
          return probe === element || element.contains(probe)
        }),
      }
    })
    expect(hits.inViewport, `${name} stays inside the 390px viewport`).toBe(true)
    expect(
      Math.min(hits.width, hits.height),
      `${name} pointer target minimum`
    ).toBeGreaterThanOrEqual(24)
    if (interactive) {
      await expect(control, `${name} remains enabled at 390px`).toBeEnabled()
      expect(hits.samples, `${name} fully usable at 390px`).toEqual([true, true, true, true, true])
    }
  }

  // Also reject document-level overflow; the bounds assertions above catch
  // controls clipped by the workspace frame without creating a scrollbar.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  )
})

async function expectWorkspaceSwitcherChrome(selector: Locator) {
  const current = await selector.locator(':scope > span.truncate').innerText()
  await expect(selector).toHaveAccessibleName(workspaceSwitcherName(current))
  await expect
    .poll(
      () =>
        selector.evaluate((element) => {
          const mark = element.querySelector<HTMLElement>('.workspace-identity-mark')
          const caret = element.querySelector<SVGElement>(':scope > svg')
          const label = element.querySelector<HTMLElement>(':scope > span.truncate')
          if (!mark || !caret || !label) return false
          const button = element.getBoundingClientRect()
          const markBox = mark.getBoundingClientRect()
          const caretBox = caret.getBoundingClientRect()
          const style = getComputedStyle(element)
          const leftInset = parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)
          const rightInset = parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth)
          const gap = parseFloat(style.columnGap) || 0
          // The name gives way when the bar is tight (the switcher's container query hides it),
          // and the mark and caret then keep the one gap between them.
          const gaps = getComputedStyle(label).display === 'none' ? 1 : 2
          const required = markBox.width + caretBox.width + gaps * gap + leftInset + rightInset
          return (
            markBox.width > 0 &&
            caretBox.width > 0 &&
            button.width + 0.5 >= required &&
            markBox.left >= button.left + leftInset - 0.5 &&
            caretBox.right <= button.right - rightInset + 0.5 &&
            markBox.right + gaps * gap <= caretBox.left + 0.5 &&
            markBox.top >= button.top &&
            markBox.bottom <= button.bottom &&
            caretBox.top >= button.top &&
            caretBox.bottom <= button.bottom
          )
        }),
      {
        message:
          'Workspace mark and caret retain their own space, their gaps and padding, with the full accessible name',
      }
    )
    .toBe(true)
}

test('desktop workspace selector fits its navigation track before focus', async ({ page }) => {
  await mockConnectedWorkspace(page)
  const currentWorkspace = { ...workspace, name: 'Chat Visual Evidence' }
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        activeWorkspace: currentWorkspace,
        principal: { temporary: true, userId: 'user-e2e' },
        workspaces: [currentWorkspace, homeWorkspace],
      },
    })
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/?view=agent')
  const toolbar = page.getByLabel('ADEA toolbar')
  const navigation = toolbar.locator('[data-slot="shell-top-bar-leading"]')
  const selector = toolbar.locator('[data-slot="workspace-switcher"]')
  const toggle = toolbar.getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
  const sidebar = page.locator('[data-conventional-sidebar][data-contextual-sidebar="desktop"]')
  const title = toolbar.locator('[data-topbar-title]')
  await expect(sidebar).toHaveCount(1)

  // A pre-243px saved width is clamped; in-range values still restore exactly.
  for (const [rememberedWidth, appliedWidth] of [
    [null, null],
    [240, 243],
    [272, 272],
    [448, 448],
  ] as const) {
    await page.evaluate((width) => {
      if (width === null) localStorage.removeItem('adea:workspace-sidebar-width')
      else localStorage.setItem('adea:workspace-sidebar-width', String(width))
    }, rememberedWidth)
    await page.reload()
    if (appliedWidth !== null) {
      await expect
        .poll(() =>
          page
            .locator('.workspace-frame')
            .evaluate((element) =>
              getComputedStyle(element).getPropertyValue('--conventional-sidebar-width').trim()
            )
        )
        .toBe(`${appliedWidth}px`)
    }
    for (const fontSize of ['100%', '200%']) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = size
      }, fontSize)
      for (const open of [false, true]) {
        if ((await toggle.getAttribute('aria-expanded')) !== String(open)) await toggle.click()
        await expect(toggle).toHaveAttribute('aria-expanded', String(open))
        await expect(sidebar).toHaveAttribute('data-open', String(open))
        // Test resting content, not the shared focus-to-reveal fallback.
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        })
        await navigation.evaluate((element) => {
          element.scrollLeft = 0
        })
        await expect(title).toBeAttached()
        await expect
          .poll(
            () =>
              selector.evaluate((element) => {
                const button = element.getBoundingClientRect()
                const nav = element.closest('[data-slot="shell-top-bar-leading"]')!
                const port = nav.getBoundingClientRect()
                const titleBox = element
                  .closest('[data-slot="shell-top-bar"]')!
                  .querySelector('[data-topbar-title]')!
                  .getBoundingClientRect()
                const caret = element.querySelector(':scope > svg')!.getBoundingClientRect()
                const divider = document
                  .querySelector('[data-slot="shell-top-bar-divider"]')!
                  .getBoundingClientRect()
                return (
                  nav.scrollLeft === 0 &&
                  button.left >= port.left &&
                  button.right <= port.right &&
                  caret.left >= port.left &&
                  caret.right <= port.right &&
                  button.right <= titleBox.left &&
                  button.right <= divider.left &&
                  [0.05, 0.25, 0.5, 0.75, 0.95].every((fraction) => {
                    const hit = document.elementFromPoint(
                      button.x + button.width * fraction,
                      button.y + button.height / 2
                    )
                    return hit === element || element.contains(hit)
                  })
                )
              }),
            { message: `Resting selector and caret fit before focus, ${fontSize}, sidebar ${open}` }
          )
          .toBe(true)
        await expectWorkspaceSwitcherChrome(selector)
        await expect(selector).toHaveAccessibleName(workspaceSwitcherName(currentWorkspace.name))
        // The shared bar's divider sits on the sidebar's edge while it is open, so the
        // title follows the divider rather than holding one position.
        expect(
          await title.evaluate((element) => {
            const divider = document
              .querySelector('[data-slot="shell-top-bar-divider"]')!
              .getBoundingClientRect()
            return element.getBoundingClientRect().left >= divider.right
          })
        ).toBe(true)
      }
      await selector.focus()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('menu')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toBeHidden()
      await expect(selector).toBeFocused()
    }
  }
})

test('top bar reflows every control at phone widths with enlarged text', async ({ page }) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const toolbar = page.getByLabel('ADEA toolbar')
  const controls = [
    toolbar.getByRole('button', { name: 'Back', exact: true }),
    toolbar.getByRole('button', { name: 'Forward', exact: true }),
    toolbar.getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ }),
    toolbar.locator('[data-slot="workspace-switcher"]'),
    toolbar.getByRole('button', { name: 'Runtime resources', exact: true }),
    toolbar.getByRole('button', { name: 'Appearance settings', exact: true }),
    toolbar.getByRole('button', { name: /^Notifications(,|$)/ }),
    toolbar.getByRole('button', { name: /^(Expand|Collapse) tasks$/ }),
  ]

  // Restore normal text and desktop width too: a measured wrapped height must
  // shrink again rather than leaving empty header space or clipping the surface.
  for (const [width, fontSize] of [
    [320, '100%'],
    [320, '200%'],
    [390, '100%'],
    [390, '200%'],
    [1440, '200%'],
    [1440, '100%'],
  ] as const) {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size
    }, fontSize)
    for (const control of controls) {
      await expect(control).toBeVisible()
      await expect
        .poll(
          () =>
            control.evaluate((element) => {
              const rect = element.getBoundingClientRect()
              const bar = element.closest('[data-slot="shell-top-bar"]')!.getBoundingClientRect()
              return (
                rect.left >= 0 &&
                rect.right <= window.innerWidth &&
                rect.top >= bar.top &&
                rect.bottom <= bar.bottom &&
                Math.min(rect.width, rect.height) >= 24
              )
            }),
          { message: `Every toolbar control fits at ${width}px / ${fontSize}` }
        )
        .toBe(true)
      if (await control.isEnabled()) {
        await control.focus()
        await expect(control).toBeFocused()
        expect(
          await control.evaluate((element) => {
            const rect = element.getBoundingClientRect()
            return [0.05, 0.5, 0.95].every((fraction) => {
              const hit = document.elementFromPoint(
                rect.x + rect.width * fraction,
                rect.y + rect.height / 2
              )
              return hit === element || element.contains(hit)
            })
          })
        ).toBe(true)
      }
    }
    await expectWorkspaceSwitcherChrome(controls[3]!)
    await expect(toolbar.getByRole('button', { name: /^Notifications(,|$)/ })).toBeEnabled()
    await expect
      .poll(
        () =>
          toolbar.evaluate((element) => {
            const bar = element.getBoundingClientRect()
            const surface = element
              .closest('.workspace-frame')!
              .querySelector('.workspace-frame__surface')!
              .getBoundingClientRect()
            return (
              Math.abs(surface.top - bar.bottom) < 1 &&
              Math.abs(surface.bottom - window.innerHeight) < 1
            )
          }),
        { message: 'The content surface follows the actual header height' }
      )
      .toBe(true)
  }

  // Keyboard activation keeps the published controls and their host callbacks.
  const context = controls[2]!
  await context.focus()
  const wasExpanded = await context.getAttribute('aria-expanded')
  await page.keyboard.press('Enter')
  await expect(context).toHaveAttribute('aria-expanded', wasExpanded === 'true' ? 'false' : 'true')
  const selector = controls[3]!
  await selector.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toBeHidden()
  await expect(selector).toBeFocused()
  const utility = controls[7]!
  await utility.focus()
  const utilityWasExpanded = await utility.getAttribute('aria-expanded')
  await page.keyboard.press('Enter')
  await expect(utility).toHaveAttribute(
    'aria-expanded',
    utilityWasExpanded === 'true' ? 'false' : 'true'
  )
})

test('phone Dev toolbar retains its focus-aware action scroller with enlarged text', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=dev&devE2e=preserved')
  const toolbar = page.getByLabel('ADEA toolbar')
  const navigation = toolbar.locator('.workspace-topbar__content[data-dev-actions]')
  const paneMount = toolbar.locator('.workspace-topbar__view-actions')
  // The Dev mount holds the session tabs and no buttons: Files is on the sidebar's Files bar,
  // pane actions on each pane's own bar, and reopening a closed pane is a chord.
  await expect(paneMount.locator('button')).toHaveCount(0)
  const leading = [
    toolbar.getByRole('button', { name: 'Back', exact: true }),
    toolbar.getByRole('button', { name: 'Forward', exact: true }),
    toolbar.getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ }),
    toolbar.locator('[data-slot="workspace-switcher"]'),
  ]
  const trailing = [
    toolbar.getByRole('button', { name: 'Runtime resources', exact: true }),
    toolbar.getByRole('button', { name: 'Appearance settings', exact: true }),
    toolbar.getByRole('button', { name: /^Notifications(,|$)/ }),
    toolbar.getByRole('button', { name: /^(Expand|Collapse) utility sidebar$/ }),
  ]
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%'
    })
    await expect(navigation).toHaveCSS('overflow-x', 'auto')
    for (const control of [...leading, ...trailing]) {
      await expect(control).toBeVisible()
      // Published aria-disabled actions remain focusable to expose their state.
      await control.focus()
      await expect(control).toBeFocused()
      await expect
        .poll(
          () =>
            control.evaluate((element) => {
              const rect = element.getBoundingClientRect()
              const bar = element.closest('[data-slot="shell-top-bar"]')!.getBoundingClientRect()
              const port = element
                .closest('[data-slot="shell-top-bar-leading"]')
                ?.getBoundingClientRect()
              return (
                rect.left >= 0 &&
                rect.right <= window.innerWidth &&
                rect.top >= bar.top &&
                rect.bottom <= bar.bottom &&
                (!port || (rect.left >= port.left && rect.right <= port.right)) &&
                Math.min(rect.width, rect.height) >= 24
              )
            }),
          { message: 'Every actual visible Dev/leading/trailing control is reachable' }
        )
        .toBe(true)
      if (await control.isEnabled()) {
        expect(
          await control.evaluate((element) => {
            const rect = element.getBoundingClientRect()
            return [0.05, 0.5, 0.95].every((fraction) => {
              const hit = document.elementFromPoint(
                rect.x + rect.width * fraction,
                rect.y + rect.height / 2
              )
              return hit === element || element.contains(hit)
            })
          })
        ).toBe(true)
      }
    }
    await expectWorkspaceSwitcherChrome(leading[3]!)
    await expect(trailing[2]!).toBeEnabled()
    await expect
      .poll(() =>
        toolbar.evaluate((element) => {
          const surface = element
            .closest('.workspace-frame')!
            .querySelector('.workspace-frame__surface')!
          return (
            Math.abs(surface.getBoundingClientRect().top - element.getBoundingClientRect().bottom) <
            1
          )
        })
      )
      .toBe(true)
  }
})

test('optional apps open actual task and source control views without hiding the global rail', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  const library = page.getByRole('main', { name: 'App Library' })
  // This returning-user fixture explicitly enables Kanban for task navigation.
  await expect(library.getByRole('button', { name: 'Disable Kanban', exact: true })).toBeVisible()
  await library.getByRole('button', { name: 'Open Kanban', exact: true }).click()
  await expect(page).toHaveURL(/app=kanban/)
  await expect(page.locator('.conventional-workspace--board')).toBeVisible()
  // The board is a full-width app: no workspace sidebar beside it.
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Task board', exact: true })).toBeVisible()
  await expect(rail.getByRole('button', { name: 'Kanban', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  await library.getByRole('button', { name: 'Enable Source control', exact: true }).click()
  await library.getByRole('button', { name: 'Open Source control', exact: true }).click()
  await expect(page).toHaveURL(/app=source-control/)
  // The source control app needs the desktop runtime; the web build says so
  // instead of rendering an empty inbox.
  const sourceControl = page.getByRole('main', { name: 'Source control' })
  await expect(sourceControl).toBeVisible()
  await expect(sourceControl).toContainText('Source control needs ADEA Desktop')
  await expect(rail.getByRole('button', { name: 'Source control', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(page.getByRole('button', { name: 'Restore utility pane', exact: true })).toHaveCount(
    0
  )
})

test('all-off stale links remain in Library while enabling the first app', async ({ page }) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  const library = page.getByRole('main', { name: 'App Library' })
  for (const name of ['Virtual', 'Agent', 'Dev', 'Kanban'])
    await library.getByRole('button', { name: `Disable ${name}`, exact: true }).click()
  await page.goto('/?view=dev')
  await expect(page).toHaveURL(/app=library/)
  await library.getByRole('button', { name: 'Enable Agent', exact: true }).click()
  await expect(library).toBeVisible()
  await expect(library.getByRole('button', { name: 'Open Agent', exact: true })).toBeVisible()
  await library.getByRole('button', { name: 'Open Agent', exact: true }).click()
  await expect(page.locator('.conventional-workspace')).toBeVisible()
})

test('Kanban leaves the prior Agent surface intact and rail keyboard reorders persist until reset', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  const views = rail.getByRole('group', { name: 'Workspace views' })
  // Home is the rail's fixed first item; the views below it are the ones a person reorders.
  await expect(views.getByRole('button').first()).toHaveAttribute('aria-label', 'Home')
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
  // Alt+Arrow moves the focused rail view; the live region announces it.
  await views.getByRole('button', { name: 'Agent view', exact: true }).click()
  await page.keyboard.press('Alt+ArrowUp')
  await expect(rail.getByRole('status')).toHaveText('Agent moved to position 1 of 4')
  await expect(views.getByRole('button').nth(1)).toHaveAttribute('aria-label', 'Agent view')
  await page.reload()
  await expect(views.getByRole('button').nth(1)).toHaveAttribute('aria-label', 'Agent view')
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  const library = page.getByRole('main', { name: 'App Library' })
  await library.getByRole('button', { name: 'Open Kanban', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Kanban', exact: true })).toBeVisible()
  await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
  await expect(page.locator('.conventional-workspace')).toBeVisible()
  // The Agents panel selection persists through a debounced writer, so a
  // surface that reloaded quickly after the click restores the default
  // conversation view; open the panel deliberately instead of assuming.
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
  await rail.getByRole('button', { name: 'App Library', exact: true }).click()
  await library.getByRole('button', { name: 'Reset Navigation', exact: true }).click()
  await expect(views.getByRole('button').nth(1)).toHaveAttribute('aria-label', 'Agent view')
  // Reset restores core-only defaults; extras require an explicit opt-in.
  await expect(rail.getByRole('button', { name: 'Kanban', exact: true })).toHaveCount(0)
})

test('App Library drag and keyboard ordering shares rail placements and persists hidden apps', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent&app=library')
  const library = page.getByRole('main', { name: 'App Library' })
  const views = page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('group', { name: 'Workspace views' })

  const appOrder = () =>
    library
      .locator('.workspace-app-library__grid > [data-app-id]')
      .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute('data-app-id')))
  const railOrder = () =>
    views.locator('[data-row-id]').evaluateAll((items) =>
      items
        .map((item) => item.getAttribute('data-row-id'))
        .filter((rowId): rowId is string => rowId?.startsWith('rail-view:') === true)
        .map((rowId) => rowId.replace('rail-view:', ''))
    )
  const enabledAppOrder = () =>
    library
      .locator('.workspace-app-library__grid > [data-app-id][data-enabled="true"]')
      .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute('data-app-id')))

  await expect
    .poll(appOrder)
    .toEqual(['virtual', 'agent', 'dev', 'kanban', 'source-control', 'usage'])
  // An enabled-only filter must not replace the canonical order with its
  // partial list. Move Dev with a keyboard-activated shared ActionButton.
  await library.getByRole('button', { name: 'Show enabled only', exact: true }).click()
  await expect.poll(appOrder).toEqual(['virtual', 'agent', 'dev', 'kanban'])
  const moveDevLeft = library.getByRole('button', { name: 'Move Dev left', exact: true })
  await moveDevLeft.focus()
  await page.keyboard.press('Enter')
  await expect.poll(appOrder).toEqual(['virtual', 'dev', 'agent', 'kanban'])
  await expect(library.getByRole('button', { name: 'Move Dev left', exact: true })).toBeFocused()
  await expect(library.getByRole('status')).toHaveText('Dev moved to position 2 of 6')
  await library.getByRole('button', { name: 'Show enabled only', exact: true }).click()
  await expect
    .poll(appOrder)
    .toEqual(['virtual', 'dev', 'agent', 'kanban', 'source-control', 'usage'])
  await expect.poll(railOrder).toEqual(['virtual', 'dev', 'agent', 'kanban'])

  // Drag the optional, currently hidden app before Virtual. Reordering keeps
  // it hidden until the explicit Enable action and retains the remaining apps.
  const sourceTile = library.locator('[data-app-id="source-control"]')
  const sourceGrip = sourceTile.getByRole('button', {
    name: 'Drag Source control to reorder',
    exact: true,
  })
  await sourceTile.hover()
  await expect(sourceGrip).toBeVisible()
  await sourceGrip.click({ trial: true })
  await sourceGrip.dragTo(library.locator('[data-app-id="virtual"]'), {
    targetPosition: { x: 1, y: 24 },
  })
  await expect
    .poll(appOrder)
    .toEqual(['source-control', 'virtual', 'dev', 'agent', 'kanban', 'usage'])
  await expect(
    library.getByRole('button', { name: 'Enable Source control', exact: true })
  ).toBeVisible()
  await expect.poll(railOrder).toEqual(['virtual', 'dev', 'agent', 'kanban'])

  await library.getByRole('button', { name: 'Enable Source control', exact: true }).click()
  await expect
    .poll(async () => ({ enabledApps: await enabledAppOrder(), rail: await railOrder() }))
    .toEqual({
      enabledApps: ['source-control', 'virtual', 'dev', 'agent', 'kanban'],
      rail: ['source-control', 'virtual', 'dev', 'agent', 'kanban'],
    })
  await page.reload()
  await expect(library).toBeVisible()
  await expect
    .poll(appOrder)
    .toEqual(['source-control', 'virtual', 'dev', 'agent', 'kanban', 'usage'])
  await expect(
    library.getByRole('button', { name: 'Disable Source control', exact: true })
  ).toBeVisible()
  await expect
    .poll(async () => ({ enabledApps: await enabledAppOrder(), rail: await railOrder() }))
    .toEqual({
      enabledApps: ['source-control', 'virtual', 'dev', 'agent', 'kanban'],
      rail: ['source-control', 'virtual', 'dev', 'agent', 'kanban'],
    })
})

test('App Library reorder actions are visible and operable on touch devices', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  })

  try {
    const page = await context.newPage()
    await mockConnectedWorkspace(page)
    await page.goto('/?view=agent&app=library')
    const library = page.getByRole('main', { name: 'App Library' })
    expect(
      await page.evaluate(
        () => matchMedia('(hover: none)').matches || matchMedia('(pointer: coarse)').matches
      )
    ).toBe(true)
    const appOrder = () =>
      library
        .locator('.workspace-app-library__grid > [data-app-id]')
        .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute('data-app-id')))

    const devTile = library.locator('[data-app-id="dev"]')
    const moveDevLeft = devTile.getByRole('button', { name: 'Move Dev left', exact: true })
    await expect(moveDevLeft).toBeVisible()
    await expect(moveDevLeft).toHaveCSS('pointer-events', 'auto')
    await expect
      .poll(appOrder)
      .toEqual(['virtual', 'agent', 'dev', 'kanban', 'source-control', 'usage'])

    await moveDevLeft.tap()
    await expect
      .poll(appOrder)
      .toEqual(['virtual', 'dev', 'agent', 'kanban', 'source-control', 'usage'])
  } finally {
    await context.close()
  }
})

test('Rail drag-and-drop reorders views across disabled apps and persists after reload', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent&app=library')
  const library = page.getByRole('main', { name: 'App Library' })
  const views = page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('group', { name: 'Workspace views' })
  await expect(
    library.getByRole('button', { name: 'Move Virtual left', exact: true })
  ).toBeVisible()
  await library.getByRole('button', { name: 'Disable Agent', exact: true }).click()
  // Dropping on the upper half of a row inserts before it, the lower half after.
  await views
    .getByRole('button', { name: 'Dev view', exact: true })
    .dragTo(views.getByRole('button', { name: 'Virtual view', exact: true }), {
      targetPosition: { x: 24, y: 4 },
    })
  await expect(views.getByRole('button').nth(1)).toHaveAttribute('aria-label', 'Dev view')
  await views
    .getByRole('button', { name: 'Dev view', exact: true })
    .dragTo(views.getByRole('button', { name: 'Virtual view', exact: true }), {
      targetPosition: { x: 24, y: 28 },
    })
  await expect(views.getByRole('button').nth(1)).toHaveAttribute('aria-label', 'Virtual view')
  await page.reload()
  await expect(views.getByRole('button').nth(1)).toHaveAttribute('aria-label', 'Virtual view')
  await library.getByRole('button', { name: 'Enable Agent', exact: true }).click()
  await expect(views.getByRole('button').nth(3)).toHaveAttribute('aria-label', 'Agent view')
})

test('themed shell and Library remain usable across desktop and narrow layouts', async ({
  page,
}, testInfo) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent&app=library')
  const library = page.getByRole('main', { name: 'App Library' })
  const toolbar = page.getByLabel('ADEA toolbar')
  await expect(library).toBeVisible()
  const light = await toolbar.evaluate((element) => getComputedStyle(element).backgroundColor)
  await page.screenshot({ path: testInfo.outputPath('library-light-desktop.png') })
  await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
  const appearance = page.getByRole('dialog', { name: 'Appearance', exact: true })
  await appearance
    .getByRole('radiogroup', { name: 'Appearance mode', exact: true })
    .getByText('Dark', { exact: true })
    .click()
  await appearance.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(appearance).toBeHidden()
  await expect(page.locator('html')).toHaveClass(/dark/)
  const dark = await toolbar.evaluate((element) => getComputedStyle(element).backgroundColor)
  expect(dark).not.toBe(light)
  await page.screenshot({ path: testInfo.outputPath('library-dark-desktop.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(library.getByRole('searchbox', { name: 'Search apps', exact: true })).toBeVisible()
  // Park the pointer off-page so no hover tooltip from the settings flow is
  // captured over the page content.
  await page.mouse.move(0, 0)
  await page.screenshot({ path: testInfo.outputPath('library-dark-mobile.png') })
  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'Virtual view', exact: true })
    .click()
  // The shared navigation stays closed across view switches below 48rem —
  // reopen it through the top-bar toggle, then check the modal dismissal
  // contract before measuring the horizontal overflow.
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeHidden()
  await toolbar.getByRole('button', { name: 'Expand contextual sidebar', exact: true }).click()
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeHidden()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  )
  await page.screenshot({ path: testInfo.outputPath('virtual-dark-mobile.png') })
})

test('integrated chrome stays keyboard-operable under reduced motion and transparency', async ({
  page,
}, testInfo) => {
  await mockConnectedWorkspace(page)
  // Reduced settings are OS-level choices. Emulate both before the app mounts
  // so every stylesheet resolves under them, then operate the integrated bar
  // and the Library by keyboard alone. The captures are evidence artifacts,
  // not pixel baselines: the visual lane owns regression baselines.
  await page.emulateMedia({ reducedMotion: 'reduce', reducedTransparency: 'reduce' })
  await page.goto('/?view=agent')
  const toolbar = page.getByLabel('ADEA toolbar')
  await expect(toolbar).toBeVisible()
  // The OS backstops hold: frost clamps to an opaque surface and the
  // workspace surface collapses its motion to the near-zero duration the
  // reduced-motion rule imposes.
  expect(
    await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--surface-alpha').trim()
    )
  ).toBe('1')
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  await expect(sidebar).toBeVisible()
  // Chromium serializes 0.01ms as "1e-05s"; compare the duration, not the
  // engine's string form.
  const transitionSeconds = await sidebar.evaluate(
    (element) => Number.parseFloat(getComputedStyle(element).transitionDuration) || Number.NaN
  )
  expect(transitionSeconds).toBeCloseTo(0.00001, 6)

  // Keyboard-only chrome operation: collapse and reopen the contextual
  // sidebar from the integrated bar without touching the pointer.
  const collapse = toolbar.getByRole('button', { name: 'Collapse contextual sidebar' })
  await collapse.focus()
  await page.keyboard.press('Enter')
  await expect(sidebar).toBeHidden()
  const expand = toolbar.getByRole('button', { name: 'Expand contextual sidebar' })
  await expect(expand).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(sidebar).toBeVisible()
  await page.mouse.move(0, 0)
  await page.screenshot({ path: testInfo.outputPath('chat-reduced-settings-desktop.png') })

  // The Library opens from the rail by keyboard and stays operable.
  const libraryButton = page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'App Library', exact: true })
  await libraryButton.focus()
  await page.keyboard.press('Enter')
  const library = page.getByRole('main', { name: 'App Library' })
  await expect(library).toBeVisible()
  await expect(library.getByRole('searchbox', { name: 'Search apps', exact: true })).toBeVisible()
  await page.mouse.move(0, 0)
  await page.screenshot({ path: testInfo.outputPath('library-reduced-settings-desktop.png') })
})

test('Chat conversation surface follows the shared light and dark theme background', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  const surface = page.locator('#workspace-main')
  await expect(surface).toBeVisible()
  for (const mode of ['Light', 'Dark']) {
    await page.getByRole('button', { name: 'Appearance settings', exact: true }).click()
    const appearance = page.getByRole('dialog', { name: 'Appearance', exact: true })
    await appearance
      .getByRole('radiogroup', { name: 'Appearance mode', exact: true })
      .getByText(mode, { exact: true })
      .click()
    // Saving with nothing changed only dismisses the panel, so Save is always available.
    await appearance.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(appearance).toBeHidden()
    await expect(page.locator('html')).toHaveAttribute('data-appearance', mode.toLowerCase())
    const colors = await surface.evaluate((element) => ({
      conversation: getComputedStyle(element).backgroundColor,
      workspace: getComputedStyle(element.closest('.conventional-workspace')!).backgroundColor,
    }))
    expect(colors.conversation).toBe(colors.workspace)
  }
})

test('repeated Chat and Library transitions release workspace event listeners', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const tracked = new Set(['hashchange', 'online', 'offline', 'keydown'])
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
    const originalAdd = window.addEventListener.bind(window)
    const originalRemove = window.removeEventListener.bind(window)
    window.addEventListener = (type, listener, options) => {
      if (listener && tracked.has(type)) {
        const id = type + ':' + Boolean(typeof options === 'boolean' ? options : options?.capture)
        const entries = listeners.get(id) ?? new Set<EventListenerOrEventListenerObject>()
        entries.add(listener)
        listeners.set(id, entries)
        if (typeof options === 'object' && options.signal) {
          options.signal.addEventListener('abort', () => entries.delete(listener), { once: true })
        }
      }
      originalAdd(type, listener, options)
    }
    window.removeEventListener = (type, listener, options) => {
      const id = type + ':' + Boolean(typeof options === 'boolean' ? options : options?.capture)
      if (listener) listeners.get(id)?.delete(listener)
      originalRemove(type, listener, options)
    }
    Object.defineProperty(window, 'workspaceListenerCounts', {
      value: () => Object.fromEntries([...listeners].map(([id, entries]) => [id, entries.size])),
    })
  })
  await mockWorkspace(page)
  // Machine settings installs a single document-lifetime listener when its lazy
  // chunk loads. Make that load explicit before counting view-owned listeners.
  await page.goto('/?view=agent#settings/machines')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(settings.getByRole('heading', { name: 'Your machines', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
  const cycle = async () => {
    await rail.getByRole('button', { name: 'App Library', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'App Library', exact: true })).toBeVisible()
    await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
    await expect(page.getByRole('complementary', { name: 'Workspace navigation' })).toBeVisible()
  }
  // Warm lazy destinations once before comparing retained listeners.
  await cycle()
  const counts = () =>
    page.evaluate(() => {
      const read = Reflect.get(window, 'workspaceListenerCounts')
      if (typeof read !== 'function') throw new Error('Listener instrumentation is missing')
      return read()
    })
  const baseline = await counts()
  for (let check = 0; check < 2; check += 1) {
    await cycle()
    await expect.poll(counts).toEqual(baseline)
  }
})

test('App Library tiles retain readable content and actions in narrow and enlarged layouts', async ({
  page,
}) => {
  await mockConnectedWorkspace(page)
  await page.goto('/?view=agent')
  await page
    .getByRole('navigation', { name: 'ADEA navigation' })
    .getByRole('button', { name: 'App Library', exact: true })
    .click()
  const library = page.getByRole('main', { name: 'App Library' })
  await expect(library).toBeVisible()
  const tiles = library.locator('[class~="workspace-app-library__tile"]')
  await expect(tiles.first()).toBeVisible()
  for (const scale of [1, 2]) {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate((factor) => {
      document.documentElement.style.fontSize = `${16 * factor}px`
    }, scale)
    const bounds = await tiles.evaluateAll((elements) =>
      elements.map((element) => {
        const tile = element.getBoundingClientRect()
        const media = element
          .querySelector('[class*="workspace-app-library__tile-media"]')
          ?.getBoundingClientRect()
        const name = element
          .querySelector('[class*="workspace-app-library__tile-name"], [data-tile-open]')
          ?.getBoundingClientRect()
        const controls = Array.from(element.querySelectorAll('button')).map((button) =>
          button.getBoundingClientRect()
        )
        return {
          // The tile is a vertical stack: the name sits below the icon mark
          // and stays readable, and every control — the corner toggle and the
          // open action — remains inside the tile at both font scales.
          nameBelowMedia: !!media && !!name && name.top >= media.bottom - 1 && name.width >= 24,
          controlsContained: controls.every(
            (control) =>
              control.left >= tile.left - 1 &&
              control.right <= tile.right + 1 &&
              control.top >= tile.top - 1 &&
              control.bottom <= tile.bottom + 1
          ),
        }
      })
    )
    expect(bounds.length).toBeGreaterThan(0)
    for (const tile of bounds) {
      expect(tile.nameBelowMedia).toBe(true)
      expect(tile.controlsContained).toBe(true)
    }
  }
})

test('workspace navigation captures full-height pointer resizing and persists the width', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.setViewportSize({ width: 1280, height: 840 })
  await page.goto('/?view=agent')
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
  const handle = page.getByRole('separator', { name: 'Resize workspace navigation' })
  await expect(sidebar).toBeVisible()
  const before = await sidebar.evaluate((element) => element.getBoundingClientRect().width)
  const box = (await handle.boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 3
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect(handle).toHaveAttribute('data-dragging', '')
  await page.mouse.move(x + 80, y, { steps: 6 })
  await expect
    .poll(() => sidebar.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThan(before + 60)
  await page.mouse.up()
  await expect(handle).not.toHaveAttribute('data-dragging', '')
  const resized = await sidebar.evaluate((element) => element.getBoundingClientRect().width)
  await page.reload()
  await expect(sidebar).toBeVisible()
  await expect
    .poll(() => sidebar.evaluate((element) => element.getBoundingClientRect().width))
    .toBe(resized)
})

test('the contextual sidebar toggle hides while the chat shell renders its bootstrap fallback', async ({
  page,
}) => {
  // Mirror of the trailing-slot rule: a control with nothing to control is
  // noise. While the shell's bootstrap is pending or failed, the frame keeps
  // its top bar but mounts no contextual sidebar, so the toggle hides instead
  // of advertising a collapse that cannot happen.
  const toggle = () =>
    page
      .getByRole('button', { name: 'Collapse contextual sidebar' })
      .or(page.getByRole('button', { name: 'Expand contextual sidebar' }))

  let releaseBootstrap!: (response: { status: number; body?: string }) => void
  const bootstrapHeld = new Promise<{ status: number; body?: string }>((resolve) => {
    releaseBootstrap = resolve
  })
  await page.route('**/api/workspaces/bootstrap', async (route) => {
    const response = await bootstrapHeld
    await route.fulfill({
      contentType: 'application/json',
      status: response.status,
      ...(response.body ? { body: response.body } : {}),
    })
  })
  await page.goto('/?view=agent')

  // Pending bootstrap: the workspace holds its place, no sidebar, no toggle.
  await expect(openingWorkspace(page)).toBeVisible()
  await expect(toggle()).toHaveCount(0)

  // Failed bootstrap: the error state renders, still no sidebar, no toggle.
  releaseBootstrap({ status: 500, body: 'bootstrap refused' })
  await expect(appAlert(page)).toContainText('Could not open the workspace.')
  await expect(toggle()).toHaveCount(0)

  // Released bootstrap: the workspace mounts with its sidebar, and exactly
  // one contextual control returns.
  await page.unroute('**/api/workspaces/bootstrap')
  await mockWorkspace(page)
  await page.reload()
  await expect(workspaceNav(page)).toBeVisible()
  await expect(toggle()).toHaveCount(1)
})

// #1383 qualification: an open direct conversation in Agent view, held to the
// same accessibility, keyboard, narrow-layout and motion bar as the Dev chat
// canvas. Assertions stay on roles and names; message-row markup is not pinned.
const directTranscript = (page: Page) =>
  page.locator('#workspace-main').getByLabel(/ message history$/)
const directComposer = (page: Page) => page.getByRole('region', { name: 'Message composer' })
const tasksToggle = (page: Page) =>
  page.getByLabel('ADEA toolbar').getByRole('button', { name: /^(Expand|Collapse) tasks$/ })

async function openDirectConversation(
  page: Page,
  options: {
    theme?: 'light' | 'dark'
    width?: number
    lateKey?: boolean
    /** Routes registered after the workspace mock, so they answer first. */
    routes?: (page: Page) => Promise<void>
  } = {}
) {
  const theme = options.theme ?? 'light'
  await mockWorkspace(page)
  await options.routes?.(page)
  // The keyring answers late, so the first page is listed before this browser holds the key.
  if (options.lateKey)
    await page.route('**/api/v1/workspaces/*/relay/keyring', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2500))
      await route.fallback()
    })
  // Runs after the helper's own init script, so the stored mode is this theme.
  await page.addInitScript((selected: string) => {
    localStorage.setItem('appearance', JSON.stringify({ version: 2, mode: selected }))
  }, theme)
  await page.emulateMedia({ colorScheme: theme })
  await page.setViewportSize({ width: options.width ?? 1280, height: 800 })
  await page.goto('/?view=agent')
  await workspaceNav(page).getByRole('button', { name: 'Research Agent', exact: true }).click()
  await expect(
    page.locator('#workspace-main').getByRole('heading', { name: 'Research Agent', level: 1 })
  ).toBeVisible()
  await expect(directTranscript(page)).toBeVisible()
  await expect(directTranscript(page)).toContainText('Private planning with Research Agent.')
  await expect(directComposer(page).getByRole('textbox', { name: 'Message' })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-appearance', theme)
}

/** Longest animation or transition in a region, in seconds, and how many animations never end. */
const regionMotion = (region: Locator) =>
  region.evaluate((root) => {
    let longest = 0
    let endless = 0
    for (const node of [root, ...root.querySelectorAll('*')]) {
      const style = getComputedStyle(node)
      const animated = style.animationName !== 'none'
      const durations = [
        ...(animated ? style.animationDuration.split(',') : []),
        ...style.transitionDuration.split(','),
      ]
      for (const part of durations) longest = Math.max(longest, Number.parseFloat(part) || 0)
      if (animated && style.animationIterationCount.includes('infinite')) endless += 1
    }
    return { longest, endless, scrollBehavior: getComputedStyle(root).scrollBehavior }
  })

test.describe('an open direct conversation in Agent view', () => {
  test('a body listed before the content key arrived opens once it does', async ({ page }) => {
    await openDirectConversation(page, { lateKey: true })
  })

  for (const theme of ['light', 'dark'] as const) {
    test(`no serious accessibility violations with the conversation open (${theme})`, async ({
      page,
    }) => {
      await openDirectConversation(page, { theme })
      await expect(page.getByRole('complementary', { name: 'Tasks' })).toBeVisible()
      await page.addScriptTag({ content: axe.source })
      const violations = await page.evaluate(async () => {
        const runner = (
          window as unknown as {
            axe: {
              run: (c: Element) => Promise<{
                violations: Array<{
                  id: string
                  impact: string | null
                  nodes: Array<{ target: unknown[] }>
                }>
              }>
            }
          }
        ).axe
        const result = await runner.run(document.body)
        return result.violations
          .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
          .map((violation) => ({
            id: violation.id,
            targets: violation.nodes.map((node) => node.target.join(' ')),
          }))
      })
      expect(violations).toEqual([])
    })
  }

  test('keyboard: sidebar, transcript, composer and the Tasks toggle in order, with no trap', async ({
    page,
  }) => {
    await openDirectConversation(page)
    const sidebarRow = workspaceNav(page).getByRole('button', {
      name: 'Research Agent',
      exact: true,
    })
    const message = directComposer(page).getByRole('textbox', { name: 'Message' })
    const stops = [sidebarRow, directTranscript(page), message, tasksToggle(page)]
    const handles = await Promise.all(stops.map((stop) => stop.elementHandle()))
    const focusedStop = () =>
      page.evaluate(
        (elements) => elements.findIndex((element) => element === document.activeElement),
        handles
      )

    await sidebarRow.focus()
    await expect(sidebarRow).toBeFocused()
    // Tab forward: each stop is reached after the one before it, and focus keeps
    // moving (never parks on one element) until it has gone all the way round.
    const reached: number[] = [0]
    let previous = await page.evaluateHandle(() => document.activeElement)
    let repeats = 0
    for (let press = 0; press < 80 && reached.length < stops.length + 1; press += 1) {
      await page.keyboard.press('Tab')
      const current = await page.evaluateHandle(() => document.activeElement)
      const same = await page.evaluate(([a, b]) => a === b, [current, previous])
      repeats = same ? repeats + 1 : 0
      expect(repeats, 'Tab keeps moving focus').toBeLessThan(2)
      previous = current
      const index = await focusedStop()
      if (index === -1) continue
      const expected = reached.length % stops.length
      if (index === expected) reached.push(index)
    }
    expect(reached, 'sidebar → transcript → composer → Tasks toggle → back to the sidebar').toEqual(
      [0, 1, 2, 3, 0]
    )

    // Shift+Tab walks back out of the composer the way it came.
    await message.focus()
    await page.keyboard.press('Shift+Tab')
    await expect(message).not.toBeFocused()
    for (let press = 0; press < 20 && (await focusedStop()) !== 1; press += 1) {
      await page.keyboard.press('Shift+Tab')
    }
    expect(await focusedStop()).toBe(1)

    // The Tasks toggle works from the keyboard and keeps focus.
    const toggle = tasksToggle(page)
    await toggle.focus()
    await expect(toggle).toHaveAccessibleName('Collapse tasks')
    await page.keyboard.press('Enter')
    await expect(toggle).toHaveAccessibleName('Expand tasks')
    await expect(toggle).toBeFocused()
    await expect(page.getByRole('complementary', { name: 'Tasks' })).toBeHidden()
    await page.keyboard.press('Enter')
    await expect(toggle).toHaveAccessibleName('Collapse tasks')
    await expect(page.getByRole('complementary', { name: 'Tasks' })).toBeVisible()
  })

  test('a 320px viewport: the transcript and composer do not scroll sideways', async ({ page }) => {
    await openDirectConversation(page)
    await page.setViewportSize({ width: 320, height: 800 })
    for (const [name, region] of [
      ['transcript', directTranscript(page)],
      ['composer', directComposer(page)],
    ] as const) {
      await expect(region, `${name} is shown at 320px`).toBeVisible()
      const box = await region.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return {
          overflow: element.scrollWidth - element.clientWidth,
          left: rect.left,
          right: rect.right,
        }
      })
      expect(box.overflow, `${name} has no horizontal scroll`).toBeLessThanOrEqual(1)
      expect(box.left, `${name} starts inside the viewport`).toBeGreaterThanOrEqual(-1)
      expect(box.right, `${name} ends inside the viewport`).toBeLessThanOrEqual(321)
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true)
  })

  test('reduced motion: the conversation and Tasks neither animate nor smooth-scroll', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openDirectConversation(page)
    const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
    for (const [name, region] of [
      ['transcript', directTranscript(page)],
      ['composer', directComposer(page)],
      ['Tasks', tasksPanel],
    ] as const) {
      const measured = await regionMotion(region)
      expect(measured.endless, `${name} has no endless animation`).toBe(0)
      expect(measured.longest, `${name} motion collapses to near zero`).toBeLessThanOrEqual(0.01)
      expect(measured.scrollBehavior, `${name} does not smooth-scroll`).not.toBe('smooth')
    }
    // Closing and reopening Tasks runs no animation a reader would see.
    await tasksToggle(page).click()
    await expect(tasksPanel).toBeHidden()
    await tasksToggle(page).click()
    await expect(tasksPanel).toBeVisible()
    const running = await page.evaluate(() =>
      document
        .getAnimations()
        .map((animation) => Number(animation.effect?.getComputedTiming().duration) || 0)
        .filter((duration) => duration > 10)
    )
    expect(running).toEqual([])
  })
})

test.describe("Tasks in Agent view gives the workspace's tasks at a glance", () => {
  test('tasks are grouped by what needs the person, and one opens to its steps', async ({
    page,
  }) => {
    await openDirectConversation(page)
    const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
    await expect(tasksPanel).toBeVisible()
    // Both fixture tasks wait to start: On hold, with their titles on one line.
    const rows = tasksPanel.locator('[data-task-row]')
    await expect(rows).toHaveCount(2)
    await expect(tasksPanel.locator('[data-task-row="task-launch"]')).toContainText('On hold')
    await expect(tasksPanel.getByRole('button', { name: /^Important · 2/ })).toBeVisible()

    await tasksPanel.locator('[data-task-row="task-launch"]').click()
    await expect(tasksPanel.getByRole('heading', { name: 'Launch planning' })).toBeVisible()
    await expect(tasksPanel.getByRole('region', { name: 'Steps' })).toContainText(
      'No steps yet. They appear once the agent starts.'
    )
    await tasksPanel.getByRole('button', { name: 'All tasks' }).click()
    await expect(rows).toHaveCount(2)
  })

  test('the expand button opens Tasks at full size beside nothing else', async ({ page }) => {
    await openDirectConversation(page)
    const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
    await tasksPanel.getByRole('button', { name: 'Expand tasks to full size' }).click()
    await expect(tasksPanel).toHaveAttribute('data-expanded', '')
    await expect(tasksPanel.getByText('Pick a task to see its steps.')).toBeVisible()
    await tasksPanel.getByRole('button', { name: 'Collapse tasks to the sidebar' }).click()
    await expect(tasksPanel).not.toHaveAttribute('data-expanded', '')
  })

  test('a failed read says so and Retry recovers it', async ({ page }) => {
    let fail = true
    await openDirectConversation(page, {
      routes: (routed) =>
        routed.route('**/api/v1/workspaces/*/tasks', (route) =>
          fail
            ? route.fulfill({ status: 503, contentType: 'application/json', json: {} })
            : route.fallback()
        ),
    })
    const tasksPanel = page.getByRole('complementary', { name: 'Tasks' })
    await expect(
      tasksPanel.getByRole('status').filter({ hasText: 'Tasks could not be read right now.' })
    ).toBeVisible()
    fail = false
    await tasksPanel.getByRole('button', { name: 'Retry' }).click()
    await expect(tasksPanel.locator('[data-task-row]')).toHaveCount(2)
  })
})

test('an unreachable workspace with no account says so and Try again reaches it', async ({
  page,
}) => {
  let bootstraps = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/workspaces/bootstrap')) bootstraps += 1
  })
  await page.route('**/api/**', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
      status: 401,
    })
  )
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/')
  // Nothing is known about the workspace, so nothing of it is drawn: the window says it could
  // not open, and the settings chord has nothing to open over it.
  const failure = appAlert(page).filter({ hasText: 'Could not open the workspace.' })
  await expect(failure).toBeVisible({ timeout: 30_000 })
  await expect(page.getByLabel('ADEA toolbar')).toHaveCount(0)
  for (const chord of ['Meta+,', 'Control+,']) {
    await page.keyboard.press(chord)
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0)
    await expect(failure).toBeVisible()
  }
  // Once Adea answers, Try again opens the workspace without a reload.
  await page.unroute('**/api/**')
  await mockConnectedWorkspace(page)
  const before = bootstraps
  await failure.getByRole('button', { name: 'Try again', exact: true }).click()
  await expect(page.getByLabel('ADEA toolbar')).toBeVisible()
  expect(bootstraps).toBeGreaterThan(before)
  expect(errors).toEqual([])
})

test('the settings chord opens Settings from the keyboard and leaves the page responsive', async ({
  page,
}) => {
  await mockWorkspace(page)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/')
  await expect(page.getByLabel('ADEA toolbar')).toBeVisible()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  for (const chord of ['Meta+,', 'Control+,']) {
    await page.keyboard.press(chord)
    await expect(settings).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
  }
  expect(await page.evaluate(() => 1 + 1)).toBe(2)
  expect(errors).toEqual([])
})

test('workspace search distinguishes encoded punctuation from literal escape-like IDs', async ({
  page,
}) => {
  await mockWorkspace(page)
  await page.route('**/api/v1/workspaces/**/search*', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        results: [
          {
            id: 'report:42',
            kind: 'artifact',
            label: 'Collision report one',
            secondary: 'text/plain',
            workspaceId: workspace.id,
          },
          {
            id: 'report_3A42',
            kind: 'artifact',
            label: 'Collision report two',
            secondary: 'text/plain',
            workspaceId: workspace.id,
          },
        ],
      },
    })
  )
  await page.goto('/')
  await openProjectConversation(page, 'Product')
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: 'Search workspace' })
  const input = dialog.getByRole('combobox', { name: 'Search workspace' })
  await input.fill('Collision report')
  const first = dialog.getByRole('option', { name: 'Collision report one text/plain', exact: true })
  const second = dialog.getByRole('option', {
    name: 'Collision report two text/plain',
    exact: true,
  })
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  await expect(first).toHaveAttribute('aria-selected', 'true')
  await input.press('ArrowDown')
  await expect(second).toHaveAttribute('aria-selected', 'true')
  await expect(first).toHaveAttribute('aria-selected', 'false')
  expect(await input.getAttribute('aria-activedescendant')).toBe(await second.getAttribute('id'))
})

/**
 * Routes that answer a direct conversation's "Add people or agents" save the way the server does:
 * the same channel comes back as a group holding its members and the selection, and the channel
 * list serves it from then on. Every POST body and its version header is recorded.
 */
async function mockAddPeople(
  page: Page,
  role: 'admin' | 'member',
  options: { projectId?: string } = {}
) {
  // A conversation filed in a project keeps it when it becomes a group, as the server does.
  const listed = channels.map((channel) =>
    channel.id === 'channel-agent' && options.projectId
      ? { ...channel, projectId: options.projectId }
      : { ...channel }
  ) as Record<string, unknown>[]
  const saves: { body: unknown; ifMatch: string | undefined }[] = []
  await page.route('**/api/v1/workspaces/*/members', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          contentType: 'application/json',
          json: {
            members: [
              { userId: user.userId, displayName: 'E2E Owner', role },
              { userId: 'user-collaborator', displayName: 'Collaborator', role: 'member' },
            ],
          },
        })
      : route.fallback()
  )
  // By path: the channel list is read a page at a time (`channels?limit=…`).
  await page.route(
    (url) => /^\/api\/v1\/workspaces\/[^/]+\/channels$/.test(url.pathname),
    (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ contentType: 'application/json', json: listed })
        : route.fallback()
  )
  await page.route('**/api/v1/workspaces/*/channels/channel-agent/participants', async (route) => {
    const body = route.request().postDataJSON() as { selection: { humans: string[] } }
    saves.push({ body, ifMatch: route.request().headers()['if-match'] })
    const index = listed.findIndex(({ id }) => id === 'channel-agent')
    const { agentId: _agentId, ...rest } = listed[index]!
    const group = {
      ...rest,
      kind: 'group',
      participants: [
        user,
        agentPrincipal,
        ...body.selection.humans
          .filter((userId) => userId !== user.userId)
          .map((userId) => ({ kind: 'user', userId })),
      ],
      version: 3,
    }
    listed[index] = group
    await route.fulfill({ contentType: 'application/json', json: { channel: group } })
  })
  return saves
}

const addPeopleAction = (page: Page) =>
  page
    .locator('#workspace-main header')
    .getByRole('button', { name: 'Add people or agents', exact: true })

test('adding people to a direct conversation turns it into a group in place', async ({ page }) => {
  let saves: Awaited<ReturnType<typeof mockAddPeople>> = []
  await openDirectConversation(page, {
    routes: async (target) => {
      saves = await mockAddPeople(target, 'admin')
    },
  })
  await expect(page.locator('#workspace-main').getByText('Direct Conversation')).toBeVisible()
  await addPeopleAction(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add people or agents to Direct conversation' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('This conversation becomes a group.')
  // The conversation's members are listed and kept; only people not in it are offered.
  await expect(
    dialog.getByRole('list', { name: 'Participants' }).getByRole('listitem')
  ).toHaveCount(2)
  await expect(dialog.getByRole('button', { name: /^Options for/ })).toHaveCount(0)
  await dialog.locator('[data-audience-people]').getByText('Collaborator', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Add 1', exact: true }).click()

  await expect(dialog).toBeHidden()
  expect(saves).toHaveLength(1)
  expect(saves[0]!.ifMatch).toBe('1')
  expect(saves[0]!.body).toEqual({
    selection: {
      agents: [{ agentId: 'agent-research', workspaceId: workspace.id }],
      humans: expect.arrayContaining([user.userId, 'user-collaborator']),
    },
  })
  // Same conversation, same history, now shown as a group with its own Manage entry.
  const main = page.locator('#workspace-main')
  await expect(main.getByText('Group conversation', { exact: true })).toBeVisible()
  await expect(directTranscript(page)).toContainText('Private planning with Research Agent.')
  await expect(main.getByRole('button', { name: 'Manage group' })).toBeVisible()
  await expect(addPeopleAction(page)).toHaveCount(0)
  await expect(
    workspaceNav(page).getByRole('button', { name: 'Direct conversation', exact: true })
  ).toBeVisible()
  await expect(
    workspaceNav(page).getByRole('button', { name: 'Research Agent', exact: true })
  ).toHaveCount(0)
})

test('a direct conversation filed in a project becomes a group that keeps the project', async ({
  page,
}) => {
  let saves: Awaited<ReturnType<typeof mockAddPeople>> = []
  await openDirectConversation(page, {
    routes: async (target) => {
      saves = await mockAddPeople(target, 'admin', { projectId: 'project-product' })
    },
  })
  // The header offers adding people to a conversation in a project too.
  await addPeopleAction(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add people or agents to Direct conversation' })
  await dialog.locator('[data-audience-people]').getByText('Collaborator', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Add 1', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(saves).toHaveLength(1)
  // The save names only the selection; the project is the conversation's and stays with it.
  expect(Object.keys(saves[0]!.body as object)).toEqual(['selection'])
  await expect(
    page.locator('#workspace-main').getByText('Group conversation', { exact: true })
  ).toBeVisible()
})

test('a member who cannot manage groups cannot add people to a direct conversation', async ({
  page,
}) => {
  let saves: Awaited<ReturnType<typeof mockAddPeople>> = []
  await openDirectConversation(page, {
    routes: async (target) => {
      saves = await mockAddPeople(target, 'member')
    },
  })
  await addPeopleAction(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add people or agents to Direct conversation' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('[data-member-picker]')).toHaveCount(0)
  await expect(dialog.locator('[data-group-readonly]')).toHaveText(
    'Only owners and admins can change members.'
  )
  await expect(dialog.getByRole('button', { name: /^Add \d+$/ })).toHaveCount(0)
  await dialog
    .locator('[data-group-manage="add"]')
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await expect(dialog).toBeHidden()
  expect(saves).toHaveLength(0)
  await expect(page.locator('#workspace-main').getByText('Direct Conversation')).toBeVisible()
})

test('a group keeps its Manage entry and offers no add-people header action', async ({ page }) => {
  await mockWorkspace(page)
  await page.goto('/?view=agent')
  await workspaceNav(page).getByRole('button', { name: 'Launch group', exact: true }).click()
  await expect(
    page.locator('#workspace-main').getByRole('button', { name: 'Manage group' })
  ).toBeVisible()
  await expect(addPeopleAction(page)).toHaveCount(0)
})
