import type { AppDefinition, AppOrigin } from '@adea-ai/app-sdk/define'
import { registeredApps, type RegisteredApp } from '@adea-ai/app-sdk/registry'

import type { RailPreferencesV1 } from './rail-preferences'
import {
  defaultRailPreferences,
  reorderRailItemsRelativeTo,
  setRailItemHidden,
} from './rail-preferences'
import type { WorkspaceView } from './workspace-view-toggle'

export type WorkspaceAppId = WorkspaceView | 'kanban' | 'source-control' | 'usage'

/**
 * How a view composes the workspace frame. A view opts into each region; the top
 * bar reads the layout rather than knowing views by name, so a view without a
 * sidebar never shows a sidebar toggle.
 */
export type WorkspaceViewLayout = Readonly<{
  /** A contextual sidebar beside the rail, behind the top bar's leading toggle. */
  sidebar: boolean
  /** A right utility sidebar (Tasks or Dev's utilities), behind the bar's trailing toggle. */
  utilities: boolean
}>

export type WorkspaceApp = Readonly<{
  id: WorkspaceAppId
  name: string
  /** The rail button's label: `Agent view` for the surfaces, the app name otherwise. */
  railLabel: string
  description: string
  view: WorkspaceView
  layout: WorkspaceViewLayout
  icon: AppDefinition['icon']
  /** Optional monochrome icon used on the siderail instead of `icon`. */
  railIcon?: AppDefinition['railIcon']
  /** The SDK definition the entry comes from (`@adea-ai/apps`, or an installed package). */
  definition: AppDefinition
  /** Built into ADEA, or installed from an app source (no services, only granted permissions). */
  origin: AppOrigin
}>

/** A full-width page: no sidebar on either side. */
export const fullWidthLayout: WorkspaceViewLayout = Object.freeze({
  sidebar: false,
  utilities: false,
})

const fromDefinition = new WeakMap<AppDefinition, WorkspaceApp>()

function workspaceAppFrom(definition: AppDefinition, origin: AppOrigin = 'built-in'): WorkspaceApp {
  const cached = fromDefinition.get(definition)
  if (cached) return cached
  const app: WorkspaceApp = Object.freeze({
    id: definition.id as WorkspaceAppId,
    name: definition.name,
    railLabel: definition.railLabel ?? definition.name,
    description: definition.description,
    view: definition.surface,
    layout: definition.layout,
    icon: definition.icon,
    ...(definition.railIcon ? { railIcon: definition.railIcon } : {}),
    definition,
    origin,
  })
  fromDefinition.set(definition, app)
  return app
}

let listed: readonly RegisteredApp[] | undefined
let listedApps: readonly WorkspaceApp[] = Object.freeze([])

/**
 * Every app the rail and the App Library can list: built-in apps (registered at start from
 * `@adea-ai/apps`), then installed ones, as the SDK registry holds them now. Apps that are part
 * of the frame (Home, Settings, the App Library) are not listed. Reactive: an install or
 * uninstall updates every list that reads it (rail, Library, frame). The list keeps its identity
 * until the registry changes.
 */
export function allWorkspaceApps(): readonly WorkspaceApp[] {
  const registered = registeredApps()
  if (registered !== listed) {
    listed = registered
    listedApps = Object.freeze(
      registered
        .filter((app) => !app.system)
        .map((definition) => workspaceAppFrom(definition, definition.origin))
    )
  }
  return listedApps
}

export function findWorkspaceApp(id: string): WorkspaceApp | undefined {
  return allWorkspaceApps().find((app) => app.id === id)
}

/**
 * Every built-in destination in its shared rail-preference order, including
 * destinations that are currently hidden. Unknown contribution ids remain in
 * the preference record but are not promoted into this compiled app list.
 */
export function orderedWorkspaceApps(preferences: RailPreferencesV1): readonly WorkspaceApp[] {
  return listWorkspaceApps(preferences)
}

function listWorkspaceApps(
  preferences: RailPreferencesV1,
  hidden?: ReadonlySet<string>
): readonly WorkspaceApp[] {
  // Consume each stored ID once. The rest keep the registry's insertion order.
  const remaining = new Map<string, WorkspaceApp>()
  for (const app of allWorkspaceApps()) remaining.set(app.id, app)
  const result: WorkspaceApp[] = []
  for (const id of preferences.order) {
    const app = remaining.get(id)
    if (!app) continue
    remaining.delete(id)
    if (!hidden?.has(id)) result.push(app)
  }
  // In the enabled list, only default apps may appear without a stored opt-in.
  for (const app of remaining.values()) {
    if (!hidden || (!hidden.has(app.id) && defaultRailPreferences.order.includes(app.id)))
      result.push(app)
  }
  return result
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
    !allWorkspaceApps().some((app) => app.id === id) ||
    !allWorkspaceApps().some((app) => app.id === targetId)
  )
    return preferences

  const order = [...preferences.order]
  const hidden = new Set(preferences.hidden)
  for (const app of allWorkspaceApps()) {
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
  return listWorkspaceApps(preferences, new Set(preferences.hidden))
}

/**
 * Whether an app has a view to open: its own, or the one it is a mode of. One that only adds Home
 * cards, Settings pages or slots has none, so it is on or off but never in the rail.
 */
export function opensView(app: WorkspaceApp): boolean {
  const { main, modeOf } = app.definition
  return Boolean(main ?? (modeOf && findWorkspaceApp(modeOf.app)?.definition.main))
}

/** The rail's views in order: the enabled apps that open one. */
export function railWorkspaceApps(preferences: RailPreferencesV1): readonly WorkspaceApp[] {
  return enabledWorkspaceApps(preferences).filter(opensView)
}

export function setWorkspaceAppEnabled(
  preferences: RailPreferencesV1,
  id: string,
  enabled: boolean
): RailPreferencesV1 {
  if (!allWorkspaceApps().some((app) => app.id === id)) return preferences
  const ordered =
    enabled && !preferences.order.includes(id)
      ? { ...preferences, order: Object.freeze([...preferences.order, id]) }
      : preferences
  return setRailItemHidden(ordered, id, !enabled)
}

/**
 * Turns an app that was just installed on. Recorded even when it isn't loaded in this window (safe
 * mode is on), so it is in the rail once it loads.
 */
export function enableInstalledApp(preferences: RailPreferencesV1, id: string): RailPreferencesV1 {
  const order = preferences.order.includes(id)
    ? preferences.order
    : Object.freeze([...preferences.order, id])
  return setRailItemHidden({ ...preferences, order }, id, false)
}

/** The apps Reset Navigation turns off: every one that is on now and isn't by default. */
export function appsTurnedOffByReset(preferences: RailPreferencesV1): readonly WorkspaceAppId[] {
  return enabledWorkspaceApps(preferences)
    .map((app) => app.id)
    .filter((id) => !defaultRailPreferences.order.includes(id))
}

/** Undefined means Library: it remains reachable when every app is disabled. */
export function resolveWorkspaceApp(
  preferences: RailPreferencesV1,
  requested: string
): WorkspaceApp | undefined {
  const enabled = railWorkspaceApps(preferences)
  return (
    enabled.find((app) => app.id === requested) ??
    enabled.find((app) => app.id === 'agent') ??
    enabled.find((app) => app.id === 'dev')
  )
}

/** Whether `next` would put another app in place of the one `shown` opens for this request. */
export function replacesOpenApp(
  shown: RailPreferencesV1,
  next: RailPreferencesV1,
  requested: string
): boolean {
  return resolveWorkspaceApp(next, requested)?.id !== resolveWorkspaceApp(shown, requested)?.id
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
