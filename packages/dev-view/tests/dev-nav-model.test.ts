import { describe, expect, test } from 'bun:test'

import {
  DIFF_SUMMARY_BATCH_LIMIT,
  buildDevNavSource,
  devBindingsFromProjection,
  fixtureRuns,
  isSessionLeafId,
  sessionFallsBackToCheckout,
  leafIdForSession,
  sessionLeafId,
  sessionForLeaf,
  visibleDiffWorktreeIds,
  type DevNavBinding,
  type DevNavInput,
  type DevNavWorktreeRecord,
} from '../src/sidebar/dev-nav-model'
import { stabilizeNavTree } from '@adea-ai/workspace-nav/model'
import { startCpuBound } from '../../types/tests/support/cpu-time'

const WORKSPACE = 'workspace-active'

const binding = (id: string, sessions: DevNavBinding['sessions'] = []): DevNavBinding => ({
  id,
  name: `binding ${id}`,
  repository: `repo-${id}`,
  repoIds: [`repo-${id}`],
  branch: 'main',
  version: 3,
  sessions,
})

const worktree = (
  id: string,
  projectId: string,
  kind: DevNavWorktreeRecord['kind'],
  fields: Partial<DevNavWorktreeRecord> = {}
): DevNavWorktreeRecord => ({ id, projectId, kind, repoId: `repo-${projectId}`, ...fields })

function input(overrides: Partial<DevNavInput> = {}): DevNavInput {
  return {
    activeWorkspaceId: WORKSPACE,
    workspaces: [
      { id: WORKSPACE, name: 'Adea', logo: { kind: 'monogram' }, accent: null, sortOrder: 0 },
    ],
    bindings: [],
    worktrees: [],
    runs: [],
    ...overrides,
  }
}

const activeProjects = (source: ReturnType<typeof buildDevNavSource>) =>
  source.tree.workspaces.find((workspace) => workspace.id === WORKSPACE)?.projects ?? []

describe('Dev NavTree builder: cloud join', () => {
  test('projects follow the cloud list; bindings join by id and supply leaves', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [
          { id: 'p-b', name: 'Beta', sortOrder: 1 },
          { id: 'p-a', name: 'Alpha', sortOrder: 0, sourceKind: 'repository' },
        ],
        bindings: [binding('p-a')],
        worktrees: [worktree('wt-a', 'p-a', 'primary', { headRef: 'main' })],
      })
    )
    const projects = activeProjects(source)
    expect(projects.map((project) => [project.name, project.source, project.sortOrder])).toEqual([
      ['Beta', 'none', 1],
      ['Alpha', 'local_repo', 0],
    ])
    expect(projects.find((project) => project.id === 'p-a')?.leaves).toHaveLength(1)
    // A cloud project with no local binding shows as source none with no leaves.
    expect(projects.find((project) => project.id === 'p-b')?.leaves).toEqual([])
    expect(source.projects.get('p-b')?.binding).toBeUndefined()
    expect(source.projects.get('p-a')?.binding?.id).toBe('p-a')
  })

  test('a binding without a cloud row is hidden and reported', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [{ id: 'p-a', name: 'Alpha', sortOrder: 0 }],
        bindings: [binding('p-a'), binding('orphan')],
      })
    )
    expect(activeProjects(source).map((project) => project.id)).toEqual(['p-a'])
    expect(source.hiddenBindingIds).toEqual(['orphan'])
  })

  test('without a cloud list the bindings render in projection order with their names', () => {
    const source = buildDevNavSource(input({ bindings: [binding('second'), binding('first')] }))
    expect(activeProjects(source).map((project) => [project.name, project.sortOrder])).toEqual([
      ['binding second', 0],
      ['binding first', 1],
    ])
    expect(source.hiddenBindingIds).toEqual([])
  })

  test('the projection maps to bindings with host names or the short id', () => {
    const bindings = devBindingsFromProjection(
      {
        projects: [
          {
            id: '0d9e4f1a-1111-4000-8000-000000000001',
            repoIds: ['repo-1'],
            branch: 'main',
            version: 4,
            sessions: [],
          },
          { id: 'abcdef12-2222-4000-8000-000000000002', repoIds: [], branch: '', sessions: [] },
        ],
      },
      new Map([['0d9e4f1a-1111-4000-8000-000000000001', 'Named project']])
    )
    expect(bindings.map((entry) => [entry.name, entry.repository, entry.version])).toEqual([
      ['Named project', 'repo-1', 4],
      ['abcdef12', '', undefined],
    ])
  })
})

