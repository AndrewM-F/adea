/*
 * Session groups as the Dev sidebar shows them (adea#397). Pure data: no Solid, no DOM, no fetching.
 *
 * A group lists links to sessions and to whole projects. Each is resolved against the rows this
 * window lists (local ones, and ones on paired machines this computer may see). A link that
 * resolves to nothing (archived, deleted, on a machine that is offline or no longer shared) draws
 * nothing, so a group shows no title, project or status from something the person cannot see here.
 *
 * The sidebar draws each row once: what a group lists leaves the projects list, and comes back
 * when it leaves the group. A listed project brings its whole row, so a session linked on its own
 * as well is drawn under it. Where two groups list the same thing (an edit made in another window,
 * or before each row had one place), the first draws it.
 * The group's own status is the most urgent of its sessions', as a project row's is.
 * The model follows T3 Code's thread groups (pingdotgg/t3code a4eb11a6, MIT); no code is copied.
 */
import type {
  SessionGroup,
  SessionGroupMember,
  SessionGroupProject,
} from '@adea-ai/types/dev-runtime'
import { directFolderHostId, parseFolderHostId } from '@adea-ai/types/machine-host'
import type { LeafStatus, NavLeaf, NavProject } from '@adea-ai/workspace-nav/model'

/** The sidebar rows a group's links point at, when they are listed now. */
export type GroupRows = Readonly<{
  project(link: SessionGroupProject): NavProject | undefined
  session(link: SessionGroupMember): Readonly<{ leaf: NavLeaf; project: NavProject }> | undefined
}>

export type SessionGroupView = Readonly<{
  group: SessionGroup
  /** The whole projects it draws, each without the sessions another group draws. */
  projects: readonly NavProject[]
  /** The sessions it draws on their own, each in its project with no other. */
  sessions: readonly NavProject[]
  status: LeafStatus
  /** Why it draws nothing: it lists nothing, or nothing it lists can be shown now. */
  empty?: 'new' | 'unavailable'
}>

export type GroupedRows = Readonly<{
  views: readonly SessionGroupView[]
  /** The projects as the list outside the groups draws them: without what a group draws. */
  ungrouped(projects: readonly NavProject[]): readonly NavProject[]
}>

/** One key per member: the machine it runs on and its session id. */
export function memberKey(member: SessionGroupMember): string {
  return `${member.hostId ?? 'local'}\u0000${member.runtimeSessionId}`
}

/** The member a local session is, or one on a paired machine (its machine id). */
export function memberFor(runtimeSessionId: string, peerMachineId?: string): SessionGroupMember {
  return peerMachineId === undefined
    ? { runtimeSessionId }
    : { runtimeSessionId, hostId: directFolderHostId(peerMachineId) }
}

/** The paired machine a link points at, or undefined for one on this computer. */
export function memberPeerMachine(member: Pick<SessionGroupMember, 'hostId'>): string | undefined {
  if (member.hostId === undefined) return undefined
  const parsed = parseFolderHostId(member.hostId)
  return parsed && parsed.kind === 'direct' ? parsed.id : undefined
}

/** One key per listed project: the machine it is on, its id and its folder. */
export function groupProjectKey(project: SessionGroupProject): string {
  return `${project.hostId ?? 'local'}\u0000${project.projectId}\u0000${project.instanceId ?? ''}`
}

/** A project on a paired machine (its machine id), as a group lists it. */
export function peerGroupProject(projectId: string, peerMachineId: string): SessionGroupProject {
  return { projectId, hostId: directFolderHostId(peerMachineId) }
}

/** Whether `group` lists the whole of `project`. */
export function listsProject(
  group: Pick<SessionGroup, 'projects'>,
  project: SessionGroupProject | undefined
): boolean {
  if (!project) return false
  const key = groupProjectKey(project)
  return (group.projects ?? []).some((listed) => groupProjectKey(listed) === key)
}

/**
 * What a person puts in a group: a whole project, or one session with the other sessions its row
 * stands for, which leave a group with it.
 */
export type GroupEntry =
  | Readonly<{ member: SessionGroupMember; others?: readonly SessionGroupMember[] }>
  | Readonly<{ project: SessionGroupProject }>

type GroupContents = Readonly<{
  members: readonly SessionGroupMember[]
  projects?: readonly SessionGroupProject[]
}>

/** The fields of a group with `entry` added at the end (once). */
export function withEntry<T extends GroupContents>(fields: T, entry: GroupEntry): T {
  if ('member' in entry) return { ...fields, members: withMember(fields.members, entry.member) }
  return listsProject(fields, entry.project)
    ? fields
    : { ...fields, projects: [...(fields.projects ?? []), entry.project] }
}

/** The fields of a group without `project`; sessions linked on their own stay. */
export function withoutProject<T extends GroupContents>(
  fields: T,
  project: SessionGroupProject
): T {
  const key = groupProjectKey(project)
  return {
    ...fields,
    projects: (fields.projects ?? []).filter((listed) => groupProjectKey(listed) !== key),
  }
}

/** Whether `group` lists what `entry` names, by itself (a project's sessions are not asked). */
export function holdsEntry(group: GroupContents, entry: GroupEntry): boolean {
  if (!('member' in entry)) return listsProject(group, entry.project)
  const keys = new Set([entry.member, ...(entry.others ?? [])].map(memberKey))
  return group.members.some((member) => keys.has(memberKey(member)))
}

