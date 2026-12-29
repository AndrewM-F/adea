import {
  sidebarGroupModes,
  type SidebarGroupMode,
  type WorkspaceAccent,
  type WorkspaceLogo,
} from '@adea-ai/types'

/**
 * The view-neutral Workspace › Project › Leaf hierarchy (ADR 0011). Everything
 * in this module is pure data: no Solid, no DOM, no fetching. Hosts project
 * their cloud and desktop sources into these shapes and the components render
 * them unchanged in the Dev, Chat and Virtual views.
 */

/** What a leaf needs from the user, in precedence order (first wins). */
/** `sleeping`: the leaf's sessions are asleep (adea#394); opening one wakes its agent. */
export type LeafStatus = 'needs_you' | 'running' | 'in_review' | 'idle' | 'sleeping'

export const leafStatusOrder: readonly LeafStatus[] = [
  'needs_you',
  'running',
  'in_review',
  'idle',
  'sleeping',
]

/** The words a status is announced and labelled with; colour is never the only signal. */
export const leafStatusLabel: Readonly<Record<LeafStatus, string>> = {
  needs_you: 'Needs you',
  running: 'Running',
  in_review: 'In review',
  idle: 'Idle',
  sleeping: 'Sleeping',
}

export type LeafKind = 'checkout' | 'worktree' | 'task'

/** What kind of computer a host is; it picks the host mark's icon. */
export type NavHostKind = 'this-computer' | 'laptop' | 'desktop' | 'server' | 'cloud'

/**
 * The machine a leaf's folder is on, as its host mark shows it: an icon for the kind, an off
 * variant when it cannot be reached, and the words its tooltip and screen readers give.
 */
export type NavHost = Readonly<{
  kind: NavHostKind
  /** The person's name for the machine, or "This computer". */
  title: string
  /** The tooltip and accessible text, e.g. "On devbox · Linux · reachable". */
  label: string
  /** Not reachable now: the mark is drawn in its off variant. */
  off: boolean
}>

export type NavLeaf = Readonly<{
  /** Stable identity: the worktree id for checkout/worktree leaves, else the task id. */
  id: string
  kind: LeafKind
  projectId: string
  worktreeId?: string
  taskId?: string
  /** Task title (or worktree title) when one exists. */
  title?: string
  /** The branch as actually checked out. */
  branchRef?: string
  /**
   * A small muted monospace line under the label (Dev: the branch a session works on when the
   * session, not its branch, is the row's name).
   */
  secondaryLine?: string
  status: LeafStatus
  /**
   * How many agents are working in this leaf while its status is `running` (for example two Pi
   * terminals in one session). Absent means one. The collapsed project summary adds these.
   */
  runningCount?: number
  /**
   * What the status means for this leaf, said on hover: for `needs_you`, what the person is
   * asked for (a reply, an approval, a sign-in). Absent shows the status label alone.
   */
  statusDetail?: string
  /**
   * The person has seen this leaf's wait (Dev: focused the pane that needs them): it keeps its
   * `needs_you` status but shows no dot and is not counted in "N needs you", as its tab shows none.
   */
  needsYouSeen?: boolean
  diff?: Readonly<{ added: number; removed: number }>
  pullRequest?: Readonly<{ number: number }>
  /**
   * Unread conversation activity on the leaf (Chat and Virtual): a count, or
   * a manual unread mark with no count. Absent or zero shows nothing.
   */
  unread?: Readonly<{ count: number; marked: boolean }>
  /** Pinned on this device: listed first among its project's sessions, with a pin mark. */
  pinned?: boolean
  /** ISO-8601 timestamp of the latest activity. */
  lastActivityAt: string
  /**
   * Set when the leaf is an approved folder on an SSH machine rather than a worktree: the machine's
   * name. Such a leaf is a location, so it offers none of a worktree's actions.
   */
  machine?: string
  /** The machine the leaf's folder is on; the row shows its host mark. Absent shows none. */
  host?: NavHost
  /**
   * The divider the leaf is listed under, after the project's other leaves (Dev: "Sandboxes" for
   * Sandbox sessions, which are not worktrees). Absent lists it under `leafDividerLabel`.
   */
  group?: string
}>

export type ProjectSource = 'none' | 'local_repo' | 'remote_only'

