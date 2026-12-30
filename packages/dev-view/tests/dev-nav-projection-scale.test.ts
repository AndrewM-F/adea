// Sidebar projection at scale: a rebuild indexes each session's runs/terminals and each
// project's folders once, so status updates do not rescan every terminal or folder per leaf.
import { describe, expect, spyOn, test } from 'bun:test'

import {
  buildDevNavSource,
  type DevNavBinding,
  type DevNavInput,
  type DevNavRun,
  type DevNavSession,
  type DevNavTerminal,
  type DevNavWorktreeRecord,
} from '../src/sidebar/dev-nav-model'

const WORKSPACE = 'workspace-scale'
const localHost: NonNullable<DevNavInput['localHost']> = {
  kind: 'this-computer',
  title: 'This computer',
  label: 'On this computer · Linux',
  off: false,
}

const worktree = (
  id: string,
  projectId: string,
  kind: DevNavWorktreeRecord['kind'] = 'managed',
  fields: Partial<DevNavWorktreeRecord> = {}
): DevNavWorktreeRecord => ({ id, projectId, kind, repoId: `repo-${projectId}`, ...fields })

const session = (
  id: string,
  worktreeId: string,
  fields: Partial<DevNavSession> = {}
): DevNavSession => ({ id, title: id, worktreeId, state: 'active', ...fields })

function input(overrides: Partial<DevNavInput> = {}): DevNavInput {
  return {
    activeWorkspaceId: WORKSPACE,
    workspaces: [
      { id: WORKSPACE, name: 'Scale', logo: { kind: 'monogram' }, accent: null, sortOrder: 0 },
    ],
    bindings: [],
    worktrees: [],
    runs: [],
    ...overrides,
  }
}

function makeLargeInput(scale = 1) {
  const projects = 50 * scale
  const treesPerProject = 4
  const sessionsPerTree = 2
  const terminalsPerTree = 4
  const bindings: DevNavBinding[] = []
  const worktrees: DevNavWorktreeRecord[] = []
  const runs: DevNavRun[] = []
  const terminals: DevNavTerminal[] = []
  const projectFolders: NonNullable<DevNavInput['projectFolders']>[number][] = []
  const locations: NonNullable<DevNavInput['locations']>[number][] = []
  const sessionIds: string[] = []
  const runStates = ['working', 'awaiting_input', 'completed', 'failed'] as const

  for (let project = 0; project < projects; project += 1) {
    const projectId = `p-${project}`
    const sessions: DevNavSession[] = []
    for (let tree = 0; tree < treesPerProject; tree += 1) {
      const treeId = `${projectId}-tree-${tree}`
      worktrees.push(
        worktree(
          treeId,
          projectId,
          tree === 0 ? 'primary' : 'managed',
          tree === 0
            ? { headRef: 'main', canonicalRoot: `/w/${projectId}` }
            : { branchRef: `b/${tree}` }
        )
      )
      for (let at = 0; at < sessionsPerTree; at += 1) {
        const sessionId = `${treeId}-session-${at}`
        sessionIds.push(sessionId)
        sessions.push(session(sessionId, treeId))
        runs.push({
          runtimeSessionId: sessionId,
          state: runStates[(project + tree + at) % runStates.length]!,
        })
      }
      for (let at = 0; at < terminalsPerTree; at += 1) {
        const sessionId = `${treeId}-session-${at % sessionsPerTree}`
        const status = (project + tree + at) % 5
        terminals.push({
          id: `term-${treeId}-${at}`,
          runtimeSessionId: sessionId,
          state: status === 0 ? 'stopped' : 'running',
          ...(status === 1
            ? { agentStatus: { state: 'working' as const, app: 'pi' } }
            : status === 2
              ? { agentStatus: { state: 'blocked' as const, kind: 'permission' } }
              : {}),
        })
      }
    }
    bindings.push({
      id: projectId,
      name: `Project ${project}`,
      repository: `example/${projectId}`,
      repoIds: [`repo-${projectId}`],
      branch: 'main',
      sessions,
    })
    projectFolders.push({
      id: `folder-${project}`,
      projectId,
      hostId: 'local',
      path: `/w/${projectId}`,
      repoId: `repo-${projectId}`,
      repoIdentity: `example/${projectId}`,
      rootId: `root-${project}`,
    })
  }

  for (let machine = 0; machine < 10; machine += 1) {
    const name = `machine-${machine}`
    const projectId = `p-${machine}`
    const rootId = `root-${machine}`
    locations.push({
      machine: name,
      connection: 'connected',
      roots: [
        {
          id: rootId,
          label: 'app',
          path: `/srv/${projectId}`,
          runtimeSessionId: `loc-${machine}`,
          status: 'idle',
        },
      ],
      nickname: `Machine ${machine}`,
    })
    projectFolders.push({
      id: `remote-folder-${machine}`,
      projectId,
      hostId: `ssh:${name}`,
      path: `/srv/${projectId}`,
      repoId: `repo-${projectId}`,
      repoIdentity: `example/${projectId}`,
      rootId,
    })
  }

  return {
    input: input({
      bindings,
      worktrees,
      runs,
      terminals,
      locations,
      projectFolders,
      localHost,
    }),
    bindings,
    worktrees,
    runs,
    terminals,
    projectFolders,
    locations,
    sessionIds,
  }
}