describe('Dev NavTree builder: leaves', () => {
  test('the primary record is the checkout leaf labelled with the branch it has checked out', () => {
    const source = buildDevNavSource(
      input({
        bindings: [binding('p')],
        worktrees: [
          worktree('wt-managed', 'p', 'managed', { branchRef: 'feature/x', title: 'Fix x' }),
          worktree('wt-primary', 'p', 'primary', { branchRef: 'main', headRef: 'release/2' }),
          worktree('wt-external', 'p', 'external', { headRef: 'spike' }),
        ],
      })
    )
    const leaves = activeProjects(source)[0]!.leaves
    expect(leaves[0]).toMatchObject({ id: 'wt-primary', kind: 'checkout', branchRef: 'release/2' })
    expect(leaves.slice(1).map((leaf) => [leaf.id, leaf.kind, leaf.branchRef])).toEqual([
      // List order stands in for recency: the later record sorts first.
      ['wt-external', 'worktree', 'spike'],
      ['wt-managed', 'worktree', 'feature/x'],
    ])
    expect(leaves.find((leaf) => leaf.id === 'wt-managed')?.title).toBe('Fix x')
  })

  test('the projection source is used as given: remote-only shows no checkout row', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [
          { id: 'remote', name: 'Remote', sortOrder: 0 },
          { id: 'bare', name: 'Bare binding', sortOrder: 1 },
        ],
        bindings: [
          { ...binding('remote'), source: 'remote_only' },
          { ...binding('bare'), source: 'none', repoIds: [] },
        ],
        worktrees: [
          // A stray primary record never becomes a checkout row for a managed clone.
          worktree('wt-remote-primary', 'remote', 'primary', { headRef: 'main' }),
          worktree('wt-remote-1', 'remote', 'managed', { branchRef: 'feature/remote' }),
        ],
      })
    )
    const [remote, bare] = activeProjects(source)
    expect(remote!.source).toBe('remote_only')
    expect(remote!.leaves.map((leaf) => [leaf.id, leaf.kind])).toEqual([
      ['wt-remote-1', 'worktree'],
    ])
    expect(bare!.source).toBe('none')
  })

  test('the projection carries its source onto the binding', () => {
    const [entry] = devBindingsFromProjection({
      projects: [{ id: 'p', repoIds: ['r'], branch: 'main', source: 'remote_only', sessions: [] }],
    })
    expect(entry!.source).toBe('remote_only')
  })

  test('archived records are skipped and records of other projects stay with their project', () => {
    const source = buildDevNavSource(
      input({
        bindings: [binding('p'), binding('q')],
        worktrees: [
          worktree('wt-old', 'p', 'managed', { archived: true, branchRef: 'old' }),
          worktree('wt-q', 'q', 'managed', { branchRef: 'q-work' }),
        ],
      })
    )
    const [p, q] = activeProjects(source)
    expect(p!.leaves).toEqual([])
    expect(q!.leaves.map((leaf) => leaf.id)).toEqual(['wt-q'])
  })

  test('a live session on an unlisted worktree keeps a leaf of its own', () => {
    const source = buildDevNavSource(
      input({
        bindings: [
          binding('p', [
            { id: 's-1', title: 'First', worktreeId: 'wt-unlisted', state: 'ready' },
            { id: 's-2', title: 'Archived', worktreeId: 'wt-gone', state: 'archived' },
          ]),
        ],
      })
    )
    const leaves = activeProjects(source)[0]!.leaves
    expect(leaves.map((leaf) => [leaf.id, leaf.kind, leaf.title])).toEqual([
      ['wt-unlisted', 'worktree', 'First'],
    ])
    expect(source.targets.get('wt-unlisted')?.worktree).toBeUndefined()
  })

  test('status reads the harness runs of the leaf sessions, then the linked task', () => {
    const sessions: DevNavBinding['sessions'] = [
      { id: 's-input', title: 'a', worktreeId: 'wt-input', state: 'active' },
      { id: 's-run', title: 'b', worktreeId: 'wt-run', state: 'active' },
      { id: 's-idle', title: 'c', worktreeId: 'wt-review', state: 'ready' },
    ]
    const source = buildDevNavSource(
      input({
        bindings: [binding('p', sessions)],
        worktrees: [
          worktree('wt-input', 'p', 'managed', { branchRef: 'a' }),
          worktree('wt-run', 'p', 'managed', { branchRef: 'b' }),
          worktree('wt-review', 'p', 'managed', { branchRef: 'c', taskId: 'task-1' }),
          worktree('wt-plain', 'p', 'managed', { branchRef: 'd', taskId: 'task-2' }),
        ],
        runs: [
          { runtimeSessionId: 's-input', state: 'working' },
          { runtimeSessionId: 's-input', state: 'awaiting_approval' },
          { runtimeSessionId: 's-run', state: 'starting' },
          { runtimeSessionId: 's-idle', state: 'completed' },
          { runtimeSessionId: 'other-session', state: 'awaiting_input' },
        ],
        taskStates: new Map([
          ['task-1', 'in_review'],
          ['task-2', 'in_progress'],
        ]),
      })
    )
    const status = Object.fromEntries(
      activeProjects(source)[0]!.leaves.map((leaf) => [leaf.id, leaf.status])
    )
    expect(status).toEqual({
      'wt-input': 'needs_you',
      'wt-run': 'running',
      'wt-review': 'in_review',
      'wt-plain': 'idle',
    })
    // A leaf that needs the person says what for, on hover.
    const detail = Object.fromEntries(
      activeProjects(source)[0]!.leaves.map((leaf) => [leaf.id, leaf.statusDetail])
    )
    expect(detail['wt-input']).toBe('The agent is waiting for your approval')
    expect(detail['wt-run']).toBeUndefined()
  })

  test('fixture sessions describe their harness through badges', () => {
    expect(
      fixtureRuns([
        binding('p', [
          { id: 'a', title: 'a', state: 'active', badges: { harness: 'working' } },
          { id: 'b', title: 'b', state: 'active', badges: { harness: 'idle' } },
          { id: 'c', title: 'c', state: 'active', badges: { harness: 'awaiting_input' } },
        ]),
      ])
    ).toEqual([
      { runtimeSessionId: 'a', state: 'working' },
      { runtimeSessionId: 'c', state: 'awaiting_input' },
    ])
  })

  test('diff counts attach to their worktree leaves', () => {
    const source = buildDevNavSource(
      input({
        bindings: [binding('p')],
        worktrees: [worktree('wt', 'p', 'managed', { branchRef: 'x' })],
        diffs: new Map([['wt', { added: 12, removed: 3 }]]),
      })
    )
    expect(activeProjects(source)[0]!.leaves[0]?.diff).toEqual({ added: 12, removed: 3 })
  })
})

