// Session groups (adea#397): named collections of links to existing Dev sessions, across projects
// and machines. A group is navigation metadata kept in the scope's project/session authority
// record: putting or deleting one never touches a member session, its terminals, its transcript or
// its worktree. Edits are optimistic: an update or delete names the version it read, and a group
// changed meanwhile (another window, another client) refuses `stale_version` with the current
// version, so two people's edits never silently overwrite each other.
import {
  SESSION_GROUPS_MAX,
  SESSION_GROUP_MEMBERS_MAX,
  type SessionGroup,
  type SessionGroupMember,
} from '../../../../../../packages/types/src/dev-runtime'

import { DevAuthorityError } from '../authority'

export type SessionGroupPut = Readonly<{
  groupId?: string
  expectedVersion?: number
  name: string
  objective?: string
  taskId?: string
  pinned: boolean
  order: number
  members: readonly SessionGroupMember[]
}>

const GROUP_ID_PATTERN = /^grp_[0-9a-f-]{36}$/

const memberKey = (member: SessionGroupMember) =>
  `${member.hostId ?? 'local'}\u0000${member.runtimeSessionId}`

/** The members once each, in the order they were given; a repeat keeps its first place. */
function distinctMembers(members: readonly SessionGroupMember[]): SessionGroupMember[] {
  const seen = new Set<string>()
  const kept: SessionGroupMember[] = []
  for (const member of members) {
    const key = memberKey(member)
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(
      member.hostId === undefined
        ? { runtimeSessionId: member.runtimeSessionId }
        : { runtimeSessionId: member.runtimeSessionId, hostId: member.hostId }
    )
  }
  return kept
}

/** Groups in the order they list: pinned first, then by `order`, then by when they were made. */
export function orderedSessionGroups(groups: readonly SessionGroup[]): SessionGroup[] {
  return groups.toSorted(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      left.order - right.order ||
      left.createdAt.localeCompare(right.createdAt) ||
      left.id.localeCompare(right.id)
  )
}

/**
 * Creates a group (no `groupId`) or replaces one's fields and member list (`groupId` with the
 * `expectedVersion` the caller read). Returns the groups as they are after the write.
 */
export function putSessionGroup(
  groups: readonly SessionGroup[],
  body: SessionGroupPut,
  now: string,
  newId: () => string
): Readonly<{ groups: SessionGroup[]; group: SessionGroup }> {
  const name = body.name.replace(/\s+/g, ' ').trim()
  if (!name) throw new DevAuthorityError('invalid_state', 'a group name cannot be blank')
  const objective = body.objective?.trim()
  const members = distinctMembers(body.members)
  if (members.length > SESSION_GROUP_MEMBERS_MAX)
    throw new DevAuthorityError(
      'limit_exceeded',
      `a group lists at most ${SESSION_GROUP_MEMBERS_MAX} sessions`
    )
  const fields = {
    name,
    ...(objective ? { objective } : {}),
    ...(body.taskId ? { taskId: body.taskId } : {}),
    pinned: body.pinned,
    order: body.order,
    members,
  }
  if (body.groupId === undefined) {
    if (body.expectedVersion !== undefined)
      throw new DevAuthorityError('invalid_state', 'a new group has no version to expect')
    if (groups.length >= SESSION_GROUPS_MAX)
      throw new DevAuthorityError(
        'limit_exceeded',
        `a workspace keeps at most ${SESSION_GROUPS_MAX} session groups`
      )
    const group: SessionGroup = {
      id: `grp_${newId()}`,
      ...fields,
      createdAt: now,
      updatedAt: now,
      version: 1,
    }
    return { groups: [...groups, group], group }
  }
  const current = groups.find((group) => group.id === body.groupId)
  if (!current) throw new DevAuthorityError('not_found', 'the session group no longer exists')
  if (body.expectedVersion !== current.version)
    throw new DevAuthorityError(
      'stale_version',
      `the session group changed meanwhile (version ${current.version})`,
      current.version
    )
  const next: SessionGroup = {
    id: current.id,
    ...fields,
    createdAt: current.createdAt,
    updatedAt: now,
    version: current.version + 1,
  }
  return { groups: groups.map((group) => (group.id === current.id ? next : group)), group: next }
}

/** Removes a group (never its sessions); returns the groups left and the group as it was. */
export function deleteSessionGroup(
  groups: readonly SessionGroup[],
  groupId: string,
  expectedVersion: number
): Readonly<{ groups: SessionGroup[]; group: SessionGroup }> {
  const current = groups.find((group) => group.id === groupId)
  if (!current) throw new DevAuthorityError('not_found', 'the session group no longer exists')
  if (current.version !== expectedVersion)
    throw new DevAuthorityError(
      'stale_version',
      `the session group changed meanwhile (version ${current.version})`,
      current.version
    )
  return { groups: groups.filter((group) => group.id !== groupId), group: current }
}

/** Whether a stored group list still has the shape this host writes (fail closed on load). */
export function storedSessionGroupsValid(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > SESSION_GROUPS_MAX) return false
  const ids = new Set<string>()
  for (const group of value as unknown[]) {
    if (typeof group !== 'object' || group === null) return false
    const item = group as Record<string, unknown>
    if (typeof item.id !== 'string' || !GROUP_ID_PATTERN.test(item.id) || ids.has(item.id))
      return false
    ids.add(item.id)
    if (typeof item.name !== 'string' || item.name.length === 0 || item.name.length > 80)
      return false
    if (typeof item.pinned !== 'boolean') return false
    if (!Number.isSafeInteger(item.order) || (item.order as number) < 0) return false
    if (!Number.isSafeInteger(item.version) || (item.version as number) < 1) return false
    if (typeof item.createdAt !== 'string' || typeof item.updatedAt !== 'string') return false
    if (!Array.isArray(item.members) || item.members.length > SESSION_GROUP_MEMBERS_MAX)
      return false
    for (const member of item.members as unknown[]) {
      if (typeof member !== 'object' || member === null) return false
      const entry = member as Record<string, unknown>
      if (typeof entry.runtimeSessionId !== 'string' || entry.runtimeSessionId.length === 0)
        return false
      if (entry.hostId !== undefined && typeof entry.hostId !== 'string') return false
    }
  }
  return true
}