describe('sidebar projection at scale', () => {
  test('terminal status still folds every session of a leaf and ignores other leaves', () => {
    const bindings: DevNavBinding[] = [
      {
        id: 'p',
        name: 'P',
        repository: 'repo-p',
        repoIds: ['repo-p'],
        branch: 'main',
        sessions: [
          session('s-a1', 'wt-a'),
          session('s-a2', 'wt-a'),
          session('s-b1', 'wt-b'),
          session('s-c1', 'wt-c'),
          session('s-d1', 'wt-d', { state: 'ready' }),
        ],
      },
    ]
    const worktrees = [
      worktree('wt-a', 'p'),
      worktree('wt-b', 'p'),
      worktree('wt-c', 'p'),
      worktree('wt-d', 'p'),
    ]
    const runs: DevNavRun[] = [
      { runtimeSessionId: 's-a1', state: 'awaiting_input' },
      { runtimeSessionId: 's-b1', state: 'working' },
      { runtimeSessionId: 's-c1', state: 'completed' },
    ]
    const terminals: DevNavTerminal[] = [
      // A working terminal on the second session makes the shared leaf running.
      { id: 't-a2', runtimeSessionId: 's-a2', state: 'running', agentStatus: { state: 'working' } },
      { id: 't-b1', runtimeSessionId: 's-b1', state: 'running', agentStatus: { state: 'idle' } },
      // Another project/session's working terminal never marks wt-c or wt-d running.
      {
        id: 't-elsewhere',
        runtimeSessionId: 's-elsewhere',
        state: 'running',
        agentStatus: { state: 'working' },
      },
      // The one terminal belonging to wt-d is stopped, so it leaves the leaf idle.
      {
        id: 't-d-stopped',
        runtimeSessionId: 's-d1',
        state: 'stopped',
        agentStatus: { state: 'working' },
      },
    ]
    const source = buildDevNavSource(input({ bindings, worktrees, runs, terminals }))
    const statusOf = (leafId: string) => {
      const project = source.tree.workspaces[0]!.projects![0]!
      return project.leaves.find((leaf) => leaf.id === leafId)?.status
    }
    expect(statusOf('wt-a')).toBe('needs_you')
    expect(statusOf('wt-b')).toBe('running')
    expect(statusOf('wt-c')).toBe('idle')
    expect(statusOf('wt-d')).toBe('idle')

    // A later status update (a new terminals array) is folded, not the old cached grouping.
    const updated = buildDevNavSource(
      input({
        bindings,
        worktrees,
        runs,
        terminals: [
          ...terminals,
          {
            id: 't-d-working',
            runtimeSessionId: 's-d1',
            state: 'running',
            agentStatus: { state: 'working' },
          },
          {
            id: 't-c-stopped',
            runtimeSessionId: 's-c1',
            state: 'running',
            agentStatus: { state: 'working' },
          },
        ],
      })
    )
    const updatedStatus = (leafId: string) => {
      const project = updated.tree.workspaces[0]!.projects![0]!
      return project.leaves.find((leaf) => leaf.id === leafId)?.status
    }
    expect(updatedStatus('wt-d')).toBe('running')
    expect(updatedStatus('wt-c')).toBe('running')
    expect(updatedStatus('wt-a')).toBe('needs_you')
  })

  test('project folders keep their original order, timestamps and also-on hosts', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [
          { id: 'p1', name: 'One', sortOrder: 0 },
          { id: 'p2', name: 'Two', sortOrder: 1 },
        ],
        bindings: [
          {
            id: 'p1',
            name: 'One',
            repository: 'repo-p1',
            repoIds: ['repo-p1'],
            branch: 'main',
            sessions: [],
          },
          {
            id: 'p2',
            name: 'Two',
            repository: 'repo-p2',
            repoIds: ['repo-p2'],
            branch: 'main',
            sessions: [],
          },
        ],
        worktrees: [
          worktree('wt-main', 'p1', 'primary', { headRef: 'main' }),
          worktree('wt-two', 'p2', 'primary', { headRef: 'main' }),
        ],
        locations: [
          {
            machine: 'lab',
            connection: 'connected',
            roots: [
              { id: 'root-a', label: 'a', path: '/srv/a', runtimeSessionId: 's-a', status: 'idle' },
              { id: 'root-b', label: 'b', path: '/srv/b', runtimeSessionId: 's-b', status: 'idle' },
            ],
          },
        ],
        projectFolders: [
          {
            id: 'f2-local',
            projectId: 'p2',
            hostId: 'local',
            path: '/w/p2',
            repoId: 'repo-p2',
            repoIdentity: 'gitlab.com/me/p2',
          },
          {
            id: 'f1-local',
            projectId: 'p1',
            hostId: 'local',
            path: '/w/p1',
            repoId: 'repo-p1',
            repoIdentity: 'gitlab.com/me/p1',
          },
          {
            id: 'f1-a',
            projectId: 'p1',
            hostId: 'ssh:lab',
            path: '/srv/a',
            repoId: 'repo-p1',
            repoIdentity: 'gitlab.com/me/p1',
            rootId: 'root-a',
          },
          {
            id: 'f1-b',
            projectId: 'p1',
            hostId: 'ssh:lab',
            path: '/srv/b',
            repoId: 'repo-p1',
            repoIdentity: 'gitlab.com/me/p1',
            rootId: 'root-b',
          },
        ],
        localHost,
      })
    )
    const projects = source.tree.workspaces[0]!.projects!
    const p1Main = projects.find((project) => project.id === 'p1')!
    expect(p1Main.leaves[0]!.host?.label).toBe('On this computer · Linux · Also on lab')
    const p2Main = projects.find((project) => project.id === 'p2')!
    expect(p2Main.leaves[0]!.host?.label).toBe('On this computer · Linux')
    // Each remote folder is its own row and keeps the timestamp of its original folder index.
    const rowA = projects.find((project) => project.id === 'instance:f1-a')!
    const rowB = projects.find((project) => project.id === 'instance:f1-b')!
    expect(rowA.leaves.map((leaf) => leaf.id)).toEqual(['root-a'])
    expect(rowB.leaves.map((leaf) => leaf.id)).toEqual(['root-b'])
    expect(rowA.leaves[0]!.lastActivityAt).toBe(
      new Date(Date.UTC(2000, 0, 1, 0, 0, 2)).toISOString()
    )
    expect(rowB.leaves[0]!.lastActivityAt).toBe(
      new Date(Date.UTC(2000, 0, 1, 0, 0, 3)).toISOString()
    )
  })

  test('reads each session list once per rebuild and reuses the indexed caches', () => {
    const fixture = makeLargeInput()
    const reads = { count: 0 }
    const count = <T extends readonly unknown[]>(values: T): T =>
      new Proxy(values, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) reads.count += 1
          return Reflect.get(target, prop, receiver)
        },
      }) as T
    const inputWithProxy: DevNavInput = {
      ...fixture.input,
      bindings: fixture.bindings.map((binding) => ({
        ...binding,
        sessions: count(binding.sessions),
      })),
      worktrees: count(fixture.worktrees),
      runs: count(fixture.runs),
      terminals: count(fixture.terminals),
      projectFolders: count(fixture.projectFolders),
      locations: count(fixture.locations),
    }
    const source = buildDevNavSource(inputWithProxy)
    const projects = source.tree.workspaces[0]!.projects!
    const leaves = projects.flatMap((project) => project.leaves)
    const leafCount = fixture.bindings.length * 4 + fixture.locations.length
    expect(leaves).toHaveLength(leafCount)
    // 800 terminals and ~210 leaves: a per-leaf terminal scan reads ~160,000 elements.
    expect(reads.count).toBeLessThanOrEqual(
      fixture.terminals.length * 2 +
        fixture.projectFolders.length * 12 +
        fixture.runs.length * 4 +
        fixture.worktrees.length * 4 +
        fixture.bindings.reduce((sum, binding) => sum + binding.sessions.length * 4, 0)
    )

    // Same arrays again: the terminal and run groupings are reused, so the status update
    // path scans none of their elements.
    const freshReads = { terminals: 0, runs: 0 }
    const countFresh = <T extends readonly unknown[]>(values: T, key: keyof typeof freshReads): T =>
      new Proxy(values, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) freshReads[key] += 1
          return Reflect.get(target, prop, receiver)
        },
      }) as T
    const terminalReads = countFresh(fixture.terminals, 'terminals')
    const runReads = countFresh(fixture.runs, 'runs')
    // First build with these exact array identities populates the WeakMaps.
    buildDevNavSource({ ...inputWithProxy, terminals: terminalReads, runs: runReads })
    expect(freshReads.terminals).toBe(fixture.terminals.length)
    expect(freshReads.runs).toBe(fixture.runs.length)
    freshReads.terminals = 0
    freshReads.runs = 0
    buildDevNavSource({ ...inputWithProxy, terminals: terminalReads, runs: runReads })
    expect(freshReads).toEqual({ terminals: 0, runs: 0 })
  })

  test('temporary scan and array allocation work stays linear on a large workspace', () => {
    const fixture = makeLargeInput()
    let filterElements = 0
    let flatMapElements = 0
    const originalFilter = Array.prototype.filter
    const originalFlatMap = Array.prototype.flatMap
    const filterSpy = spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['filter']>
    ) {
      filterElements += this.length
      return originalFilter.apply(this, args)
    })
    const flatMapSpy = spyOn(Array.prototype, 'flatMap').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['flatMap']>
    ) {
      flatMapElements += this.length
      return originalFlatMap.apply(this, args)
    })
    let source: ReturnType<typeof buildDevNavSource>
    try {
      source = buildDevNavSource(fixture.input)
    } finally {
      filterSpy.mockRestore()
      flatMapSpy.mockRestore()
    }
    const leaves = source.tree.workspaces[0]!.projects!.flatMap((project) => project.leaves)
    const leafCount = fixture.bindings.length * 4 + fixture.locations.length
    expect(leaves).toHaveLength(leafCount)
    // A per-leaf terminal scan would filter ~160,000 elements here instead of ~2,900,
    // and filtering the full folder list per project would flat-map ~3,000 instead of ~60.
    expect(filterElements).toBeLessThan(leafCount * 16 + fixture.bindings.length * 20)
    expect(flatMapElements).toBeLessThan(leafCount * 8 + fixture.projectFolders.length * 4)
  })
})