describe('Dev NavTree builder: selection', () => {
  const sessions: DevNavBinding['sessions'] = [
    { id: 's-old', title: 'old', worktreeId: 'wt', state: 'ready' },
    { id: 's-new', title: 'new', worktreeId: 'wt', state: 'ready' },
    { id: 's-archived', title: 'gone', worktreeId: 'wt', state: 'archived' },
  ]
  const source = buildDevNavSource(
    input({
      bindings: [binding('p', sessions)],
      worktrees: [
        worktree('wt', 'p', 'managed', { branchRef: 'x' }),
        worktree('wt-empty', 'p', 'managed', { branchRef: 'y' }),
      ],
    })
  )

  test('a session maps to the leaf of its worktree', () => {
    expect(leafIdForSession(source, 's-old')).toBe('wt')
    expect(leafIdForSession(source, 's-archived')).toBeUndefined()
    expect(leafIdForSession(source, undefined)).toBeUndefined()
  })

  test('selecting a leaf keeps the current session on it, else opens the most recent', () => {
    const target = source.targets.get('wt')!
    expect(target.sessions.map((session) => session.id)).toEqual(['s-old', 's-new'])
    expect(sessionForLeaf(target, 's-old')).toBe('s-old')
    expect(sessionForLeaf(target, 'elsewhere')).toBe('s-new')
    expect(sessionForLeaf(source.targets.get('wt-empty')!)).toBeUndefined()
  })
})

