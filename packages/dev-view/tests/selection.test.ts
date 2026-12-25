import { describe, expect, test } from 'bun:test'

import {
  resolveDevSelection,
  selectableDevProjects,
  selectionRecoveryNotice,
} from '../src/selection'

const projects = [
  {
    id: 'project-a',
    sessions: [
      { id: 'session-a1', archived: false },
      { id: 'session-a2', archived: true },
    ],
  },
  {
    id: 'project-b',
    sessions: [{ id: 'session-b1', archived: false }],
  },
]

describe('Dev selection resolution', () => {
  test('resolves a live project/session pair', () => {
    expect(
      resolveDevSelection({
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
      })
    ).toEqual({ status: 'resolved', projectId: 'project-b', runtimeSessionId: 'session-b1' })
  })

  test('defaults to the first project and its first live session', () => {
    expect(resolveDevSelection({ projects })).toEqual({
      status: 'recovered',
      projectId: 'project-a',
      runtimeSessionId: 'session-a1',
      reason: 'session_missing',
    })
  })

  test('a chosen project with no session asked for resolves to its first live session', () => {
    expect(resolveDevSelection({ projects, requestedProjectId: 'project-b' })).toEqual({
      status: 'resolved',
      projectId: 'project-b',
      runtimeSessionId: 'session-b1',
    })
  })

  test('recovers a missing project to the first project without crossing sessions', () => {
    expect(
      resolveDevSelection({
        projects,
        requestedProjectId: 'ghost',
        requestedSessionId: 'session-b1',
      })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-a',
      runtimeSessionId: 'session-a1',
      reason: 'project_missing',
    })
  })

  test('recovers an archived selection to a live session in the same project', () => {
    expect(
      resolveDevSelection({
        projects,
        requestedProjectId: 'project-a',
        requestedSessionId: 'session-a2',
      })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-a',
      runtimeSessionId: 'session-a1',
      reason: 'session_archived',
    })
  })

  test('reports an empty project without inventing a session', () => {
    const archivedOnly = [{ id: 'project-z', sessions: [{ id: 'z1', archived: true }] }]
    expect(
      resolveDevSelection({ projects: archivedOnly, requestedProjectId: 'project-z' })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-z',
      runtimeSessionId: '',
      reason: 'project_empty',
    })
  })

  test('reports an empty projection', () => {
    expect(resolveDevSelection({ projects: [] })).toEqual({ status: 'empty' })
  })

  test('a cross-scope deep link never resolves; the active scope recovers visibly', () => {
    const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
    const otherScope = { accountId: 'a', workspaceId: 'other', runtimeNodeId: 'n' }
    expect(
      resolveDevSelection({
        projects,
        scope,
        requestedScope: otherScope,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
      })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-a',
      runtimeSessionId: 'session-a1',
      reason: 'cross_scope',
    })
    // The same IDs inside the active scope resolve normally.
    expect(
      resolveDevSelection({
        projects,
        scope,
        requestedScope: scope,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
      })
    ).toEqual({ status: 'resolved', projectId: 'project-b', runtimeSessionId: 'session-b1' })
  })

  test('a generation-mismatched selection recovers instead of pairing stale authority', () => {
    const generated = [
      {
        id: 'project-a',
        sessions: [{ id: 'session-a1', archived: false, generation: 3 }],
      },
    ]
    expect(
      resolveDevSelection({
        projects: generated,
        requestedProjectId: 'project-a',
        requestedSessionId: 'session-a1',
        requestedGeneration: 2,
      })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-a',
      runtimeSessionId: 'session-a1',
      reason: 'stale_generation',
    })
    expect(
      resolveDevSelection({
        projects: generated,
        requestedProjectId: 'project-a',
        requestedSessionId: 'session-a1',
        requestedGeneration: 3,
      })
    ).toEqual({ status: 'resolved', projectId: 'project-a', runtimeSessionId: 'session-a1' })
  })

  test('an explicitly revoked session recovers within its project, never across projects', () => {
    const twoLive = [
      {
        id: 'project-b',
        sessions: [
          { id: 'session-b1', archived: false },
          { id: 'session-b2', archived: false },
        ],
      },
    ]
    expect(
      resolveDevSelection({
        projects: twoLive,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        revokedRuntimeSessionIds: ['session-b1'],
      })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-b',
      runtimeSessionId: 'session-b2',
      reason: 'session_revoked',
    })
    // With no other live session in the project, recovery stays empty-handed
    // rather than pulling a session from another project.
    expect(
      resolveDevSelection({
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        revokedRuntimeSessionIds: ['session-b1'],
      })
    ).toEqual({
      status: 'recovered',
      projectId: 'project-b',
      runtimeSessionId: '',
      reason: 'project_empty',
    })
  })

  test('a projection past its freshness window is reported stale, not silently trusted', () => {
    expect(
      resolveDevSelection({
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        observedAt: '2026-09-19T10:00:00.000Z',
        staleAfterMs: 30_000,
        now: '2026-09-19T10:01:00.000Z',
      })
    ).toEqual({
      status: 'resolved',
      projectId: 'project-b',
      runtimeSessionId: 'session-b1',
      stale: true,
    })
    expect(
      resolveDevSelection({
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        observedAt: '2026-09-19T10:00:00.000Z',
        staleAfterMs: 30_000,
        now: '2026-09-19T10:00:20.000Z',
      })
    ).toEqual({
      status: 'resolved',
      projectId: 'project-b',
      runtimeSessionId: 'session-b1',
      stale: false,
    })
  })
})

