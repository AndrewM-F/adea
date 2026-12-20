import type { BrowserContext, Page } from '@playwright/test'

/**
 * A workspace with nothing in it, served for every workspace API read, so a page reaches the
 * shell with no database and no account: a guest by default, or the principal a test names.
 * Writes answer `{}`. Install it on a context or a page before the first navigation; a test's own
 * routes added afterwards take precedence for what it is about.
 */
export const emptyWorkspace = {
  id: 'workspace-empty-e2e',
  name: 'Work',
  scene: 'work',
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: '2026-08-30T12:00:00.000Z',
}

type WorkspaceRow = typeof emptyWorkspace

export type EmptyWorkspaceOptions = Readonly<{
  /** The workspace served; the empty Work workspace by default. */
  workspace?: WorkspaceRow
  /** The bootstrap principal; a guest (`{ temporary: true }`) by default. */
  principal?: Readonly<Record<string, unknown>>
}>

export async function serveEmptyWorkspaceApi(
  target: BrowserContext | Page,
  options: EmptyWorkspaceOptions = {}
): Promise<void> {
  const workspace = options.workspace ?? emptyWorkspace
  const principal = options.principal ?? { temporary: true }
  await target.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({ json: { activeWorkspace: workspace, principal, workspaces: [workspace] } })
  )
  await target.route('**/api/workspaces', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: [workspace] }) : route.fallback()
  )
  await target.route('**/api/workspaces/archived', (route) =>
    route.fulfill({ json: { workspaces: [] } })
  )
  await target.route('**/api/v1/account/summary', (route) =>
    route.fulfill({ json: { workspaces: [] } })
  )
  // No photo or name on the account unless a test serves its own profile.
  await target.route('**/api/v1/account/profile', (route) =>
    route.fulfill({ json: { profile: { name: null, photo: null, updatedAt: null } } })
  )
  await target.route('**/api/v1/account/agents**', (route) =>
    route.fulfill({ json: { agents: [] } })
  )
  await target.route('**/api/v1/account/conversations**', (route) =>
    route.fulfill({ json: { conversations: [] } })
  )
  await target.route('**/api/v1/workspaces/**', (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (route.request().method() !== 'GET') return route.fulfill({ json: {} })
    if (path.endsWith('/artifacts')) {
      const paged = ['limit', 'before', 'ids'].some((parameter) => url.searchParams.has(parameter))
      return route.fulfill({ json: paged ? { artifacts: [] } : [] })
    }
    if (path.endsWith('/read-state')) return route.fulfill({ json: { readState: [] } })
    if (path.endsWith('/agents/lead')) return route.fulfill({ json: { lead: null } })
    if (path.endsWith('/lead-turns')) return route.fulfill({ json: { leadTurns: [] } })
    if (path.endsWith('/turns')) return route.fulfill({ json: { nextAfter: null, turns: [] } })
    if (path.endsWith('/messages'))
      return route.fulfill({ json: { messages: [], nextAfterSequence: null } })
    if (/\/(projects|agents|tasks|channels|members)$/.test(path)) return route.fulfill({ json: [] })
    return route.fulfill({ json: {} })
  })
}
