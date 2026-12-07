// A project being added and a session just created are drawn and selectable before the workspace
// service, the projection and the worktree list carry them: adding a project used to wait for all
// of those (10 s and more) before its row appeared, and a session selected before the projection
// listed it recovered as "That session link is no longer available".
import { describe, expect, test } from 'bun:test'
import { createRoot, flush } from 'solid-js'

import type { DevNavBinding } from '../src/sidebar/dev-nav-model'
import {
  createDevPendingStarts,
  selectableProjectIds,
  unlistedStarts,
  withoutFailedStartSessions,
  withPendingProjects,
  withStartedSessions,
  type StartedSession,
} from '../src/sidebar/pending-starts'

const binding = (id: string, sessions: DevNavBinding['sessions'] = []): DevNavBinding => ({
  id,
  name: id,
  repository: 'repo-1',
  repoIds: ['repo-1'],
  branch: '',
  source: 'local_repo',
  sessions,
})

const started = (overrides: Partial<StartedSession> = {}): StartedSession => ({
  projectId: 'p1',
  sessionId: 's1',
  worktreeId: 'w1',
  repoId: 'repo-1',
  generation: 1,
  startedAt: 1_000,
  ...overrides,
})

describe('pending projects', () => {
  test('a project being added shows after the listed ones until the list carries it', () => {
    const cloud = [{ id: 'a', name: 'A', sortOrder: 3 }]
    expect(withPendingProjects(cloud, [{ id: 'b', name: 'b-folder' }])).toEqual([
      { id: 'a', name: 'A', sortOrder: 3 },
      { id: 'b', name: 'b-folder', sortOrder: 4, sourceKind: 'repository' },
    ])
    const listed = [...cloud, { id: 'b', name: 'B', sortOrder: 4 }]
    expect(withPendingProjects(listed, [{ id: 'b', name: 'b-folder' }])).toBe(listed)
  })

  test('a project being added is selectable before the workspace lists it', () => {
    expect(selectableProjectIds(['a'], [{ id: 'b', name: 'b' }])).toEqual(['a', 'b'])
    expect(selectableProjectIds(['a', 'b'], [{ id: 'b', name: 'b' }])).toEqual(['a', 'b'])
    expect(selectableProjectIds(undefined, [{ id: 'b', name: 'b' }])).toBeUndefined()
  })
})

describe('started sessions', () => {
  test('a created session joins its binding until the projection lists it', () => {
    const bindings = [binding('p1')]
    const next = withStartedSessions(bindings, [started()], () => 'P1')
    expect(next[0]?.sessions).toEqual([
      { id: 's1', title: 'Session', worktreeId: 'w1', state: 'preparing', generation: 1 },
    ])
    const listed = [binding('p1', [{ id: 's1', title: 'Real', state: 'active', generation: 1 }])]
    expect(withStartedSessions(listed, [started()], () => 'P1')).toBe(listed)
  })

  test('a created Sandbox session keeps its mode, so it never draws as the checkout (#336)', () => {
    const next = withStartedSessions(
      [binding('p1')],
      [started({ executionMode: 'sandbox' })],
      () => 'P1'
    )
    expect(next[0]?.sessions[0]?.executionMode).toBe('sandbox')
  })

  test('a session of a project the projection does not list yet gets a binding of its own', () => {
    const next = withStartedSessions([], [started({ projectId: 'p2' })], () => 'Project two')
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({
      id: 'p2',
      name: 'Project two',
      repoIds: ['repo-1'],
      sessions: [{ id: 's1', worktreeId: 'w1' }],
    })
  })

  test('a listed or expired start is dropped', () => {
    const listed = [binding('p1', [{ id: 's1', title: '', state: 'ready' }])]
    expect(unlistedStarts([started()], listed, 2_000)).toEqual([])
    expect(unlistedStarts([started()], [], 1_000 + 60_000)).toEqual([])
    const kept = [started()]
    expect(unlistedStarts(kept, [], 2_000)).toBe(kept)
  })

  test('overlapping starts hold a project until the last one ends', () => {
    createRoot((dispose) => {
      const pending = createDevPendingStarts()
      const endAdd = pending.beginStart('p1')
      const endSession = pending.beginStart('p1')
      endAdd()
      flush()
      expect(pending.starting().has('p1')).toBe(true)
      endAdd()
      flush()
      expect(pending.starting().has('p1')).toBe(true)
      endSession()
      flush()
      expect(pending.starting().has('p1')).toBe(false)
      dispose()
    })
  })

  test('a slow start says what it waits on until it ends (#336 Q15)', () => {
    createRoot((dispose) => {
      const pending = createDevPendingStarts()
      const end = pending.beginStart('p1')
      pending.noteStart('p1', 'Preparing sandbox')
      flush()
      expect(pending.progress().get('p1')).toBe('Preparing sandbox')
      end()
      flush()
      expect(pending.progress().has('p1')).toBe(false)
      dispose()
    })
  })

  // Mac live check (Nov 28): an effect `(listed) => pending.settleSessions(listed)` handed Solid the
  // setter's array as its cleanup, which it then called: the renderer crashed on every New session.
  test('the writers answer nothing, so an effect body that calls one has no cleanup', () => {
    createRoot((dispose) => {
      const pending = createDevPendingStarts()
      expect(pending.settleSessions([])).toBeUndefined()
      expect(pending.addSession(started())).toBeUndefined()
      expect(pending.addProject({ id: 'p', name: 'p' })).toBeUndefined()
      expect(pending.removeProject('p')).toBeUndefined()
      dispose()
    })
  })
})

// #336 Q15: a Sandbox start that failed moved the center to another live session of the project,
// so "Session didn't start" never showed. A project whose start failed resolves to no session
// until a start begins again or the person picks a session.
describe('a failed start keeps its project on "Session didn’t start"', () => {
  test('the project offers no session to fall back to while its failure stands', () => {
    const projects = [
      { id: 'p1', sessions: [{ id: 'live', archived: false }] },
      { id: 'p2', sessions: [{ id: 'other', archived: false }] },
    ]
    expect(withoutFailedStartSessions(projects, new Map())).toBe(projects)
    const shown = withoutFailedStartSessions(projects, new Map([['p1', 'Sandbox failed']]))
    expect(shown[0]!.sessions).toEqual([])
    expect(shown[1]).toBe(projects[1])
  })

  test('a new start or a picked session clears the failure', () => {
    createRoot((dispose) => {
      const pending = createDevPendingStarts()
      pending.failStart('p1', 'Sandbox failed')
      flush()
      expect(pending.failures().get('p1')).toBe('Sandbox failed')
      pending.clearFailure('p1')
      flush()
      expect(pending.failures().has('p1')).toBe(false)
      pending.failStart('p1', 'again')
      pending.beginStart('p1')
      flush()
      expect(pending.failures().has('p1')).toBe(false)
      dispose()
    })
  })
})