export type NavProject = Readonly<{
  id: string
  name: string
  iconKey?: string
  /** A theme accent or custom `#rrggbb` painting the project's icon; null or absent inherits the workspace accent. */
  accent?: WorkspaceAccent | null
  source: ProjectSource
  sortOrder: number
  /** Pinned on this device: listed before the other projects, with a pin mark. */
  pinned?: boolean
  leaves: readonly NavLeaf[]
  /**
   * The divider between the checkout row and the other leaves; "Worktrees" when absent (Dev:
   * "Sessions" when sessions share the checkout).
   */
  leafDividerLabel?: string
  /**
   * Set when the project row stands for an SSH machine: its leaves are the folders a person
   * approved on it. The project actions (settings, new session) do not apply to it.
   */
  machine?: Readonly<{ connection: 'connected' | 'connecting' | 'needs_login' | 'unreachable' }>
}>

export type NavWorkspace = Readonly<{
  id: string
  name: string
  logo: WorkspaceLogo
  accent: WorkspaceAccent | null
  sortOrder: number
  /** The caller's Home workspace. */
  isHome?: boolean
  /** Present for the active workspace only: the sidebar shows one workspace at a time. */
  projects?: readonly NavProject[]
}>

export type NavTree = Readonly<{
  activeWorkspaceId: string
  /** The active workspace; the sidebar never lists the member's other workspaces. */
  workspaces: readonly NavWorkspace[]
}>

function activityTime(leaf: NavLeaf): number {
  const time = Date.parse(leaf.lastActivityAt)
  return Number.isFinite(time) ? time : 0
}

/**
 * Most recent first; ties fall back to id so the order is deterministic. Each leaf's time is read
 * once for the sort, not on every comparison.
 */
function sortByRecentActivity<T>(items: readonly T[], leafOf: (item: T) => NavLeaf): T[] {
  return items
    .map((item) => {
      const leaf = leafOf(item)
      return { item, time: activityTime(leaf), id: leaf.id }
    })
    .toSorted((left, right) => right.time - left.time || left.id.localeCompare(right.id))
    .map((keyed) => keyed.item)
}

/**
 * Checkout first, then pinned leaves, then everything else most recent first. Leaves with a
 * `group` come after the rest, each group together, in the order its first leaf was listed.
 */
export function sortProjectLeaves(leaves: readonly NavLeaf[]): NavLeaf[] {
  const groupOrder = new Map<string, number>()
  for (const leaf of leaves)
    if (leaf.group !== undefined && !groupOrder.has(leaf.group))
      groupOrder.set(leaf.group, groupOrder.size + 1)
  const rank = (leaf: NavLeaf) => (leaf.group === undefined ? 0 : groupOrder.get(leaf.group)!)
  return leaves
    .map((leaf) => ({ leaf, time: activityTime(leaf) }))
    .toSorted((left, right) => {
      if (left.leaf.kind === 'checkout' && right.leaf.kind !== 'checkout') return -1
      if (right.leaf.kind === 'checkout' && left.leaf.kind !== 'checkout') return 1
      if (rank(left.leaf) !== rank(right.leaf)) return rank(left.leaf) - rank(right.leaf)
      if (Boolean(left.leaf.pinned) !== Boolean(right.leaf.pinned)) return left.leaf.pinned ? -1 : 1
      return right.time - left.time || left.leaf.id.localeCompare(right.leaf.id)
    })
    .map((keyed) => keyed.leaf)
}

/** The leaves that carry a `group`, gathered under each label in the order they are listed. */
export function leafGroups(
  leaves: readonly NavLeaf[]
): readonly Readonly<{ label: string; leaves: readonly NavLeaf[] }>[] {
  const groups = new Map<string, NavLeaf[]>()
  for (const leaf of leaves) {
    if (leaf.group === undefined) continue
    const list = groups.get(leaf.group)
    if (list) list.push(leaf)
    else groups.set(leaf.group, [leaf])
  }
  return [...groups].map(([label, grouped]) => ({ label, leaves: grouped }))
}

export type ProjectSummary = Readonly<{
  total: number
  needsYou: number
  running: number
  inReview: number
  idle: number
}>

/** A leaf that waits for the person and still shows it: its wait has not been seen. */
export function leafNeedsYou(leaf: Pick<NavLeaf, 'status' | 'needsYouSeen'>): boolean {
  return leaf.status === 'needs_you' && !leaf.needsYouSeen
}

