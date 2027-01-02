// adea#397: a group resolves its members against the rows this window lists. Members it cannot
// show are counted, never named, and the group's status is its most urgent visible member's.
import { describe, expect, test } from 'bun:test'

import type { SessionGroup } from '@adea-ai/types/dev-runtime'
import {
  groupSummary,
  memberFor,
  memberPeerMachine,
  peerGroupProject,
  reorderedGroups,
  sessionGroupViews,
  withEntry,
  withMember,
  withoutProject,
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

  test('a listed project brings its sessions, and one linked on its own too is drawn once', () => {
    const listed = group('g', {
      members: [memberFor('rs_l'), memberFor('rs_r', 'mini')],
      projects: [{ projectId: 'p1' }, { projectId: 'gone' }],
    })
    const [view] = sessionGroupViews(
      [listed],
      (member) => (member.runtimeSessionId === 'rs_l' ? rows.local : rows.remote),
      (project) =>
        project.projectId === 'p1'
          ? {
              rowId: 'p1',
              label: 'web',
              sessions: [rows.local!, { ...rows.local!, leafId: 'l2', status: 'running' }],
            }
          : undefined
    )
    expect(view!.projectRows.map((project) => [project.label, project.status])).toEqual([
      ['web', 'running'],
    ])
    expect(view!.members.map((member) => member.label)).toEqual(['Bench'])
    expect(view).toMatchObject({ sessions: 3, running: 1, needsYou: 1, status: 'needs_you' })
    expect(groupSummary(view!)).toBe('3 sessions · 2 projects · 1 unavailable')
    // With sessions as tabs the project draws none, so the one linked on its own keeps its row.
    const [tabs] = sessionGroupViews(
      [group('g', { members: [memberFor('rs_l')], projects: [{ projectId: 'p1' }] })],
      () => rows.local,
      () => ({ rowId: 'p1', label: 'web', sessions: [rows.local!] }),
      true
    )
    expect(tabs!.members.map((member) => member.label)).toEqual(['Fix login'])
    expect(groupSummary(tabs!)).toBe('1 session · 1 project')
    const [alone] = sessionGroupViews(
      [group('g', { projects: [{ projectId: 'p1' }] })],
      () => undefined,
      () => ({ rowId: 'p1', label: 'web', sessions: [] })
    )
    expect(groupSummary(alone!)).toBe('0 sessions · 1 project')
  })

  test('projects are added once and removed by machine, id and folder', () => {
    const here = { project: { projectId: 'p1' } }
    const one = withEntry(group('g', { members: [memberFor('a')] }), here)
    expect(withEntry(one, here)).toBe(one)
    const three = withEntry(
      withEntry(one, { project: { projectId: 'p1', instanceId: 'folder-2' } }),
      { project: peerGroupProject('p1', 'mini') }
    )
    expect(three.projects).toHaveLength(3)
    expect(withEntry(three, { member: memberFor('b') }).members).toHaveLength(2)
    const left = withoutProject(three, here.project)
    expect(left.projects).toEqual([
      { projectId: 'p1', instanceId: 'folder-2' },
      peerGroupProject('p1', 'mini'),
    ])
    expect(left.members).toEqual([memberFor('a')])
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