describe('Dev NavTree builder: diff batching', () => {
  test('only worktree rows of expanded projects are read, checkout and derived rows never', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [
          { id: 'p', name: 'P', sortOrder: 0 },
          { id: 'q', name: 'Q', sortOrder: 1 },
        ],
        bindings: [
          binding('p', [{ id: 's', title: 's', worktreeId: 'wt-derived', state: 'ready' }]),
          binding('q'),
        ],
        worktrees: [
          worktree('wt-p-primary', 'p', 'primary', { headRef: 'main' }),
          worktree('wt-p-1', 'p', 'managed', { branchRef: 'a' }),
          worktree('wt-q-1', 'q', 'managed', { branchRef: 'b' }),
        ],
      })
    )
    expect(visibleDiffWorktreeIds(source, new Set())).toEqual(['wt-p-1', 'wt-q-1'])
    expect(visibleDiffWorktreeIds(source, new Set(['q']))).toEqual(['wt-p-1'])
  })

  test('one batch never names more than fifty worktrees', () => {
    const worktrees = Array.from({ length: 80 }, (_, index) =>
      worktree(`wt-${String(index).padStart(2, '0')}`, 'p', 'managed', { branchRef: `b${index}` })
    )
    const source = buildDevNavSource(input({ bindings: [binding('p')], worktrees }))
    const ids = visibleDiffWorktreeIds(source, new Set())
    expect(DIFF_SUMMARY_BATCH_LIMIT).toBe(50)
    expect(ids).toHaveLength(50)
    expect(new Set(ids).size).toBe(50)
  })
})

describe('Dev NavTree builder: workspaces', () => {
  test('the tree holds only the active workspace, never the others', () => {
    const source = buildDevNavSource(
      input({
        workspaces: [
          { id: WORKSPACE, name: 'Adea', logo: { kind: 'monogram' }, accent: null, sortOrder: 0 },
          {
            id: 'other',
            name: 'Other',
            logo: { kind: 'emoji', value: '🚀' },
            accent: 'cyan',
            sortOrder: 1,
          },
        ],
      })
    )
    expect(source.tree.workspaces.map((workspace) => workspace.id)).toEqual([WORKSPACE])
    expect(source.tree.activeWorkspaceId).toBe(WORKSPACE)
  })

  test('the active workspace is added when the member list does not carry it', () => {
    const source = buildDevNavSource(
      input({ workspaces: [], activeWorkspaceName: 'Device workspace' })
    )
    expect(source.tree.workspaces).toHaveLength(1)
    expect(source.tree.workspaces[0]).toMatchObject({
      id: WORKSPACE,
      name: 'Device workspace',
      projects: [],
    })
  })
})

const buildTree = (overrides: Partial<DevNavInput> = {}) =>
  buildDevNavSource(
    input({
      bindings: [binding('p'), binding('q')],
      worktrees: [
        worktree('wt-p', 'p', 'managed', { branchRef: 'a' }),
        worktree('wt-q', 'q', 'managed', { branchRef: 'b' }),
      ],
      ...overrides,
    })
  ).tree

describe('Dev NavTree stabilization', () => {
  test('an equal rebuild keeps the previous tree object', () => {
    const first = buildTree()
    expect(stabilizeNavTree(first, buildTree())).toBe(first)
  })

  test('a renamed workspace keeps its projects mounted', () => {
    const first = buildTree({ activeWorkspaceName: 'Before', workspaces: [] })
    const next = stabilizeNavTree(
      first,
      buildTree({ activeWorkspaceName: 'After', workspaces: [] })
    )
    expect(next).not.toBe(first)
    expect(next.workspaces[0]).not.toBe(first.workspaces[0])
    expect(next.workspaces[0]!.projects).toEqual(first.workspaces[0]!.projects)
    expect(next.workspaces[0]!.projects![0]).toBe(first.workspaces[0]!.projects![0])
  })

  test('a changed leaf replaces only its own project and leaf', () => {
    const first = buildTree()
    const next = stabilizeNavTree(
      first,
      buildTree({ diffs: new Map([['wt-q', { added: 1, removed: 0 }]]) })
    )
    const [p, q] = next.workspaces[0]!.projects!
    expect(p).toBe(first.workspaces[0]!.projects![0])
    expect(q).not.toBe(first.workspaces[0]!.projects![1])
    expect(q!.leaves[0]!.diff).toEqual({ added: 1, removed: 0 })
  })
})