export function projectSummary(project: Pick<NavProject, 'leaves'>): ProjectSummary {
  let needsYou = 0
  let running = 0
  let inReview = 0
  let idle = 0
  for (const leaf of project.leaves) {
    if (leaf.status === 'needs_you' && !leaf.needsYouSeen) needsYou += 1
    else if (leaf.status === 'running') running += Math.max(1, leaf.runningCount ?? 1)
    else if (leaf.status === 'in_review') inReview += 1
    else idle += 1
  }
  return { total: project.leaves.length, needsYou, running, inReview, idle }
}

/** The one-line summary a collapsed project shows: the most urgent count only. */
export function projectCollapsedSummary(project: Pick<NavProject, 'leaves'>): string | undefined {
  const summary = projectSummary(project)
  if (summary.needsYou > 0) return `${summary.needsYou} needs you`
  if (summary.running > 0) return `${summary.running} running`
  return undefined
}

/** One of the sidebar's groupings; the ids come from `@adea-ai/types`. */
export type NavGroupMode = SidebarGroupMode

const navGroupModeCopy: Readonly<Record<NavGroupMode, { label: string; description: string }>> = {
  project: { label: 'Project', description: 'Each project with its worktrees and tasks.' },
  status: { label: 'Status', description: 'What needs you first, then running work.' },
  recent: { label: 'Recent', description: 'Everything, most recent activity first.' },
}

/** The grouping menu, in the order `sidebarGroupModes` declares. */
export const navGroupModes: readonly Readonly<{
  mode: NavGroupMode
  label: string
  description: string
}>[] = sidebarGroupModes.map((mode) => ({ mode, ...navGroupModeCopy[mode] }))

/** A leaf outside its project's tree carries the project's name with it. */
export type NavLeafEntry = Readonly<{
  leaf: NavLeaf
  projectId: string
  projectName: string
}>

export type NavProjectGroup = Readonly<{
  project: NavProject
  leaves: readonly NavLeaf[]
}>

export type NavStatusGroup = Readonly<{
  status: LeafStatus
  label: string
  items: readonly NavLeafEntry[]
}>

export type NavGrouping =
  | Readonly<{ mode: 'project'; projects: readonly NavProjectGroup[] }>
  | Readonly<{ mode: 'status'; groups: readonly NavStatusGroup[] }>
  | Readonly<{ mode: 'recent'; items: readonly NavLeafEntry[] }>

/** Pinned projects first, then the member's own order. */
function sortProjects(projects: readonly NavProject[]): NavProject[] {
  return projects.toSorted(
    (left, right) =>
      Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)) ||
      left.sortOrder - right.sortOrder ||
      left.name.localeCompare(right.name)
  )
}

// Grouping wrappers are cached by input identity. `stabilizeNavTree` keeps an
// unchanged project or leaf the same object across reloads, so reusing its
// wrapper lets keyed `<For>` rows survive a change elsewhere in the tree
// instead of remounting every row (and losing focus and open menus).
const projectGroups = new WeakMap<NavProject, NavProjectGroup>()
const leafEntries = new WeakMap<NavLeaf, NavLeafEntry>()

function projectGroup(project: NavProject): NavProjectGroup {
  let group = projectGroups.get(project)
  if (!group) {
    group = { project, leaves: sortProjectLeaves(project.leaves) }
    projectGroups.set(project, group)
  }
  return group
}

function leafEntry(leaf: NavLeaf, project: NavProject): NavLeafEntry {
  const cached = leafEntries.get(leaf)
  if (cached && cached.projectId === project.id && cached.projectName === project.name)
    return cached
  const entry = { leaf, projectId: project.id, projectName: project.name }
  leafEntries.set(leaf, entry)
  return entry
}

function entries(projects: readonly NavProject[]): NavLeafEntry[] {
  return sortProjects(projects).flatMap((project) =>
    project.leaves.map((leaf) => leafEntry(leaf, project))
  )
}

/**
 * Group the active workspace's projects for one of the three sidebar modes:
 * `project` keeps the hierarchy (projects by sort order, checkout first then
 * most recent), `status` buckets every leaf by status in precedence order with
 * empty buckets omitted, and `recent` is one flat list, most recent first.
 */
