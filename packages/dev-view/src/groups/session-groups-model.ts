/*
 * Session groups as the Dev sidebar shows them (adea#397). Pure data: no Solid, no DOM, no fetching.
 *
 * A group lists links to sessions and to whole projects; it never holds either. Each is resolved
 * against the rows this window already lists (local ones, and ones on paired machines this computer
 * may see). A link that resolves to nothing (archived, deleted, on a machine that is offline or
 * no longer shared) is counted as unavailable and never named, so a group shows no title,
 * project or status from something the person cannot see here. A listed project brings every
 * session it has now, so a session linked on its own as well is drawn once, under its project.
 * The group's own status is the most urgent of its visible sessions', as a project row's is.
 * The model follows T3 Code's thread groups (pingdotgg/t3code a4eb11a6, MIT); no code is copied.
 */
import type {
  SessionGroup,
  SessionGroupMember,
  SessionGroupProject,
} from '@adea-ai/types/dev-runtime'
import { directFolderHostId, parseFolderHostId } from '@adea-ai/types/machine-host'
import type { LeafStatus } from '@adea-ai/workspace-nav/model'

/** What the sidebar knows about one row a member may point at. */
export type GroupMemberRow = Readonly<{
  leafId: string
  projectId: string
  label: string
  projectName: string
  status: LeafStatus
  /** The person has seen the row's wait: no dot, not counted as needing them. */
  needsYouSeen?: boolean
}>

export type GroupMemberView = GroupMemberRow & Readonly<{ member: SessionGroupMember; key: string }>

/** What the sidebar knows about one project row a group may list, with its sessions now. */
export type GroupProjectRow = Readonly<{
  /** The project row's own id in the sidebar. */
  rowId: string
  label: string
  sessions: readonly GroupMemberRow[]
}>

export type GroupProjectView = GroupProjectRow &
  Readonly<{ project: SessionGroupProject; key: string; status: LeafStatus }>

export type SessionGroupView = Readonly<{
  group: SessionGroup
  /** The whole projects it lists, drawn before the sessions linked on their own. */
  projectRows: readonly GroupProjectView[]
  /** The sessions linked on their own, without those drawn under a listed project. */
  members: readonly GroupMemberView[]
  /** Every session drawn in the group, its projects' included. */
  sessions: number
  /** Links this window cannot show: gone, archived, or on a machine not reachable now. */
  unavailable: number
  needsYou: number
  running: number
  status: LeafStatus
  /** How many projects the visible sessions and listed projects come from. */
  projects: number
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

/** What a person adds to a group: one session, or a whole project. */
export type GroupEntry =
  | Readonly<{ member: SessionGroupMember }>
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

function groupStatus(members: readonly GroupMemberRow[]): LeafStatus {
  if (members.some((member) => member.status === 'needs_you' && !member.needsYouSeen))
    return 'needs_you'
  if (members.some((member) => member.status === 'running')) return 'running'
  if (members.length > 0 && members.every((member) => member.status === 'sleeping'))
    return 'sleeping'
  return 'idle'
}

/**
 * Resolves every group's links against the rows listed now (`rowOf` and `projectRowOf` return
 * undefined for one that is not). With `projectsOnly` a listed project does not draw its sessions,
 * so a session of its own that is linked as well keeps its row.
 */
export function sessionGroupViews(
  groups: readonly SessionGroup[],
  rowOf: (member: SessionGroupMember) => GroupMemberRow | undefined,
  projectRowOf: (project: SessionGroupProject) => GroupProjectRow | undefined = () => undefined,
  projectsOnly = false
): SessionGroupView[] {
  return groups.map((group) => {
    const projectRows: GroupProjectView[] = []
    const members: GroupMemberView[] = []
    let unavailable = 0
    for (const project of group.projects ?? []) {
      const row = projectRowOf(project)
      if (row)
        projectRows.push({
          ...row,
          project,
          key: groupProjectKey(project),
          status: groupStatus(row.sessions),
        })
      else unavailable += 1
    }
    const sessions: GroupMemberRow[] = projectRows.flatMap((project) => project.sessions)
    const counted = new Set(sessions.map((session) => session.leafId))
    const drawn = new Set(projectsOnly ? [] : counted)
    for (const member of group.members) {
      const row = rowOf(member)
      if (!row) {
        unavailable += 1
        continue
      }
      if (drawn.has(row.leafId)) continue
      drawn.add(row.leafId)
      members.push({ ...row, member, key: memberKey(member) })
      if (!counted.has(row.leafId)) sessions.push(row)
    }
    return {
      group,
      projectRows,
      members,
      sessions: sessions.length,
      unavailable,
      needsYou: sessions.filter(
        (session) => session.status === 'needs_you' && !session.needsYouSeen
      ).length,
      running: sessions.filter((session) => session.status === 'running').length,
      status: groupStatus(sessions),
      projects: new Set([
        ...projectRows.map((project) => project.rowId),
        ...sessions.map((session) => session.projectId),
      ]).size,
    }
  })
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

/** A short line under a group's name: its size, where its sessions are, and what is hidden. */
export function groupSummary(view: SessionGroupView): string {
  // A new group says how it is filled; nothing else on the row does.
  if (!view.group.members.length && !view.group.projects?.length)
    return 'Empty. Add a project or session from its menu.'
  const parts: string[] = []
  const count = view.sessions
  parts.push(`${count} ${count === 1 ? 'session' : 'sessions'}`)
  if (view.projects > 1) parts.push(`${view.projects} projects`)
  else if (view.projectRows.length > 0) parts.push('1 project')
  if (view.unavailable > 0) parts.push(`${view.unavailable} unavailable`)
  return parts.join(' · ')
}