/** The fields of a group without what `entry` names. */
export function withoutEntry<T extends GroupContents>(fields: T, entry: GroupEntry): T {
  if (!('member' in entry)) return withoutProject(fields, entry.project)
  return {
    ...fields,
    members: [entry.member, ...(entry.others ?? [])].reduce(withoutMember, fields.members),
  }
}

function groupStatus(leaves: readonly NavLeaf[]): LeafStatus {
  if (leaves.some((leaf) => leaf.status === 'needs_you' && !leaf.needsYouSeen)) return 'needs_you'
  if (leaves.some((leaf) => leaf.status === 'running')) return 'running'
  if (leaves.length > 0 && leaves.every((leaf) => leaf.status === 'sleeping')) return 'sleeping'
  return 'idle'
}

// The same project with the same sessions is the same object on the next read, so the rows of an
// unchanged project are not worked out again when something else in the sidebar changes.
const partsOf = new WeakMap<NavProject, Map<string, NavProject>>()

/** `project` with only the sessions `keep` names. */
function withLeaves(project: NavProject, keep: (leaf: NavLeaf) => boolean): NavProject {
  const leaves = project.leaves.filter(keep)
  if (leaves.length === project.leaves.length) return project
  const key = leaves.map((leaf) => leaf.id).join('\u0000')
  let parts = partsOf.get(project)
  if (!parts) partsOf.set(project, (parts = new Map()))
  let part = parts.get(key)
  if (!part) parts.set(key, (part = { ...project, leaves }))
  return part
}

/**
 * Gives every row its one place: resolves each group's links against the rows listed now, and
 * says what the projects list outside the groups still draws. With `projectsOnly` (sessions as
 * tabs) a project draws none of its sessions, so one that is linked as well has a row of its own.
 */
export function groupedRows(
  groups: readonly SessionGroup[],
  rows: GroupRows,
  projectsOnly = false
): GroupedRows {
  const drawnProjects = new Set<string>()
  const drawnLeaves = new Set<string>()
  const placed = groups.map((group) => {
    const projects: NavProject[] = []
    for (const link of group.projects ?? []) {
      const project = rows.project(link)
      if (!project || drawnProjects.has(project.id)) continue
      drawnProjects.add(project.id)
      projects.push(project)
    }
    const sessions = new Map<string, { project: NavProject; leafIds: Set<string> }>()
    for (const link of group.members) {
      const row = rows.session(link)
      if (!row || drawnLeaves.has(row.leaf.id)) continue
      if (!projectsOnly && projects.some((project) => project.id === row.project.id)) continue
      drawnLeaves.add(row.leaf.id)
      const held = sessions.get(row.project.id) ?? { project: row.project, leafIds: new Set() }
      held.leafIds.add(row.leaf.id)
      sessions.set(row.project.id, held)
    }
    return { group, projects, sessions: [...sessions.values()] }
  })
  const remaining = (project: NavProject) =>
    projectsOnly || drawnLeaves.size === 0
      ? project
      : withLeaves(project, (leaf) => !drawnLeaves.has(leaf.id))
  return {
    views: placed.map((place) => {
      const projects = place.projects.map(remaining)
      const sessions = place.sessions.map(({ project, leafIds }) =>
        withLeaves(project, (leaf) => leafIds.has(leaf.id))
      )
      const listed = place.group.members.length + (place.group.projects?.length ?? 0)
      return {
        group: place.group,
        projects,
        sessions,
        status: groupStatus([...projects, ...sessions].flatMap((project) => project.leaves)),
        ...(projects.length + sessions.length > 0
          ? {}
          : { empty: listed === 0 ? ('new' as const) : ('unavailable' as const) }),
      }
    }),
    ungrouped: (projects) =>
      drawnProjects.size + drawnLeaves.size === 0
        ? projects
        : projects.filter((project) => !drawnProjects.has(project.id)).map(remaining),
  }
}

/** The group's members with `member` added at the end (once). */
export function withMember(
  members: readonly SessionGroupMember[],
  member: SessionGroupMember
): SessionGroupMember[] {
  const key = memberKey(member)
  return members.some((entry) => memberKey(entry) === key) ? [...members] : [...members, member]
}

/** The group's members without `member`. */
export function withoutMember(
  members: readonly SessionGroupMember[],
  member: SessionGroupMember
): SessionGroupMember[] {
  const key = memberKey(member)
  return members.filter((entry) => memberKey(entry) !== key)
}

/**
 * New `order` values after moving `groupId` one place up or down among groups of the same pin
 * state, as the host lists them (pinned first). Only groups whose order changes are returned.
 */
export function reorderedGroups(
  groups: readonly SessionGroup[],
  groupId: string,
  direction: -1 | 1
): ReadonlyMap<string, number> {
  const index = groups.findIndex((group) => group.id === groupId)
  const moved = groups[index]
  if (!moved) return new Map()
  const peers = groups.filter((group) => group.pinned === moved.pinned)
  const at = peers.indexOf(moved)
  const target = at + direction
  if (target < 0 || target >= peers.length) return new Map()
  const next = [...peers]
  next.splice(at, 1)
  next.splice(target, 0, moved)
  const changes = new Map<string, number>()
  next.forEach((group, position) => {
    if (group.order !== position) changes.set(group.id, position)
  })
  return changes
}