const location = (
  machine: string,
  connection: 'connected' | 'unreachable',
  status: 'idle' | 'running' | 'needs_you' = 'idle'
) => ({
  machine,
  connection,
  roots: [
    {
      id: `root-${machine}`,
      label: 'app',
      path: '/srv/app',
      runtimeSessionId: `session-${machine}`,
      status,
    },
  ],
})

describe('Dev NavTree builder: machine locations', () => {
  test('a machine is a project after the cloud projects, and its approved folders are its leaves', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [{ id: 'p-a', name: 'Alpha', sortOrder: 0 }],
        bindings: [binding('p-a')],
        locations: [location('lab', 'connected', 'needs_you'), location('vps', 'unreachable')],
      })
    )
    const projects = activeProjects(source)
    expect(projects.map((project) => project.name)).toEqual(['Alpha', 'lab', 'vps'])
    const lab = projects[1]!
    expect(lab).toMatchObject({
      id: 'machine:lab',
      iconKey: 'server',
      machine: { connection: 'connected' },
    })
    expect(lab.leaves).toEqual([
      expect.objectContaining({
        id: 'root-lab',
        kind: 'worktree',
        title: 'app',
        status: 'needs_you',
        machine: 'lab',
      }),
    ])
    expect(projects[2]!.machine).toEqual({ connection: 'unreachable' })
    expect(source.locationTargets.get('root-lab')).toMatchObject({
      machine: 'lab',
      connection: 'connected',
      root: { runtimeSessionId: 'session-lab' },
    })
  })

  test('a location is not a worktree: no session target, no diff read, no session lookup', () => {
    const source = buildDevNavSource(input({ locations: [location('lab', 'connected')] }))
    expect(source.targets.has('root-lab')).toBe(false)
    expect(visibleDiffWorktreeIds(source, new Set())).toEqual([])
    expect(leafIdForSession(source, 'session-lab')).toBeUndefined()
  })

  test('no locations leaves the tree as it was', () => {
    const source = buildDevNavSource(input({ bindings: [binding('p-a')] }))
    expect(activeProjects(source).some((project) => project.machine)).toBe(false)
    expect(source.locationTargets.size).toBe(0)
  })
})

describe('Dev NavTree builder: Worktrees switch (GitButler)', () => {
  const sessions: DevNavBinding['sessions'] = [
    { id: 's-1', title: 'Fix login', worktreeId: 'wt-main', state: 'active' },
    { id: 's-2', title: 'Add billing', worktreeId: 'wt-main', state: 'ready' },
    { id: 's-gone', title: 'Old', worktreeId: 'wt-main', state: 'archived' },
  ]
  const records = [
    worktree('wt-main', 'p', 'primary', { headRef: 'refs/heads/gitbutler/workspace' }),
    worktree('wt-feature', 'p', 'managed', { branchRef: 'feature/a' }),
  ]
  const base = () =>
    input({
      bindings: [binding('p', sessions)],
      worktrees: records,
      runs: [{ runtimeSessionId: 's-1', state: 'awaiting_input' }],
      diffs: new Map([['wt-feature', { added: 3, removed: 1 }]]),
    })
  const branches = [
    { sessionId: 's-1', branch: 'adea/fix-login' },
    { sessionId: 's-2', branch: 'refs/heads/adea/add-billing' },
  ]

  test('worktrees ON lists exactly what it listed before the switch existed', () => {
    const today = buildDevNavSource(base())
    const on = buildDevNavSource({
      ...base(),
      sourceControl: { worktrees: true, sessionBranches: branches },
    })
    expect(on.tree).toEqual(today.tree)
    expect([...on.targets.entries()]).toEqual([...today.targets.entries()])
    expect(activeProjects(on)[0]!.leafDividerLabel).toBeUndefined()
    expect(activeProjects(on)[0]!.leaves.map((leaf) => leaf.id)).toEqual(['wt-main', 'wt-feature'])
  })

  test('worktrees OFF lists one row per live session with its branch, and no main row', () => {
    const source = buildDevNavSource({
      ...base(),
      sourceControl: { worktrees: false, sessionBranches: branches },
    })
    const project = activeProjects(source)[0]!
    // The project is the checkout: no "main" row and no "Sessions" divider.
    expect(project.leafDividerLabel).toBeUndefined()
    expect(
      project.leaves.map((leaf) => [
        leaf.id,
        leaf.kind,
        leaf.title,
        leaf.secondaryLine,
        leaf.status,
      ])
    ).toEqual([
      // Most recent session first; the archived one is not listed.
      [sessionLeafId('s-2'), 'worktree', 'Add billing', 'adea/add-billing', 'idle'],
      [sessionLeafId('s-1'), 'worktree', 'Fix login', 'adea/fix-login', 'needs_you'],
    ])
    // No worktree rows and no checkout row.
    expect(project.leaves.some((leaf) => leaf.id === 'wt-feature')).toBe(false)
    expect(project.leaves.some((leaf) => leaf.kind === 'checkout')).toBe(false)
    expect(isSessionLeafId(project.leaves[0]!.id)).toBe(true)
    expect(isSessionLeafId('wt-main')).toBe(false)
  })

  test('worktrees OFF: a session selects its own row, and the checkout stays a target', () => {
    const source = buildDevNavSource({
      ...base(),
      sourceControl: { worktrees: false, sessionBranches: [] },
    })
    expect(leafIdForSession(source, 's-1')).toBe(sessionLeafId('s-1'))
    expect(source.targets.get(sessionLeafId('s-1'))?.worktree?.id).toBe('wt-main')
    const main = source.targets.get('wt-main')!
    expect(main.worktree?.kind).toBe('primary')
    expect(sessionForLeaf(main)).toBe('s-2')
    // Session rows have no worktree diff to read.
    expect(visibleDiffWorktreeIds(source, new Set())).toEqual([])
    // A missing branch leaves no second line.
    expect(activeProjects(source)[0]!.leaves[0]!.secondaryLine).toBeUndefined()
  })

  test('worktrees OFF keeps a remote-only project on its worktrees', () => {
    const remote: DevNavBinding = { ...binding('p', sessions), source: 'remote_only' }
    const today = buildDevNavSource({ ...base(), bindings: [remote] })
    const off = buildDevNavSource({
      ...base(),
      bindings: [remote],
      sourceControl: { worktrees: false, sessionBranches: branches },
    })
    expect(off.tree).toEqual(today.tree)
  })
})

