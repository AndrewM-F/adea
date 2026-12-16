// adea#397: a group resolves its members against the rows this window lists. Members it cannot
// show are counted, never named, and the group's status is its most urgent visible member's.
import { describe, expect, test } from 'bun:test'

import type { SessionGroup } from '@adea-ai/types/dev-runtime'
import {
  groupSummary,
  memberFor,
  memberPeerMachine,
  reorderedGroups,
  sessionGroupViews,
  withMember,
  withoutMember,
  type GroupMemberRow,
} from '../src/groups/session-groups-model'

const group = (id: string, more: Partial<SessionGroup> = {}): SessionGroup => ({
  id,
  name: id,
  pinned: false,
  order: 0,
  members: [],
  createdAt: '2026-12-15T12:00:00.000Z',
  updatedAt: '2026-12-15T12:00:00.000Z',
  version: 1,
  ...more,
})

const rows: Record<string, GroupMemberRow> = {
  local: { leafId: 'l1', projectId: 'p1', label: 'Fix login', projectName: 'web', status: 'idle' },
  remote: {
    leafId: 'peer-session:mini:rs_r',
    projectId: 'p2',
    label: 'Bench',
    projectName: 'api',
    status: 'needs_you',
  },
}

describe('session group views (adea#397)', () => {
  test('members across projects and machines resolve; unknown ones are only counted', () => {
    const members = [memberFor('rs_l'), memberFor('rs_r', 'mini'), memberFor('rs_gone')]
    const [view] = sessionGroupViews([group('g', { members })], (member) =>
      member.runtimeSessionId === 'rs_l'
        ? rows.local
        : memberPeerMachine(member) === 'mini'
          ? rows.remote
          : undefined
    )
    expect(view!.members.map((member) => member.label)).toEqual(['Fix login', 'Bench'])
    expect(view!.unavailable).toBe(1)
    expect(view!.needsYou).toBe(1)
    expect(view!.status).toBe('needs_you')
    expect(groupSummary(view!)).toBe('2 sessions · 2 projects · 1 unavailable')
    expect(JSON.stringify(view)).not.toContain('rs_gone"label')
  })

  test('a seen wait is not counted, and an all-asleep group reads as sleeping', () => {
    const [seen] = sessionGroupViews([group('g', { members: [memberFor('a')] })], () => ({
      ...rows.remote,
      needsYouSeen: true,
    }))
    expect(seen!.needsYou).toBe(0)
    const [asleep] = sessionGroupViews([group('g', { members: [memberFor('a')] })], () => ({
      ...rows.local,
      status: 'sleeping',
    }))
    expect(asleep!.status).toBe('sleeping')
  })

  test('members are added once and removed by machine and id', () => {
    const one = withMember([], memberFor('a'))
    expect(withMember(one, memberFor('a'))).toHaveLength(1)
    const two = withMember(one, memberFor('a', 'mini'))
    expect(two).toHaveLength(2)
    expect(withoutMember(two, memberFor('a'))).toEqual([memberFor('a', 'mini')])
  })

  test('moving a group renumbers only its pin peers that changed', () => {
    const groups = [
      group('pinned', { pinned: true, order: 0 }),
      group('a', { order: 0 }),
      group('b', { order: 1 }),
    ]
    expect([...reorderedGroups(groups, 'b', -1)]).toEqual([
      ['b', 0],
      ['a', 1],
    ])
    expect(reorderedGroups(groups, 'a', -1).size).toBe(0)
    expect(reorderedGroups(groups, 'pinned', 1).size).toBe(0)
  })
})
