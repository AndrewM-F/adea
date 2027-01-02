// adea#397: a group resolves its links against the rows this window lists, and each row is drawn
// once: in its group, or in the projects list outside the groups.
import { describe, expect, test } from 'bun:test'

import type { SessionGroup, SessionGroupMember } from '@adea-ai/types/dev-runtime'
import type { NavLeaf, NavProject } from '@adea-ai/workspace-nav/model'
import {
  groupedRows,
  holdsEntry,
  memberFor,
  peerGroupProject,
  reorderedGroups,
  withEntry,
  withMember,
  withoutEntry,
  withoutProject,
  withoutMember,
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
const leaf = (id: string, more: Partial<NavLeaf> = {}) =>
  ({ id, kind: 'worktree', title: id, status: 'idle', ...more }) as NavLeaf
const project = (id: string, ...leaves: NavLeaf[]): NavProject => ({
  id,
  name: id,
  source: 'local_repo',
  sortOrder: 0,
  leaves,
})
const drawn = (rows: readonly NavProject[]) =>
  rows.map((row) => [row.id, ...row.leaves.map((entry) => entry.id)].join(' '))
/** Links by the row's own id: a session `s1` is the leaf `s1`. */
const place = (projects: NavProject[], groups: SessionGroup[], projectsOnly = false) => {
  const grouped = groupedRows(
    groups,
    {
      project: (link) => projects.find((entry) => entry.id === link.projectId),
      session: (link: SessionGroupMember) => {
        for (const entry of projects)
          for (const row of entry.leaves)
            if (row.id === link.runtimeSessionId) return { leaf: row, project: entry }
        return undefined
      },
    },
    projectsOnly
  )
  return {
    grouped,
    views: grouped.views.map((view) => [...drawn(view.projects), '|', ...drawn(view.sessions)]),
    rest: drawn(grouped.ungrouped(projects)),
  }
}
const web = project('web', leaf('w1'), leaf('w2'), leaf('w3'))
const api = project('api', leaf('a1'), leaf('a2'))

const status = (...leaves: NavLeaf[]) =>
  place([project('p', ...leaves)], [group('g', { projects: [{ projectId: 'p' }] })]).grouped
    .views[0]!.status

describe('grouped rows (adea#397)', () => {
  test('a grouped project or session leaves the projects list, and the rest stays', () => {
    const release = group('release', {
      projects: [{ projectId: 'web' }],
      members: [memberFor('a1')],
    })
    expect(place([web, api], [release])).toMatchObject({
      views: [['web w1 w2 w3', '|', 'api a1']],
      rest: ['api a2'],
    })
    // A project all of whose sessions are grouped is still a row, and nothing grouped changes nothing.
    const both = group('both', { members: [memberFor('a1'), memberFor('a2')] })
    expect(place([web, api], [both]).rest).toEqual(['web w1 w2 w3', 'api'])
    const all = [web, api]
    expect(place(all, [group('new')]).grouped.ungrouped(all)).toBe(all)
  })

  test('a session grouped apart from its project is drawn in its own group only', () => {
    const groups = [
      group('a', { projects: [{ projectId: 'web' }] }),
      group('b', { members: [memberFor('w2')] }),
    ]
    expect(place([web], groups)).toMatchObject({
      views: [
        ['web w1 w3', '|'],
        ['|', 'web w2'],
      ],
      rest: [],
    })
    // Beside its own project it is drawn under it, and listed in two groups the first draws it.
    const twice = [
      group('a', { projects: [{ projectId: 'web' }], members: [memberFor('w2')] }),
      group('b', { projects: [{ projectId: 'web' }], members: [memberFor('a1')] }),
      group('c', { members: [memberFor('a1')] }),
    ]
    expect(place([web, api], twice)).toMatchObject({
      views: [['web w1 w2 w3', '|'], ['|', 'api a1'], ['|']],
      rest: ['api a2'],
    })
  })

  test('with sessions as tabs a project keeps its sessions and a grouped one has a row too', () => {
    const release = group('release', {
      projects: [{ projectId: 'web' }],
      members: [memberFor('w2'), memberFor('a1')],
    })
    expect(place([web, api], [release], true)).toMatchObject({
      views: [['web w1 w2 w3', '|', 'web w2', 'api a1']],
      rest: ['api a1 a2'],
    })
  })

  test('a group says why it draws nothing, and links it cannot show hide no row', () => {
    const groups = [
      group('new'),
      group('gone', { members: [memberFor('gone')], projects: [{ projectId: 'gone' }] }),
      group('some', { members: [memberFor('gone'), memberFor('w1')] }),
    ]
    const { grouped, rest } = place([web], groups)
    expect(grouped.views.map((view) => view.empty)).toEqual(['new', 'unavailable', undefined])
    expect(rest).toEqual(['web w2 w3'])
  })

  test("a group's status is its most urgent session's, and a seen wait is none", () => {
    const waiting = leaf('x', { status: 'needs_you' })
    const running = leaf('y', { status: 'running' })
    expect(status(running, waiting)).toBe('needs_you')
    expect(status(running, { ...waiting, needsYouSeen: true })).toBe('running')
    expect(status({ ...waiting, needsYouSeen: true })).toBe('idle')
    expect(status(leaf('z', { status: 'sleeping' }))).toBe('sleeping')
  })

  test('an unchanged project keeps its object, so its rows are not drawn again', () => {
    const groups = [group('g', { members: [memberFor('w1')] })]
    const first = place([web, api], groups).grouped
    const second = place([web, api], [...groups, group('later')]).grouped
    expect(second.views[0]!.sessions[0]).toBe(first.views[0]!.sessions[0]!)
    expect(second.ungrouped([web])[0]).toBe(first.ungrouped([web])[0]!)
  })

  test('a row leaves its group with every session it stands for', () => {
    const entry = { member: memberFor('new'), others: [memberFor('old')] }
    const held = group('g', { members: [memberFor('old'), memberFor('x')] })
    expect(holdsEntry(held, entry)).toBe(true)
    expect(holdsEntry(held, { member: memberFor('new') })).toBe(false)
    expect(withoutEntry(held, entry).members).toEqual([memberFor('x')])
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