export function groupTree(projects: readonly NavProject[], mode: NavGroupMode): NavGrouping {
  if (mode === 'project') {
    return {
      mode,
      projects: sortProjects(projects).map(projectGroup),
    }
  }
  const all = entries(projects)
  if (mode === 'recent') return { mode, items: sortByRecentActivity(all, (entry) => entry.leaf) }
  return {
    mode,
    groups: leafStatusOrder
      .map((status) => ({
        status,
        label: leafStatusLabel[status],
        items: sortByRecentActivity(
          all.filter((entry) => entry.leaf.status === status),
          (entry) => entry.leaf
        ),
      }))
      .filter((group) => group.items.length > 0),
  }
}

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * Carry forward the previous grouping's objects wherever nothing changed, so
 * a memo over `groupTree` hands keyed lists the same wrappers and the rows of
 * untouched groups stay mounted.
 */
export function reuseGrouping(previous: NavGrouping | undefined, next: NavGrouping): NavGrouping {
  if (!previous || previous.mode !== next.mode) return next
  if (previous.mode === 'project' && next.mode === 'project')
    return sameItems(previous.projects, next.projects) ? previous : next
  if (previous.mode === 'recent' && next.mode === 'recent')
    return sameItems(previous.items, next.items) ? previous : next
  if (previous.mode === 'status' && next.mode === 'status') {
    const before = new Map(previous.groups.map((group) => [group.status, group]))
    const groups = next.groups.map((group) => {
      const old = before.get(group.status)
      return old && sameItems(old.items, group.items) ? old : group
    })
    return sameItems(previous.groups, groups) ? previous : { mode: 'status', groups }
  }
  return next
}

/** The active workspace, or undefined when the id names none of them. */
export function activeWorkspace(tree: NavTree): NavWorkspace | undefined {
  return tree.workspaces.find((workspace) => workspace.id === tree.activeWorkspaceId)
}

type PlainRecord = Readonly<Record<string, unknown>>

/**
 * Structural equality for the tree's plain data (records, arrays, primitives),
 * returning at the first difference. A key holding `undefined` equals an
 * absent key, so optional fields spread in or left out compare alike.
 */
function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
    return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameData(left[index], right[index])) return false
    return true
  }
  const leftRecord = left as PlainRecord
  const rightRecord = right as PlainRecord
  for (const key of Object.keys(leftRecord)) {
    if (!sameData(leftRecord[key], rightRecord[key])) return false
  }
  for (const key of Object.keys(rightRecord)) {
    if (Object.hasOwn(leftRecord, key)) continue
    if (rightRecord[key] !== undefined) return false
  }
  return true
}

/**
 * Whether two snapshots of a project draw the same project row: everything but its leaves, which
 * the rows under it draw. A row's own controls are rebuilt only when this changes.
 */
export function sameProjectRow(left: NavProject, right: NavProject): boolean {
  if (left === right) return true
  const { leaves: _left, ...leftRow } = left
  const { leaves: _right, ...rightRow } = right
  return sameData(leftRow, rightRow)
}

function stabilizeLeaves(previous: NavProject, next: NavProject): NavProject {
  const priorLeaves = new Map(previous.leaves.map((leaf) => [leaf.id, leaf]))
  return {
    ...next,
    leaves: next.leaves.map((leaf) => {
      const priorLeaf = priorLeaves.get(leaf.id)
      return priorLeaf && sameData(priorLeaf, leaf) ? priorLeaf : leaf
    }),
  }
}

function stabilizeProjects(
  previous: readonly NavProject[],
  next: readonly NavProject[]
): readonly NavProject[] {
  const priorProjects = new Map(previous.map((project) => [project.id, project]))
  return next.map((project) => {
    const priorProject = priorProjects.get(project.id)
    if (!priorProject) return project
    if (sameData(priorProject, project)) return priorProject
    return stabilizeLeaves(priorProject, project)
  })
}

/**
 * Keep the previous tree's objects wherever a rebuild produced an equal
 * value. The shared tree renders its workspaces, projects and leaves keyed by
 * object identity, so a refresh that changed nothing (a 30s poll, a settled
 * query, a read-state refetch) must not remount rows: that would drop keyboard
 * focus and open menus mid-interaction. Only what actually changed is
 * replaced, and an unchanged rebuild returns `previous` itself.
 *
 */
