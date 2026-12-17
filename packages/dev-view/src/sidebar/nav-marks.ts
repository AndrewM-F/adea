import type { NavLeaf, NavProject, NavTree } from '@adea-ai/workspace-nav/model'

/*
 * What a person marked in the Dev sidebar on this device: pinned projects, pinned sessions,
 * manual unread marks, sessions they named themselves (whose tab then keeps that name instead
 * of following the focused pane), and worktrees whose session tab they closed (the tab stays,
 * muted, until a click starts a new session there or the worktree is deleted), and rows they removed
 * from the sidebar (a machine or project this computer can no longer reach stays listed otherwise,
 * with nothing to remove it by). They are a way of arranging one's own list, so they stay in this browser
 * profile (per workspace) and never reach the runtime or the account.
 */

export const DEV_NAV_MARKS_STORAGE_KEY = 'adea:dev-nav-marks:v1'
/** A workspace's marks stop growing here; the oldest entries give way. */
const MARK_LIMIT = 500

export type DevNavMarks = Readonly<{
  pinnedProjects: readonly string[]
  pinnedLeaves: readonly string[]
  unreadLeaves: readonly string[]
  renamedLeaves: readonly string[]
  /** Worktree leaves whose session tab was closed with the worktree kept. */
  closedWorktreeTabs: readonly string[]
  /** Project rows removed from the sidebar on this device: hidden until the person adds them back. */
  hiddenProjects: readonly string[]
}>

export const emptyDevNavMarks: DevNavMarks = Object.freeze({
  pinnedProjects: [],
  pinnedLeaves: [],
  unreadLeaves: [],
  renamedLeaves: [],
  closedWorktreeTabs: [],
  hiddenProjects: [],
})

type MarkList = keyof DevNavMarks
type MarksStorage = Pick<Storage, 'getItem' | 'setItem'>

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(value.filter((id): id is string => typeof id === 'string' && id !== '')),
  ].slice(-MARK_LIMIT)
}

export function normalizeDevNavMarks(value: unknown): DevNavMarks {
  if (!value || typeof value !== 'object') return emptyDevNavMarks
  const candidate = value as Partial<Record<MarkList, unknown>>
  return {
    pinnedProjects: idList(candidate.pinnedProjects),
    pinnedLeaves: idList(candidate.pinnedLeaves),
    unreadLeaves: idList(candidate.unreadLeaves),
    renamedLeaves: idList(candidate.renamedLeaves),
    closedWorktreeTabs: idList(candidate.closedWorktreeTabs),
    hiddenProjects: idList(candidate.hiddenProjects),
  }
}

function readAll(storage: MarksStorage | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(DEV_NAV_MARKS_STORAGE_KEY) ?? 'null')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function readDevNavMarks(
  workspaceId: string,
  storage: MarksStorage | undefined
): DevNavMarks {
  return normalizeDevNavMarks(readAll(storage)[workspaceId])
}

/** False when the device refused to store it (quota, private mode); the change still shows. */
export function writeDevNavMarks(
  workspaceId: string,
  marks: DevNavMarks,
  storage: MarksStorage | undefined
): boolean {
  try {
    storage?.setItem(
      DEV_NAV_MARKS_STORAGE_KEY,
      JSON.stringify({ ...readAll(storage), [workspaceId]: normalizeDevNavMarks(marks) })
    )
    return storage !== undefined
  } catch {
    return false
  }
}

/** Add or remove one id from one of the lists; an unchanged list returns the same marks. */
export function setDevNavMark(
  marks: DevNavMarks,
  list: MarkList,
  id: string,
  marked: boolean
): DevNavMarks {
  const has = marks[list].includes(id)
  if (has === marked) return marks
  return {
    ...marks,
    [list]: marked ? [...marks[list], id] : marks[list].filter((entry) => entry !== id),
  }
}

/** Clear the unread mark of every leaf in `leafIds`. */
export function clearDevNavUnread(marks: DevNavMarks, leafIds: readonly string[]): DevNavMarks {
  const cleared = new Set(leafIds)
  if (!marks.unreadLeaves.some((id) => cleared.has(id))) return marks
  return { ...marks, unreadLeaves: marks.unreadLeaves.filter((id) => !cleared.has(id)) }
}

function markLeaf(leaf: NavLeaf, pinned: ReadonlySet<string>, unread: ReadonlySet<string>) {
  const isPinned = pinned.has(leaf.id)
  const isUnread = unread.has(leaf.id)
  if (!isPinned && !isUnread) return leaf
  return {
    ...leaf,
    ...(isPinned ? { pinned: true } : {}),
    ...(isUnread ? { unread: { count: leaf.unread?.count ?? 0, marked: true } } : {}),
  }
}

/**
 * The tree with this device's pins and unread marks on its projects and leaves, less the project
 * rows removed from the sidebar.
 */
export function applyDevNavMarks(tree: NavTree, marks: DevNavMarks): NavTree {
  if (
    marks.pinnedProjects.length === 0 &&
    marks.pinnedLeaves.length === 0 &&
    marks.unreadLeaves.length === 0 &&
    marks.hiddenProjects.length === 0
  )
    return tree
  const hiddenProjects = new Set(marks.hiddenProjects)
  const pinnedProjects = new Set(marks.pinnedProjects)
  const pinnedLeaves = new Set(marks.pinnedLeaves)
  const unreadLeaves = new Set(marks.unreadLeaves)
  return {
    ...tree,
    workspaces: tree.workspaces.map((workspace) =>
      workspace.projects
        ? {
            ...workspace,
            projects: workspace.projects
              .filter((project) => !hiddenProjects.has(project.id))
              .map((project): NavProject => ({
                ...project,
                ...(pinnedProjects.has(project.id) ? { pinned: true } : {}),
                leaves: project.leaves.map((leaf) => markLeaf(leaf, pinnedLeaves, unreadLeaves)),
              })),
          }
        : workspace
    ),
  }
}