describe('selectableDevProjects', () => {
  const bindings = [
    { id: 'leftover-project', sessions: [{ id: 'leftover-1', archived: false }] },
    { id: 'project-a', sessions: [{ id: 'session-a1', archived: false }] },
  ]

  test('without a listed set the bindings stand as they are', () => {
    expect(selectableDevProjects(bindings, undefined)).toBe(bindings)
  })

  test('a binding the sidebar hides is never recovered to', () => {
    const selectable = selectableDevProjects(bindings, ['project-a'])
    expect(selectable.map((project) => project.id)).toEqual(['project-a'])
    expect(
      resolveDevSelection({ projects: selectable, requestedProjectId: 'leftover-project' })
    ).toMatchObject({ status: 'recovered', projectId: 'project-a', reason: 'project_missing' })
  })

  test('a listed project with no binding on this device can still be selected', () => {
    const selectable = selectableDevProjects(bindings, ['project-a', 'cloud-only'])
    expect(
      resolveDevSelection({ projects: selectable, requestedProjectId: 'cloud-only' })
    ).toMatchObject({ projectId: 'cloud-only', runtimeSessionId: '' })
  })

  test('the listed order wins, so a defaulting mount picks the first listed project', () => {
    const selectable = selectableDevProjects(bindings, ['project-a', 'leftover-project'])
    expect(resolveDevSelection({ projects: selectable })).toMatchObject({
      projectId: 'project-a',
      runtimeSessionId: 'session-a1',
    })
  })
})

describe('selectionRecoveryNotice', () => {
  // Owner feedback 2026-11-28: the "This project has no live sessions" toast is unnecessary.
  test('a project with no live sessions recovers with no notice', () => {
    expect(selectionRecoveryNotice('project_empty')).toBeUndefined()
  })

  test('a link that no longer resolves still says what was selected instead', () => {
    expect(selectionRecoveryNotice('session_missing')).toBe(
      'That session link is no longer available. A live session is selected.'
    )
    expect(selectionRecoveryNotice('project_missing')).toContain('first live project')
  })
})

test('archiving the open session says so without calling it a broken link', () => {
  const notice = selectionRecoveryNotice('session_archived')
  expect(notice).toContain('That session is archived, so another one is open.')
  expect(notice).not.toContain('link')
})