export function stabilizeNavTree(previous: NavTree | undefined, next: NavTree): NavTree {
  if (!previous) return next
  const previousWorkspaces = new Map(previous.workspaces.map((entry) => [entry.id, entry]))
  let changed = previous.workspaces.length !== next.workspaces.length
  const workspaces = next.workspaces.map((workspace, index) => {
    const prior = previousWorkspaces.get(workspace.id)
    if (prior && sameData(prior, workspace)) {
      if (previous.workspaces[index] !== prior) changed = true
      return prior
    }
    changed = true
    if (!prior?.projects || !workspace.projects) return workspace
    return { ...workspace, projects: stabilizeProjects(prior.projects, workspace.projects) }
  })
  if (!changed && previous.activeWorkspaceId === next.activeWorkspaceId) return previous
  return { ...next, workspaces }
}

/** A compact relative time and the words it is announced with. */
export type NavTimeAgo = Readonly<{ text: string; label: string }>

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY
const ENGLISH_SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const
// For modern instants, local Date fields render the existing en-US month/day
// format without capturing the machine's default timezone in an Intl object.
const MODERN_DATES_START = Date.UTC(1900, 0, 2)

let taskZone: string | undefined
let zoneFormats: { zone: string; formats: Map<string, Intl.DateTimeFormat> } | undefined

/** The machine's time zone, read once per task: a zone change reaches the page between tasks. */
function timeZoneOfTask(): string {
  if (taskZone === undefined) {
    taskZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    queueMicrotask(() => {
      taskZone = undefined
    })
  }
  return taskZone
}

/**
 * A date formatter in the machine's time zone as it is now. An `Intl.DateTimeFormat` keeps the zone
 * it was built in, so a formatter kept for the page's life would show the old zone after a change
 * (a0e0cf65c). Formatters are built once per zone and `key`: a key names one locale and option set,
 * and a task's rows share the zone read.
 */
export function zonedDateFormat(
  key: string,
  locales: string | undefined,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  const zone = timeZoneOfTask()
  if (zoneFormats?.zone !== zone) zoneFormats = { zone, formats: new Map() }
  let format = zoneFormats.formats.get(key)
  if (!format) {
    format = new Intl.DateTimeFormat(locales, { ...options, timeZone: zone })
    zoneFormats.formats.set(key, format)
  }
  return format
}

function unitLabel(count: number, unit: string): string {
  return `Active ${count} ${count === 1 ? unit : `${unit}s`} ago`
}

/**
 * How long ago a leaf was last active, for the sidebar's meta column:
 * "now", "4m", "1h", "3d", "2w", then the date ("Mar 4"). Undefined when the
 * timestamp cannot be read. `now` is injected so the row can tick and tests
 * stay deterministic.
 */
export function navTimeAgo(iso: string, now: number): NavTimeAgo | undefined {
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return undefined
  const elapsed = Math.max(0, now - then)
  if (elapsed < MINUTE) return { text: 'now', label: 'Active just now' }
  if (elapsed < HOUR) {
    const minutes = Math.floor(elapsed / MINUTE)
    return { text: `${minutes}m`, label: unitLabel(minutes, 'minute') }
  }
  if (elapsed < DAY) {
    const hours = Math.floor(elapsed / HOUR)
    return { text: `${hours}h`, label: unitLabel(hours, 'hour') }
  }
  if (elapsed < WEEK) {
    const days = Math.floor(elapsed / DAY)
    return { text: `${days}d`, label: unitLabel(days, 'day') }
  }
  if (elapsed < 5 * WEEK) {
    const weeks = Math.floor(elapsed / WEEK)
    return { text: `${weeks}w`, label: unitLabel(weeks, 'week') }
  }
  const local = new Date(then)
  const date =
    then < MODERN_DATES_START
      ? local.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : `${ENGLISH_SHORT_MONTHS[local.getMonth()]} ${local.getDate()}`
  return { text: date, label: `Active ${date}` }
}

/**
 * The help under an active workspace with no projects: what is missing and
 * how to start, offering only the action the host wired.
 */
export function emptyWorkspaceHint(projectNoun: string, create: boolean): string {
  const empty = `No ${projectNoun.toLowerCase()}s yet.`
  return create ? `${empty} Use the add button above to start one.` : empty
}
