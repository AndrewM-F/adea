// A projection reload (after any sidebar mutation, a rename, a restore) hands back new objects
// for the same selection and session. The center terminal leaf must not see that as a change:
// it used to re-render and create a new RuntimeTerminalPane, which re-attached and replayed the
// whole scrollback. This drives the same memo chain the entry builds.
import { describe, expect, test } from 'bun:test'
import { createEffect, createMemo, createRoot, createSignal, flush } from 'solid-js'

import type { PaneLeaf } from '@adea-ai/types/dev-runtime'

import { resolveDevSelection, sameDevSelection, type DevSelection } from '../src/selection'
import {
  resolveTerminalLeafView,
  runTerminalLookupKey,
  sameSessionBinding,
  sameTerminalLeafView,
} from '../src/terminal/terminal-leaf-view'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

type Session = {
  id: string
  title: string
  worktreeId: string
  state: 'ready'
  generation: number
  terminalId?: string
}
type Project = { id: string; name: string; sessions: Session[] }

const projection = (title: string, terminalId = 'term-1'): Project[] => [
  {
    id: 'project-1',
    name: 'Project',
    sessions: [
      { id: 'session-1', title, worktreeId: 'wt-1', state: 'ready', generation: 1, terminalId },
      { id: 'session-2', title: 'Other', worktreeId: 'wt-2', state: 'ready', generation: 1 },
    ],
  },
]

function chain(initial: Project[]) {
  // The signals live outside the root: Solid 2 forbids writes from inside an owned scope.
  const [projects, setProjects] = createSignal(initial)
  const [requested, setRequested] = createSignal('session-1')
  return createRoot((dispose) => ({
    ...derive(projects, requested),
    dispose,
    setProjects: (next: Project[]) => (setProjects(next), flush()),
    setRequested: (next: string) => (setRequested(next), flush()),
  }))
}

function derive(projects: () => Project[], requested: () => string) {
  const selection = createMemo(
    (): DevSelection =>
      resolveDevSelection({
        projects: projects().map((project) => ({
          id: project.id,
          sessions: project.sessions.map((session) => ({
            id: session.id,
            archived: false,
            generation: session.generation,
          })),
        })),
        requestedProjectId: 'project-1',
        requestedSessionId: requested(),
        scope,
      }),
    { equals: sameDevSelection }
  )
  const selectedSession = () => {
    const result = selection()
    return result.status === 'empty' ? '' : result.runtimeSessionId
  }
  const record = createMemo(
    () => {
      const id = selectedSession()
      for (const project of projects())
        for (const session of project.sessions) if (session.id === id) return session
      return undefined
    },
    { equals: sameSessionBinding }
  )
  const worktreeId = createMemo(() => record()?.worktreeId || undefined)
  const view = createMemo(
    () =>
      resolveTerminalLeafView({
        scope,
        runtimeSessionId: selectedSession(),
        worktreeId: worktreeId(),
        placeholder: false,
        resourceId: undefined,
        firstUnbound: true,
        primaryTerminalId: () => record()?.terminalId,
      }),
    { equals: sameTerminalLeafView }
  )
  let selectionRuns = 0
  let leafRenders = 0
  // Effects run once per flush in which what they read changed; a memo whose `equals` holds
  // does not wake them, which is what "the leaf did not re-render" means here.
  createEffect(selection, () => {
    selectionRuns += 1
  })
  createEffect(view, () => {
    leafRenders += 1
  })
  return {
    view,
    counts: () => ({ selectionRuns, leafRenders }),
  }
}

describe('terminal leaf identity', () => {
  test('a projection reload with the same session does not re-render the terminal leaf', () => {
    const model = chain(projection('First'))
    flush()
    expect(model.view()).toMatchObject({ kind: 'terminal', terminalId: 'term-1' })
    // A rename reloads the projection: every object is new, the binding is the same.
    model.setProjects(projection('Renamed'))
    model.setProjects(projection('Renamed again'))
    expect(model.counts()).toEqual({ selectionRuns: 1, leafRenders: 1 })
    model.dispose()
  })

  test('a different primary terminal or a session switch does re-render it', () => {
    const model = chain(projection('First'))
    flush()
    model.setProjects(projection('First', 'term-2'))
    expect(model.view()).toMatchObject({ kind: 'terminal', terminalId: 'term-2' })
    expect(model.counts().leafRenders).toBe(2)
    model.setRequested('session-2')
    expect(model.view()).toMatchObject({ kind: 'unbound' })
    expect(model.counts()).toEqual({ selectionRuns: 2, leafRenders: 3 })
    model.dispose()
  })

  test('selection equality covers status, ids, staleness and recovery reason', () => {
    const resolved = {
      status: 'resolved',
      projectId: 'p',
      runtimeSessionId: 's',
    } as const
    expect(sameDevSelection(resolved, { ...resolved })).toBe(true)
    expect(sameDevSelection(resolved, { ...resolved, runtimeSessionId: 't' })).toBe(false)
    expect(sameDevSelection(resolved, { ...resolved, stale: true })).toBe(false)
    expect(sameDevSelection({ status: 'empty' }, { status: 'empty' })).toBe(true)
    expect(sameDevSelection(resolved, { status: 'empty' })).toBe(false)
    const recovered = { ...resolved, status: 'recovered', reason: 'session_missing' } as const
    expect(sameDevSelection(recovered, { ...recovered })).toBe(true)
    expect(sameDevSelection(recovered, { ...recovered, reason: 'project_missing' })).toBe(false)
    expect(sameDevSelection(recovered, resolved)).toBe(false)
  })
})

// #344 Q11: a relaunch lost the session's split panes. While the saved layout loaded, the default
// single pane got the run's terminal bound into it, and that edit was stored over the saved splits.
describe('runTerminalLookupKey', () => {
  const record = { generation: 3, state: 'active' }
  const unbound: PaneLeaf = { kind: 'leaf', id: 'dev-terminal-1', pane: 'terminal' }

  test('waits while the session saved layout is loading', () => {
    expect(
      runTerminalLookupKey({
        runtimeSessionId: 'rs_1',
        record,
        leaves: [unbound],
        layoutLoading: true,
      })
    ).toBeUndefined()
  })

  test('looks once the layout is read and a pane has nothing to show', () => {
    expect(
      runTerminalLookupKey({
        runtimeSessionId: 'rs_1',
        record,
        leaves: [unbound],
        layoutLoading: false,
      })
    ).toBe('rs_1\u00003\u0000active')
  })

  test('restored split panes bound to their terminals need no lookup', () => {
    expect(
      runTerminalLookupKey({
        runtimeSessionId: 'rs_1',
        record,
        leaves: [
          { kind: 'leaf', id: 'dev-terminal-1', pane: 'terminal', resourceId: 'term_a' },
          { kind: 'leaf', id: 'dev-terminal-2', pane: 'terminal', resourceId: 'term_b' },
        ],
        layoutLoading: false,
      })
    ).toBeUndefined()
  })

  test('a session with a primary terminal fills its unbound pane itself', () => {
    expect(
      runTerminalLookupKey({
        runtimeSessionId: 'rs_1',
        record: { ...record, terminalId: 'term_primary' },
        leaves: [unbound],
        layoutLoading: false,
      })
    ).toBeUndefined()
  })
})
