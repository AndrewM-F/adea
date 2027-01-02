import type { NavHost, NavLeaf, NavProject } from './model'

/**
 * How the Dev sidebar words the project hierarchy: branch names and the
 * checkout row. Agent and Virtual view list conversations, not projects. An
 * adapter is pure data and functions; components never branch on it.
 */

export type NavMenuItemId =
  | 'rename'
  | 'settings'
  | 'share'
  | 'archive'
  | 'delete'
  | 'copy-link'
  | 'copy-path'
  | 'open-in-finder'
  /** Dev: open the worktree in the person's chosen code editor (the host supplies the label). */
  | 'open-in-editor'
  /** Dev: open the worktree in the person's chosen terminal app (the host supplies the label). */
  | 'open-in-terminal'
  | 'switch-branch'
  /** Dev: bind a local repository to a project that has none on this device. */
  | 'add-repository'
  /** Keep a project or a session at the top of its list on this device. */
  | 'pin'
  | 'unpin'
  /** A manual unread mark on a session, and clearing every mark in a project. */
  | 'mark-unread'
  | 'mark-read'
  | 'mark-all-read'
  /** Move a session to another project. */
  | 'move'
  | 'fork'
  /** Let someone outside follow a conversation. */
  | 'invite'
  /** Archive every session in a project. */
  | 'archive-sessions'
  /** Remove a project from the workspace. */
  | 'remove'
  /** Dev: take a row out of this device's sidebar only (nothing is deleted anywhere). */
  | 'hide'
  /** Dev: add a folder on this computer or on another machine to a project. */
  | 'add-folder'
  /** Dev: take a folder out of its project (the folder stays where it is). */
  | 'remove-folder'
  /** Dev: start a session in one of the project's folders, picked from the item's choices. */
  | 'new-session-in'
  /** Dev: start a stopped Sandbox session's sandbox again. */
  | 'restart-session'
  /** Desktop: show the project or session in a native window of its own (adea#404). */
  | 'open-in-new-window'
  /** Dev: put an idle session's agent to sleep, or wake a sleeping one (adea#394). */
  | 'sleep'
  | 'wake'
  /** Dev: put a project or a session in a group, picked from the item's choices (adea#397). */
  | 'add-to-group'
  /** Dev: take a project or a session out of its group, back to its usual place. */
  | 'remove-from-group'
  /** Dev: the repository's own actions (`.adea/actions.json`) for a worktree or checkout. */
  | 'project-actions'
  /** Dev: the project's task folders, one worktree per repository on one branch (adea#401). */
  | 'task-folders'

/**
 * One entry of an item's submenu: selecting it selects the item with the entry's `value`. A
 * folder entry carries its machine's mark and name.
 */
export type NavMenuChoice = Readonly<{
  value: string
  label: string
  /** A muted note after the label, e.g. the machine the folder is on. */
  detail?: string
  host?: NavHost
  /** The current choice, drawn with a check. */
  checked?: boolean
}>

export type NavMenuItem = Readonly<{
  id: NavMenuItemId
  label: string
  destructive?: boolean
  separatorBefore?: boolean
  /** Listed but not selectable yet. */
  disabled?: boolean
  /** A short muted note at the item's trailing edge, e.g. "Soon" on a disabled item. */
  hint?: string
  /** Shown on hover: why a disabled item cannot be chosen now. */
  tooltip?: string
  /** A submenu: the item opens these and selecting one names its value. */
  choices?: readonly NavMenuChoice[]
}>

export type NavLabel = Readonly<{ text: string; mono: boolean }>

/** A project row's name plus an optional muted hint (Virtual: the project behind a room). */
export type NavProjectLabel = Readonly<{ text: string; hint?: string }>

export type ViewAdapterOptions = Readonly<{
  /** Show "Switch branch…" on the checkout menu (hidden until branch switching ships). */
  branchSwitching?: boolean
}>