describe('scale', () => {
  test('a leaf reads only its own sessions’ runs, so a large register builds in linear time', () => {
    const bindings: DevNavBinding[] = []
    const worktrees: DevNavWorktreeRecord[] = []
    const runs: DevNavInput['runs'][number][] = []
    for (let project = 0; project < 50; project += 1) {
      const id = `project-${project}`
      const sessions: DevNavBinding['sessions'][number][] = []
      for (let tree = 0; tree < 40; tree += 1) {
        const worktreeId = `${id}-tree-${tree}`
        worktrees.push(worktree(worktreeId, id, tree === 0 ? 'primary' : 'managed'))
        for (let session = 0; session < 2; session += 1) {
          const sessionId = `${worktreeId}-session-${session}`
          sessions.push({ id: sessionId, title: sessionId, worktreeId, state: 'active' })
          runs.push({ runtimeSessionId: sessionId, state: session === 0 ? 'working' : 'completed' })
        }
      }
      bindings.push(binding(id, sessions))
    }
    const large = input({ bindings, worktrees, runs })
    buildDevNavSource(large)
    const stop = startCpuBound()
    const source = buildDevNavSource(large)
    // 2,000 leaves and 4,000 runs: ~25 ms grouped, ~340 ms when every leaf scanned every run.
    expect(stop()).toBeLessThan(150)
    const leaves = activeProjects(source).flatMap((project) => project.leaves)
    expect(leaves).toHaveLength(2_000)
    expect(leaves.every((leaf) => leaf.status === 'running')).toBe(true)
  })
})

describe('New session never asks for a folder', () => {
  test('a worktree that needs a folder, or a plain-folder project, starts in the checkout', () => {
    expect(sessionFallsBackToCheckout('unauthorized_root')).toBe(true)
    expect(sessionFallsBackToCheckout('invalid_state')).toBe(true)
    expect(sessionFallsBackToCheckout('not_git_repo')).toBe(true)
  })

  test('any other refusal is reported as it is', () => {
    expect(sessionFallsBackToCheckout(undefined)).toBe(false)
    expect(sessionFallsBackToCheckout('base_not_found')).toBe(false)
    expect(sessionFallsBackToCheckout('remote_unavailable')).toBe(false)
  })
})
