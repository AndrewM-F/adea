import type { RailPreferencesV1 } from './rail-preferences'
import {
  defaultRailPreferences,
  reorderRailItemsRelativeTo,
  setRailItemHidden,
} from './rail-preferences'
import type { WorkspaceView } from './workspace-view-toggle'

export type WorkspaceAppId = WorkspaceView | 'kanban' | 'source-control' | 'usage' | 'design'

/**
 * How a view composes the workspace frame. A view opts into each region; the top
 * bar reads the layout rather than knowing views by name, so a view without a
 * sidebar never shows a sidebar toggle.
 */
export type WorkspaceViewLayout = Readonly<{
  /** A contextual sidebar beside the rail, behind the top bar's leading toggle. */
  sidebar: boolean
  /** A right utility sidebar (Threads or Dev's utilities), behind the bar's trailing toggle. */
  utilities: boolean
}>

export type WorkspaceApp = Readonly<{
  id: WorkspaceAppId
  name: string
  description: string
  view: WorkspaceView
  layout: WorkspaceViewLayout
}>

/** A full-width page: no sidebar on either side. */
export const fullWidthLayout: WorkspaceViewLayout = Object.freeze({
  sidebar: false,
  utilities: false,
})

/** Build-owned destinations. Only Agent/Dev are defaults; every extra requires
 * its explicit stored ID, including future registry entries. External plugin
 * metadata cannot register routes. */
export const workspaceApps: readonly WorkspaceApp[] = Object.freeze([
  {
    id: 'virtual',
    name: 'Virtual',
    description: 'Rooms and the spatial workspace.',
    view: 'virtual',
    layout: { sidebar: true, utilities: true },
  },
  {
    id: 'agent',
    name: 'Agent',
    description: 'Chat with your agents.',
    view: 'agent',
    layout: { sidebar: true, utilities: true },
  },
  {
    id: 'dev',
    name: 'Dev',
    description: 'Projects, worktrees, terminals and developer tools.',
    view: 'dev',
    layout: { sidebar: true, utilities: true },
  },
  {
    id: 'kanban',
    name: 'Kanban',
    description: 'Plan and track tasks on a full-width board.',
    view: 'agent',
    layout: fullWidthLayout,
  },
  {
    id: 'source-control',
    name: 'Source control',
    description: 'Pull requests across your projects.',
    view: 'dev',
    layout: { sidebar: true, utilities: false },
  },
  {
    id: 'usage',
    name: 'Usage',
    description: 'Tokens and cost for agents on this Mac.',
    view: 'dev',
    layout: fullWidthLayout,
  },
  {
    id: 'design',
    name: 'Design',
    description: 'Claude Design, Figma and Canva canvases your agents can work on.',
    view: 'dev',
    layout: fullWidthLayout,
  },
])

/**
 * Every built-in destination in its shared rail-preference order, including
 * destinations that are currently hidden. Unknown contribution ids remain in
 * the preference record but are not promoted into this compiled app list.
 */
export function orderedWorkspaceApps(preferences: RailPreferencesV1): readonly WorkspaceApp[] {
  const byId = new Map(workspaceApps.map((app) => [app.id, app]))
  const order = [...new Set([...preferences.order, ...workspaceApps.map((app) => app.id)])]
  return order.flatMap((id) => {
    const app = byId.get(id as WorkspaceAppId)
    return app ? [app] : []
  })
}

/**
 * Move an App Library entry using the same before/after operation as the
 * global rail. Missing built-in destinations are added to the canonical order
 * before moving; optional destinations are also marked hidden so browsing or
 * reordering them never enables them as a side effect. Other known and
 * unknown ids remain in the stored order.
 */
export function reorderWorkspaceAppsRelativeTo(
  preferences: RailPreferencesV1,
  id: WorkspaceAppId,
  targetId: WorkspaceAppId,
  position: 'after' | 'before' = 'before'
): RailPreferencesV1 {
  if (id === targetId) return preferences
  if (
    !workspaceApps.some((app) => app.id === id) ||
    !workspaceApps.some((app) => app.id === targetId)
  )
    return preferences

  const order = [...preferences.order]
  const hidden = new Set(preferences.hidden)
  for (const app of workspaceApps) {
    if (order.includes(app.id)) continue
    order.push(app.id)
    if (!defaultRailPreferences.order.includes(app.id)) hidden.add(app.id)
  }

  const complete = {
    version: 1 as const,
    order: Object.freeze(order),
    hidden: Object.freeze([...hidden]),
  }
  const next = reorderRailItemsRelativeTo(complete, id, targetId, position)
  if (next.order.every((candidate, index) => candidate === complete.order[index]))
    return preferences
  return next
}

export function enabledWorkspaceApps(preferences: RailPreferencesV1): readonly WorkspaceApp[] {
  const hidden = new Set(preferences.hidden)
  return orderedWorkspaceApps(preferences).filter(
    (app) =>
      !hidden.has(app.id) &&
      (defaultRailPreferences.order.includes(app.id) || preferences.order.includes(app.id))
  )
}

export function setWorkspaceAppEnabled(
  preferences: RailPreferencesV1,
  id: string,
  enabled: boolean
): RailPreferencesV1 {
  if (!workspaceApps.some((app) => app.id === id)) return preferences
  const ordered =
    enabled && !preferences.order.includes(id)
      ? { ...preferences, order: Object.freeze([...preferences.order, id]) }
      : preferences
  return setRailItemHidden(ordered, id, !enabled)
}

/** Undefined means Library: it remains reachable when every app is disabled. */
export function resolveWorkspaceApp(
  preferences: RailPreferencesV1,
  requested: string
): WorkspaceApp | undefined {
  const enabled = enabledWorkspaceApps(preferences)
  return (
    enabled.find((app) => app.id === requested) ??
    enabled.find((app) => app.id === 'agent') ??
    enabled.find((app) => app.id === 'dev')
  )
}

/**
 * The frame layout the shell draws for what is open now. The App Library, Home and
 * the edit-mode designers are full-width; a view that is still bootstrapping has no
 * sidebar mounted yet, and remote Dev brings its own utilities, so neither offers
 * a toggle for a region that is not there.
 */
export function workspaceFrameLayout(input: {
  app: WorkspaceApp | undefined
  libraryOpen: boolean
  homeOpen?: boolean
  designerActive?: boolean
  sidebarUnavailable?: boolean
  utilitiesUnavailable?: boolean
}): WorkspaceViewLayout {
  if (input.libraryOpen || !input.app) return fullWidthLayout
  if (input.homeOpen || input.designerActive) return fullWidthLayout
  return {
    sidebar: input.app.layout.sidebar && !input.sidebarUnavailable,
    utilities: input.app.layout.utilities && !input.utilitiesUnavailable,
  }
}
