/*
 * Session groups as the Dev sidebar shows them (adea#397). Pure data: no Solid, no DOM, no fetching.
 *
 * A group lists links to sessions; it never holds a session. Each member is resolved against the
 * rows this window already lists (local sessions, and sessions on paired machines this computer
 * may see). A member that resolves to nothing (archived, deleted, on a machine that is offline or
 * no longer shared) is counted as unavailable and never named, so a group shows no title,
 * project or status from a session the person cannot see here. The group's own status is the
 * most urgent of its visible members', as a project row's is. The model follows T3 Code's thread
 * groups (pingdotgg/t3code a4eb11a6, MIT); no code is copied.
 */
import type { SessionGroup, SessionGroupMember } from '@adea-ai/types/dev-runtime'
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

export type SessionGroupView = Readonly<{
  group: SessionGroup
  members: readonly GroupMemberView[]
  /** Members this window cannot show: gone, archived, or on a machine not reachable now. */
  unavailable: number
  needsYou: number
  running: number
  status: LeafStatus
  /** How many projects the visible members come from. */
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

/** The paired machine a member runs on, or undefined for a session on this computer. */
export function memberPeerMachine(member: SessionGroupMember): string | undefined {
  if (member.hostId === undefined) return undefined
  const parsed = parseFolderHostId(member.hostId)
  return parsed && parsed.kind === 'direct' ? parsed.id : undefined
}

function groupStatus(members: readonly GroupMemberView[]): LeafStatus {
  if (members.some((member) => member.status === 'needs_you' && !member.needsYouSeen))
    return 'needs_you'
  if (members.some((member) => member.status === 'running')) return 'running'
  if (members.length > 0 && members.every((member) => member.status === 'sleeping'))
    return 'sleeping'
  return 'idle'
}

/** Resolves every group's members against the rows listed now (`rowOf` returns undefined when not). */
export function sessionGroupViews(
  groups: readonly SessionGroup[],
  rowOf: (member: SessionGroupMember) => GroupMemberRow | undefined
): SessionGroupView[] {
  return groups.map((group) => {
    const members: GroupMemberView[] = []
    let unavailable = 0
    for (const member of group.members) {
      const row = rowOf(member)
      if (row) members.push({ ...row, member, key: memberKey(member) })
      else unavailable += 1
    }
    return {
      group,
      members,
      unavailable,
      needsYou: members.filter((member) => member.status === 'needs_you' && !member.needsYouSeen)
        .length,
      running: members.filter((member) => member.status === 'running').length,
      status: groupStatus(members),
      projects: new Set(members.map((member) => member.projectId)).size,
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
  const parts: string[] = []
  const count = view.members.length
  parts.push(`${count} ${count === 1 ? 'session' : 'sessions'}`)
  if (view.projects > 1) parts.push(`${view.projects} projects`)
  if (view.unavailable > 0) parts.push(`${view.unavailable} unavailable`)
  return parts.join(' · ')
}
