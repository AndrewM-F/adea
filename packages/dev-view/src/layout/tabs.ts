/**
 * Optional tabs for the Dev center. A tab holds one split layout; the active tab's layout is the
 * live one the center already owns (and saves with the session's layout preferences), so a tab
 * set only stores the layouts of the tabs that are not showing. With tabs off the set is never
 * read and the center behaves as it always has.
 */
import type { PaneLeaf, PaneNode, Scope } from '@adea-ai/types/dev-runtime'
import { createSignal } from 'solid-js'

/** A tab that is not showing keeps its `center`; the active tab's lives in the layout. */
export type DevTab = Readonly<{ id: string; center?: PaneNode; focusTargetId?: string }>
export type DevTabSet = Readonly<{ activeId: string; tabs: readonly DevTab[] }>
/** What a tab shows when it becomes the active one. */
export type DevTabLayout = Readonly<{ center: PaneNode; focusTargetId?: string }>

export const MAX_DEV_TABS = 12
const MAX_TAB_DEPTH = 12

export const initialTabSet = (): DevTabSet => ({ activeId: 'tab-1', tabs: [{ id: 'tab-1' }] })

/** An id no tab of the set uses. */
export function nextTabId(set: DevTabSet): string {
  let highest = 0
  for (const tab of set.tabs) {
    const number = Number(/^tab-(\d+)$/.exec(tab.id)?.[1])
    if (Number.isSafeInteger(number)) highest = Math.max(highest, number)
  }
  return `tab-${highest + 1}`
}

const stow = (set: DevTabSet, live: DevTabLayout): DevTab[] =>
  set.tabs.map((tab) =>
    tab.id === set.activeId
      ? {
          id: tab.id,
          center: live.center,
          ...(live.focusTargetId !== undefined ? { focusTargetId: live.focusTargetId } : {}),
        }
      : tab
  )

/** Opens a tab after the active one and shows it. `live` is the layout on screen now. */
export function addTab(set: DevTabSet, live: DevTabLayout): DevTabSet {
  if (set.tabs.length >= MAX_DEV_TABS) return set
  const id = nextTabId(set)
  const tabs = stow(set, live)
  const index = tabs.findIndex((tab) => tab.id === set.activeId)
  tabs.splice(index + 1, 0, { id })
  return { activeId: id, tabs }
}

export type DevTabChange = Readonly<{ set: DevTabSet; show: DevTabLayout }>

/** Shows another tab. Undefined when the tab is unknown, already showing or has no layout. */
export function selectTab(
  set: DevTabSet,
  id: string,
  live: DevTabLayout
): DevTabChange | undefined {
  if (id === set.activeId) return undefined
  const target = set.tabs.find((tab) => tab.id === id)
  if (!target?.center) return undefined
  const show: DevTabLayout = {
    center: target.center,
    ...(target.focusTargetId !== undefined ? { focusTargetId: target.focusTargetId } : {}),
  }
  return {
    set: { activeId: id, tabs: stow(set, live).map((tab) => (tab.id === id ? { id } : tab)) },
    show,
  }
}

/** The tab `step` places from the active one, wrapping at the ends. */
export function neighborTabId(set: DevTabSet, step: 1 | -1): string | undefined {
  if (set.tabs.length < 2) return undefined
  const index = set.tabs.findIndex((tab) => tab.id === set.activeId)
  return set.tabs[(Math.max(index, 0) + step + set.tabs.length) % set.tabs.length]?.id
}

export type DevTabClose = Readonly<{
  set: DevTabSet
  /** The layout the closed tab held, so its terminals can be ended like any closed pane. */
  closed: PaneNode | undefined
  /** Set when the closed tab was showing: the neighbor that takes its place. */
  show?: DevTabLayout
}>

/** Closes a tab. The last tab never closes: undefined then, and for an unknown id. */
export function closeTab(set: DevTabSet, id: string, live: DevTabLayout): DevTabClose | undefined {
  if (set.tabs.length < 2) return undefined
  const index = set.tabs.findIndex((tab) => tab.id === id)
  const target = set.tabs[index]
  if (!target) return undefined
  const rest = set.tabs.filter((tab) => tab.id !== id)
  if (id !== set.activeId)
    return { set: { activeId: set.activeId, tabs: rest }, closed: target.center }
  const next = rest[Math.min(index, rest.length - 1)]
  if (!next?.center) return undefined
  return {
    set: {
      activeId: next.id,
      tabs: rest.map((tab) => (tab.id === next.id ? { id: tab.id } : tab)),
    },
    closed: live.center,
    show: {
      center: next.center,
      ...(next.focusTargetId !== undefined ? { focusTargetId: next.focusTargetId } : {}),
    },
  }
}

export function leavesOf(node: PaneNode): PaneLeaf[] {
  return node.kind === 'leaf'
    ? [node]
    : [...leavesOf(node.children[0]), ...leavesOf(node.children[1])]
}