export type ViewAdapter = Readonly<{
  nouns: Readonly<{ project: string; leaf: string }>
  /** Whether the checkout is its own row under a "Worktrees" divider. */
  showCheckoutRow: boolean
  /**
   * The host has no activity times: `lastActivityAt` only orders a project's leaves, and Recent
   * shows no time.
   */
  undatedLeaves?: boolean
  projectLabel(project: NavProject): NavProjectLabel
  leafLabel(leaf: NavLeaf, project?: NavProject): NavLabel
  leafSecondary(leaf: NavLeaf): string | undefined
  /** The leaf's noun in a sentence-start position: "Worktree", "Task", "Desk". */
  leafNoun(leaf: NavLeaf): string
  createLeafLabel(project: NavProject): string
  createProjectLabel: string
  projectMenu(project: NavProject): readonly NavMenuItem[]
  /**
   * The project row's own ⋯ menu (and its right-click menu). Absent or empty leaves the row
   * without one.
   */
  projectRowMenu?(project: NavProject): readonly NavMenuItem[]
  leafMenu(leaf: NavLeaf): readonly NavMenuItem[]
  /**
   * The leaf's ⋯ or right-click menu opened. The menu reads `leafMenu` while it is open, so an
   * adapter can read what its items depend on again here and the open menu follows.
   */
  leafMenuOpened?(leaf: NavLeaf): void
}>

/**
 * A project's management actions. The row carries one settings button; these
 * sit at the foot of that settings dialog, since they change who can see the
 * project or whether it exists.
 */
function projectMenu(): readonly NavMenuItem[] {
  return [
    { id: 'share', label: 'Share' },
    { id: 'archive', label: 'Archive' },
    { id: 'delete', label: 'Delete', destructive: true, separatorBefore: true },
  ]
}

function worktreeMenu(): readonly NavMenuItem[] {
  return [
    { id: 'rename', label: 'Rename' },
    { id: 'copy-link', label: 'Copy link' },
    { id: 'share', label: 'Share' },
    { id: 'open-in-finder', label: 'Open in Finder' },
    { id: 'archive', label: 'Archive' },
    { id: 'delete', label: 'Delete', destructive: true, separatorBefore: true },
  ]
}

/** The checkout is the repository itself: it is never archived or deleted from here. */
function checkoutMenu(options: ViewAdapterOptions): readonly NavMenuItem[] {
  return [
    ...(options.branchSwitching ? [{ id: 'switch-branch', label: 'Switch branch…' } as const] : []),
    { id: 'copy-path', label: 'Copy path' },
    { id: 'open-in-finder', label: 'Open in Finder' },
    { id: 'share', label: 'Share' },
  ]
}

const MACHINE_CONNECTION_LABEL = {
  connecting: 'connecting',
  needs_login: 'needs login',
  unreachable: 'unreachable',
} as const

export const createViewAdapter = (options: ViewAdapterOptions = {}): ViewAdapter => ({
  nouns: { project: 'Project', leaf: 'worktree' },
  showCheckoutRow: true,
  projectLabel: (project) => {
    const connection = project.machine?.connection
    return connection && connection !== 'connected'
      ? { text: project.name, hint: MACHINE_CONNECTION_LABEL[connection] }
      : { text: project.name }
  },
  // A worktree the person renamed is called what they called it; its branch is the hover text.
  leafLabel: (leaf) =>
    leaf.branchRef && !(leaf.title && leaf.kind === 'worktree')
      ? { text: leaf.branchRef, mono: true }
      : { text: leaf.title ?? 'Untitled', mono: false },
  leafSecondary: (leaf) =>
    leaf.branchRef && leaf.title && leaf.kind === 'worktree'
      ? leaf.branchRef
      : leaf.branchRef
        ? leaf.title
        : undefined,
  // A cloud task with no worktree yet is still a task, not a worktree.
  leafNoun: (leaf) => (leaf.kind === 'task' ? 'Task' : 'Worktree'),
  createLeafLabel: () => 'New session',
  createProjectLabel: 'Add project',
  projectMenu,
  leafMenu: (leaf) =>
    leaf.machine !== undefined
      ? []
      : leaf.kind === 'checkout'
        ? checkoutMenu(options)
        : worktreeMenu(),
})
