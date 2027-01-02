// adea#397: session groups are links to sessions kept in the project/session authority record.
// Edits are optimistic (a stale version refuses), members are kept once in order, and deleting a
// group returns it as it was without touching any session.
import { describe, expect, test } from 'bun:test'

import { DevAuthorityError } from '../shell/src/dev-runtime/authority'
import {
  deleteSessionGroup,
  orderedSessionGroups,
  putSessionGroup,
  storedSessionGroupsValid,
} from '../shell/src/dev-runtime/project-session/session-groups'
import {
  SESSION_GROUPS_MAX,
  SESSION_GROUP_MEMBERS_MAX,
  SESSION_GROUP_PROJECTS_MAX,
  devOperationDecoders,
  type SessionGroup,
} from '../../../packages/types/src/dev-runtime'

const AT = '2026-12-15T12:00:00.000Z'
let next = 0
const newId = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`

function create(groups: readonly SessionGroup[], name: string, extra = {}) {
  return putSessionGroup(
    groups,
    { name, pinned: false, order: 0, members: [], ...extra },
    AT,
    newId
  )
}

function refusal(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof DevAuthorityError ? error.code : 'other'
  }
  return undefined
}

describe('session groups (adea#397)', () => {
  test('a new group gets an id, version 1 and its members once each, in order', () => {
    const { groups, group } = create([], '  Launch   week ', {
      objective: ' Ship the release ',
      members: [
        { runtimeSessionId: 'rs_a' },
        { runtimeSessionId: 'rs_b', hostId: 'direct:mac-mini' },
        { runtimeSessionId: 'rs_a' },
      ],
    })
    expect(groups).toHaveLength(1)
    expect(group.id).toMatch(/^grp_/)
    expect(group.name).toBe('Launch week')
    expect(group.objective).toBe('Ship the release')
    expect(group.version).toBe(1)
    expect(group.members).toEqual([
      { runtimeSessionId: 'rs_a' },
      { runtimeSessionId: 'rs_b', hostId: 'direct:mac-mini' },
    ])
    expect(storedSessionGroupsValid(groups)).toBe(true)
  })

  test('an update needs the version it read; a concurrent edit refuses stale_version', () => {
    const { groups, group } = create([], 'One')
    const renamed = putSessionGroup(
      groups,
      { groupId: group.id, expectedVersion: 1, name: 'Two', pinned: true, order: 0, members: [] },
      AT,
      newId
    )
    expect(renamed.group).toMatchObject({ name: 'Two', pinned: true, version: 2 })
    expect(
      refusal(() =>
        putSessionGroup(
          renamed.groups,
          {
            groupId: group.id,
            expectedVersion: 1,
            name: 'Three',
            pinned: false,
            order: 0,
            members: [],
          },
          AT,
          newId
        )
      )
    ).toBe('stale_version')
    expect(
      refusal(() =>
        putSessionGroup(
          renamed.groups,
          {
            groupId: 'grp_missing',
            expectedVersion: 1,
            name: 'X',
            pinned: false,
            order: 0,
            members: [],
          },
          AT,
          newId
        )
      )
    ).toBe('not_found')
    expect(refusal(() => create([], '   '))).toBe('invalid_state')
  })

  test('deleting a group keeps every other group and needs the current version', () => {
    const first = create([], 'A')
    const second = create(first.groups, 'B', { members: [{ runtimeSessionId: 'rs_a' }] })
    expect(refusal(() => deleteSessionGroup(second.groups, second.group.id, 2))).toBe(
      'stale_version'
    )
    const removed = deleteSessionGroup(second.groups, second.group.id, 1)
    expect(removed.group.members).toEqual([{ runtimeSessionId: 'rs_a' }])
    expect(removed.groups.map((group) => group.name)).toEqual(['A'])
  })

  test('limits hold for groups and members', () => {
    let groups: SessionGroup[] = []
    for (let index = 0; index < SESSION_GROUPS_MAX; index += 1)
      groups = create(groups, `G${index}`).groups
    expect(refusal(() => create(groups, 'One more'))).toBe('limit_exceeded')
    const members = Array.from({ length: SESSION_GROUP_MEMBERS_MAX + 1 }, (_, index) => ({
      runtimeSessionId: `rs_${index}`,
    }))
    expect(refusal(() => create([], 'Big', { members }))).toBe('limit_exceeded')
  })

  test('whole projects are kept once each, left out when there are none, and bounded', () => {
    const { groups, group } = create([], 'Launch', {
      projects: [
        { projectId: 'p1' },
        { projectId: 'p1', instanceId: 'folder-2' },
        { projectId: 'p1', hostId: 'direct:mac-mini' },
        { projectId: 'p1' },
      ],
    })
    expect(group.projects).toEqual([
      { projectId: 'p1' },
      { projectId: 'p1', instanceId: 'folder-2' },
      { projectId: 'p1', hostId: 'direct:mac-mini' },
    ])
    expect(storedSessionGroupsValid(groups)).toBe(true)
    expect(
      devOperationDecoders['dev.sessionGroup.put'].reply({
        schemaVersion: 1,
        operation: 'dev.sessionGroup.put',
        requestId: newId(),
        ok: true,
        observedAt: AT,
        value: group,
      })
    ).toMatchObject({ value: group })
    expect('projects' in create([], 'Plain', { projects: [] }).group).toBe(false)
    const projects = Array.from({ length: SESSION_GROUP_PROJECTS_MAX + 1 }, (_, index) => ({
      projectId: `p${index}`,
    }))
    expect(refusal(() => create([], 'Big', { projects }))).toBe('limit_exceeded')
    for (const wrong of ['p1', [{}], [null], [{ projectId: 'p1', instanceId: 1 }], projects])
      expect(storedSessionGroupsValid([{ ...group, projects: wrong }])).toBe(false)
  })

  test('groups list pinned first, then by order', () => {
    const a = create([], 'A', { order: 1 })
    const b = create(a.groups, 'B', { order: 0 })
    const c = create(b.groups, 'C', { order: 5, pinned: true })
    expect(orderedSessionGroups(c.groups).map((group) => group.name)).toEqual(['C', 'B', 'A'])
  })

  test('a stored list in the wrong shape fails closed', () => {
    expect(storedSessionGroupsValid([{ id: 'nope', name: 'x' }])).toBe(false)
    expect(storedSessionGroupsValid('x')).toBe(false)
    const { groups } = create([], 'A')
    expect(storedSessionGroupsValid([...groups, ...groups])).toBe(false)
  })
})