export type DevTabSummary = Readonly<{ kind: 'terminal' | 'editor'; panes: number }>

/** What a tab's label shows: the kind of its focused pane and how many panes it holds. */
export function summarizeTab(center: PaneNode, focusTargetId?: string): DevTabSummary {
  const leaves = leavesOf(center)
  const focused = leaves.find((leaf) => leaf.id === focusTargetId) ?? leaves[0]
  return { kind: focused?.pane === 'editor' ? 'editor' : 'terminal', panes: leaves.length }
}

// ── Storage ─────────────────────────────────────────────────────────────────────────────────────

export function tabSetStorageKey(
  scope: Scope,
  projectId: string,
  runtimeSessionId: string
): string {
  return `adea.dev-tabs.v1:${[
    scope.accountId,
    scope.workspaceId,
    scope.runtimeNodeId,
    projectId,
    runtimeSessionId,
  ]
    .map(encodeURIComponent)
    .join(':')}`
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128

function readNode(value: unknown, depth: number): PaneNode | undefined {
  if (!value || typeof value !== 'object' || depth > MAX_TAB_DEPTH) return undefined
  const node = value as Record<string, unknown>
  if (!isId(node.id)) return undefined
  if (node.kind === 'leaf') {
    if (node.pane !== 'terminal' && node.pane !== 'editor') return undefined
    if (node.resourceId !== undefined && !isId(node.resourceId)) return undefined
    return {
      kind: 'leaf',
      id: node.id,
      pane: node.pane,
      ...(node.resourceId !== undefined ? { resourceId: node.resourceId } : {}),
    }
  }
  if (node.kind !== 'split' || !Array.isArray(node.children) || node.children.length !== 2)
    return undefined
  if (node.direction !== 'row' && node.direction !== 'column') return undefined
  if (typeof node.ratio !== 'number' || !(node.ratio > 0 && node.ratio < 1)) return undefined
  const first = readNode(node.children[0], depth + 1)
  const second = readNode(node.children[1], depth + 1)
  if (!first || !second) return undefined
  return {
    kind: 'split',
    id: node.id,
    direction: node.direction,
    ratio: node.ratio,
    children: [first, second],
  }
}

/** A saved tab set, or the single-tab default when nothing readable was saved. */
export function parseTabSet(raw: string | null | undefined): DevTabSet {
  try {
    const value: unknown = JSON.parse(raw ?? 'null')
    if (!value || typeof value !== 'object') return initialTabSet()
    const { activeId, tabs } = value as Record<string, unknown>
    if (!isId(activeId) || !Array.isArray(tabs) || tabs.length === 0 || tabs.length > MAX_DEV_TABS)
      return initialTabSet()
    const seen = new Set<string>()
    const read: DevTab[] = []
    for (const item of tabs) {
      const tab = item as Record<string, unknown> | null
      if (!tab || !isId(tab.id) || seen.has(tab.id)) return initialTabSet()
      seen.add(tab.id)
      if (tab.id === activeId) {
        read.push({ id: tab.id })
        continue
      }
      const center = readNode(tab.center, 0)
      if (!center) return initialTabSet()
      read.push({
        id: tab.id,
        center,
        ...(isId(tab.focusTargetId) ? { focusTargetId: tab.focusTargetId } : {}),
      })
    }
    return seen.has(activeId) ? { activeId, tabs: read } : initialTabSet()
  } catch {
    return initialTabSet()
  }
}

type TabStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function readTabSet(storage: TabStorage | undefined, key: string): DevTabSet {
  try {
    return parseTabSet(storage?.getItem(key))
  } catch {
    return initialTabSet()
  }
}

export function writeTabSet(storage: TabStorage | undefined, key: string, set: DevTabSet): void {
  try {
    if (set.tabs.length < 2) storage?.removeItem(key)
    else storage?.setItem(key, JSON.stringify(set))
  } catch {
    // Storage may be blocked or full: the tabs hold for this page load.
  }
}

// ── The switch ──────────────────────────────────────────────────────────────────────────────────
// A device preference, off unless the person turns it on in Appearance.

const ENABLED_KEY = 'adea.dev-tabs.enabled.v1'

function browserStorage(): TabStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

const [enabled, setEnabled] = createSignal<boolean | undefined>()

/** Whether the Dev center shows its tab strip. Every reader shares one signal. */
export function devTabsEnabled(): boolean {
  const current = enabled()
  if (current !== undefined) return current
  let saved = false
  try {
    saved = browserStorage()?.getItem(ENABLED_KEY) === 'true'
  } catch {
    saved = false
  }
  setEnabled(saved)
  return saved
}

export function setDevTabsEnabled(next: boolean): void {
  setEnabled(next)
  try {
    if (next) browserStorage()?.setItem(ENABLED_KEY, 'true')
    else browserStorage()?.removeItem(ENABLED_KEY)
  } catch {
    // The choice still applies for this page load.
  }
}
