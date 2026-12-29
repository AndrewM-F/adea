import { describe, expect, test } from 'bun:test'

import {
  DIFF_SUMMARY_BATCH_LIMIT,
  buildDevNavSource,
  withWorktreesKept,
  devBindingsFromProjection,
  fixtureRuns,
  isSessionLeafId,
  leafIdForSession,
  machineFolderLeaf,
  sessionLeafId,
  sessionForLeaf,
  visibleDiffWorktreeIds,
  type DevNavBinding,
  type DevNavInput,
  type DevNavWorktreeRecord,
} from '../src/sidebar/dev-nav-model'
import { locationFolderLabel, locationMachineName } from '../src/locations/location-label'
import { projectCollapsedSummary, stabilizeNavTree } from '@adea-ai/workspace-nav/model'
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

const checkoutRow = (record: Partial<DevNavWorktreeRecord>) =>
  activeProjects(
    buildDevNavSource(
      input({
        bindings: [binding('n')],
        worktrees: [worktree('wt-n', 'n', 'primary', { canonicalRoot: '/w/notes', ...record })],
      })
    )
  )[0]!.leaves[0]!

describe('Dev NavTree builder: leaves', () => {
  test('a worktree whose folder is gone is listed only while a session is open in it', () => {
    const worktrees = [
      worktree('wt-primary', 'p', 'primary', { headRef: 'main' }),
      worktree('wt-gone', 'p', 'managed', { branchRef: 'feature/x', unusable: true }),
    ]
    const leavesWith = (sessions: DevNavBinding['sessions']) =>
      activeProjects(
        buildDevNavSource(input({ bindings: [binding('p', sessions)], worktrees }))
      )[0]!.leaves
    expect(leavesWith([]).map((leaf) => leaf.id)).toEqual(['wt-primary'])
    expect(
      leavesWith([{ id: 's', title: 'Fix x', worktreeId: 'wt-gone', state: 'active' }]).find(
        (leaf) => leaf.id === 'wt-gone'
      )
    ).toMatchObject({ branchRef: 'feature/x', secondaryLine: 'Folder missing' })
  })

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

  test('with two folders here, each checkout names its folder beside its branch', () => {
    const source = buildDevNavSource(
      input({
        bindings: [{ ...binding('p'), repoIds: ['repo-p', 'repo-docs'] }],
        worktrees: [
          worktree('wt-main', 'p', 'primary', { headRef: 'master', canonicalRoot: '/w/app' }),
          worktree('wt-docs', 'p', 'primary', {
            repoId: 'repo-docs',
            headRef: 'master',
            canonicalRoot: '/w/docs',
          }),
        ],
      })
    )
    const [p] = activeProjects(source)
    expect(p!.leaves.map((leaf) => [leaf.id, leaf.branchRef, leaf.title]).toSorted()).toEqual([
      ['wt-docs', 'master', 'docs'],
      ['wt-main', 'master', 'app'],
    ])
    // One folder: the checkout row stays as it was.
    const single = buildDevNavSource(
      input({
        bindings: [binding('q')],
        worktrees: [worktree('wt-q', 'q', 'primary', { headRef: 'main', canonicalRoot: '/w/q' })],
      })
    )
    expect(activeProjects(single)[0]!.leaves[0]!.title).toBeUndefined()
  })

  test('the checkout row of a folder without Git shows the folder, and a branch once it has one', () => {
    expect([checkoutRow({}).branchRef, checkoutRow({}).title]).toEqual([undefined, 'notes'])
    // Also the branch of the repository around a folder that is part of one.
    const branch = checkoutRow({ headRef: 'refs/heads/main' })
    expect([branch.branchRef, branch.title]).toEqual(['main', undefined])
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

  test('two working terminals in one session count two running on the project summary', () => {
    const source = buildDevNavSource(
      input({
        bindings: [
          binding('p', [{ id: 's-two', title: 'Two Pi', worktreeId: 'wt-two', state: 'active' }]),
        ],
        worktrees: [worktree('wt-two', 'p', 'primary', { headRef: 'main' })],
        terminals: [
          {
            id: 't-own',
            runtimeSessionId: 's-two',
            state: 'running',
            agentStatus: { state: 'working', app: 'pi' },
          },
          {
            id: 't-manual',
            runtimeSessionId: 's-two',
            state: 'running',
            agentStatus: { state: 'working', app: 'pi' },
          },
        ],
      })
    )
    const project = activeProjects(source)[0]!
    expect(project.leaves[0]).toMatchObject({ status: 'running', runningCount: 2 })
    expect(projectCollapsedSummary(project)).toBe('2 running')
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

// #336 Q11/Q12: a Sandbox session names the checkout it started from. Grouped by worktree, it
// shared the checkout's row with the Local session there: one tab read "Local" for the sandbox's
// pane and the other session's tab went missing.
describe('Dev NavTree builder: one project with a Local, a Worktree and a Sandbox session', () => {
  const sessions: DevNavBinding['sessions'] = [
    {
      id: 's-local',
      title: 'Local',
      worktreeId: 'wt-main',
      state: 'ready',
      executionMode: 'local',
    },
    {
      id: 's-tree',
      title: 'Tree',
      worktreeId: 'wt-feature',
      state: 'ready',
      executionMode: 'worktree',
    },
    {
      id: 's-box',
      title: 'Box',
      worktreeId: 'wt-main',
      state: 'preparing',
      executionMode: 'sandbox',
    },
  ]
  const source = buildDevNavSource(
    input({
      bindings: [binding('p', sessions)],
      worktrees: [
        worktree('wt-main', 'p', 'primary', { headRef: 'refs/heads/main' }),
        worktree('wt-feature', 'p', 'managed', { branchRef: 'refs/heads/feature' }),
      ],
    })
  )

  test('every session has a row of its own, and each row holds only its own session', () => {
    const leaves = activeProjects(source)[0]!.leaves
    const withSessions = leaves.filter(
      (leaf) => (source.targets.get(leaf.id)?.sessions.length ?? 0) > 0
    )
    expect(withSessions).toHaveLength(3)
    const sessionsOf = (leafId: string | undefined) =>
      source.targets.get(leafId ?? '')?.sessions.map((session) => session.id)
    expect(sessionsOf(leafIdForSession(source, 's-local'))).toEqual(['s-local'])
    expect(sessionsOf(leafIdForSession(source, 's-tree'))).toEqual(['s-tree'])
    expect(sessionsOf(leafIdForSession(source, 's-box'))).toEqual(['s-box'])
  })

  test('the sandbox row is its own session row over the checkout it started from', () => {
    const leafId = leafIdForSession(source, 's-box')!
    expect(leafId).toBe(sessionLeafId('s-box'))
    expect(isSessionLeafId(leafId)).toBe(true)
    expect(source.targets.get(leafId)?.worktree?.id).toBe('wt-main')
    expect(source.targets.get(leafId)?.sessions[0]?.executionMode).toBe('sandbox')
    expect(leafIdForSession(source, 's-local')).toBe('wt-main')
  })

  // #336 Q11: the Sandbox session was listed under the Worktrees heading.
  test('only the sandbox row is listed under Sandboxes, after the worktrees', () => {
    const leaves = activeProjects(source)[0]!.leaves
    expect(leaves.filter((leaf) => leaf.group !== undefined).map((leaf) => leaf.id)).toEqual([
      sessionLeafId('s-box'),
    ])
    expect(leaves.find((leaf) => leaf.id === sessionLeafId('s-box'))?.group).toBe('Sandboxes')
    expect(leaves.at(-1)?.id).toBe(sessionLeafId('s-box'))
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

  // adea#341: selecting such a row selected its project id, which no session list has, and Dev
  // view recovered with "That project link is no longer available".
  test('a row whose leaves are all folders on a machine opens a folder; any other row does not', () => {
    const source = buildDevNavSource(
      input({
        cloudProjects: [{ id: 'p-a', name: 'Alpha', sortOrder: 0 }],
        bindings: [binding('p-a')],
        locations: [location('lab', 'connected')],
      })
    )
    const [alpha, lab] = activeProjects(source)
    expect(machineFolderLeaf(lab!, source.locationTargets)?.id).toBe('root-lab')
    expect(machineFolderLeaf(alpha!, source.locationTargets)).toBeUndefined()
    const two = {
      leaves: [{ id: 'root-a' }, { id: 'root-b' }],
    }
    const targets = new Map([
      ['root-a', {}],
      ['root-b', {}],
    ])
    expect(machineFolderLeaf(two, targets)?.id).toBe('root-a')
    expect(machineFolderLeaf(two, targets, 'root-b')?.id).toBe('root-b')
    expect(machineFolderLeaf(two, targets, 'gone')?.id).toBe('root-a')
    expect(machineFolderLeaf({ leaves: [] }, targets)).toBeUndefined()
  })

  // The files and changes panes named a folder by Core's id for the machine ("192-168-4-37: proj"),
  // not by the name the person gave it, as the folder pane's badge already does (!1221).
  test("a folder's pane label names the machine by its nickname, else its name, never Core's id", () => {
    const source = buildDevNavSource(
      input({
        locations: [
          { ...location('192-168-4-37', 'connected'), nickname: 'Studio box' },
          location('lab', 'connected'),
        ],
      })
    )
    const named = source.locationTargets.get('root-192-168-4-37')!
    expect(locationMachineName(named)).toBe('Studio box')
    expect(locationFolderLabel(named)).toBe('Studio box: app')
    expect(locationFolderLabel(source.locationTargets.get('root-lab')!)).toBe('lab: app')
    // A target without a title falls back to the machine's name.
    expect(locationFolderLabel({ machine: 'vps', root: { label: 'site' } })).toBe('vps: site')
  })

  test('no locations leaves the tree as it was', () => {
    const source = buildDevNavSource(input({ bindings: [binding('p-a')] }))
    expect(activeProjects(source).some((project) => project.machine)).toBe(false)
    expect(source.locationTargets.size).toBe(0)
  })
})

describe('Dev NavTree builder: host marks', () => {
  const localHost = {
    kind: 'this-computer' as const,
    title: 'This computer',
    label: 'On this computer · macOS',
    off: false,
  }
  const local = (locations: DevNavInput['locations']) =>
    buildDevNavSource(
      input({
        bindings: [
          binding('p-a', [{ id: 's-1', title: 'Orphan', worktreeId: 'wt-x', state: 'active' }]),
        ],
        worktrees: [
          worktree('wt-main', 'p-a', 'primary', { headRef: 'main' }),
          worktree('wt-feat', 'p-a', 'managed', { branchRef: 'feat' }),
        ],
        localHost,
        ...(locations ? { locations } : {}),
      })
    )

  test('with only this computer no row carries a mark', () => {
    const [project] = activeProjects(local(undefined))
    expect(project!.leaves.every((leaf) => leaf.host === undefined)).toBe(true)
  })

  test('once another machine is listed every local row carries this computer', () => {
    const projects = activeProjects(local([location('lab', 'connected')]))
    expect(projects[0]!.leaves.map((leaf) => [leaf.id, leaf.host?.kind]).toSorted()).toEqual([
      ['wt-feat', 'this-computer'],
      ['wt-main', 'this-computer'],
      ['wt-x', 'this-computer'],
    ])
  })

  test('a folder on a machine carries that machine, named as the person named it', () => {
    const source = buildDevNavSource(
      input({
        locations: [
          {
            ...location('lab', 'connected'),
            nickname: 'Studio box',
            kind: 'desktop',
            hostname: 'lab-01.lan',
          },
          location('vps', 'unreachable'),
        ],
      })
    )
    const [lab, vps] = activeProjects(source)
    expect(lab!.name).toBe('Studio box')
    expect(lab!.leaves[0]!.host).toEqual({
      kind: 'desktop',
      title: 'Studio box',
      label: 'On Studio box · lab-01.lan · reachable',
      off: false,
    })
    expect(vps!.leaves[0]!.host).toEqual({
      kind: 'server',
      title: 'vps',
      label: 'On vps · unreachable',
      off: true,
    })
    expect(source.machineHosts.get('machine:vps')?.off).toBe(true)
    expect(source.locationTargets.get('root-lab')?.machineTitle).toBe('Studio box')
  })
})

describe('Dev NavTree builder: project folders on several machines', () => {
  const localHost = {
    kind: 'this-computer' as const,
    title: 'This computer',
    label: 'On this computer',
    off: false,
  }
  const omarchy = {
    machine: 'omarchy',
    connection: 'connected' as const,
    nickname: 'Omarchy',
    kind: 'laptop' as const,
    roots: [
      {
        id: 'root-app',
        label: 'app',
        path: '/home/me/app',
        runtimeSessionId: 's-a',
        status: 'running' as const,
      },
      {
        id: 'root-loose',
        label: 'scratch',
        path: '/home/me/scratch',
        runtimeSessionId: 's-b',
        status: 'idle' as const,
      },
    ],
  }
  const folders: DevNavInput['projectFolders'] = [
    {
      id: 'f-local',
      projectId: 'p-a',
      hostId: 'local',
      path: '/work/app',
      repoId: 'repo-p-a',
      repoIdentity: 'gitlab.com/me/app',
    },
    {
      id: 'f-remote',
      projectId: 'p-a',
      hostId: 'ssh:omarchy',
      path: '/home/me/app',
      rootId: 'root-app',
      repoIdentity: 'gitlab.com/me/app',
    },
  ]
  const build = (overrides: Partial<DevNavInput> = {}) =>
    buildDevNavSource(
      input({
        cloudProjects: [
          { id: 'p-a', name: 'App', sortOrder: 0 },
          { id: 'p-b', name: 'Remote only', sortOrder: 1 },
        ],
        bindings: [binding('p-a')],
        worktrees: [worktree('wt-main', 'p-a', 'primary', { headRef: 'main' })],
        locations: [omarchy],
        localHost,
        projectFolders: folders,
        ...overrides,
      })
    )

  test('each folder is a project row of its own, on its machine (adea#326)', () => {
    const source = build()
    const projects = activeProjects(source)
    const [app, remoteApp] = projects
    expect(projects.map((project) => [project.id, project.name])).toEqual([
      ['p-a', 'App'],
      ['instance:f-remote', 'App'],
      ['p-b', 'Remote only'],
      ['machine:omarchy', 'Omarchy'],
    ])
    expect(app!.leaves.map((leaf) => [leaf.id, leaf.host?.kind])).toEqual([
      ['wt-main', 'this-computer'],
    ])
    expect(remoteApp!.leaves.map((leaf) => [leaf.id, leaf.host?.kind])).toEqual([
      ['root-app', 'laptop'],
    ])
    expect(remoteApp!.leaves[0]).toMatchObject({
      projectId: 'instance:f-remote',
      machine: 'omarchy',
      title: 'app',
      status: 'running',
    })
    // The row's folder still belongs to its project: sessions, settings and name are App's.
    expect(source.locationTargets.get('root-app')).toMatchObject({
      machine: 'omarchy',
      root: { path: '/home/me/app' },
      project: { id: 'p-a', name: 'App', folderId: 'f-remote' },
    })
    expect(source.instanceRows.get('p-a')).toMatchObject({
      projectId: 'p-a',
      main: true,
      hostId: 'local',
      path: '/work/app',
      repoId: 'repo-p-a',
    })
    expect(source.instanceRows.get('instance:f-remote')).toMatchObject({
      projectId: 'p-a',
      main: false,
      hostId: 'ssh:omarchy',
      path: '/home/me/app',
      // A laptop that reported no OS: the generic machine, never a guess from its name.
      location: { icon: 'machine', label: 'Omarchy · /home/me/app · reachable', off: false },
    })
  })

  test('the same repository on two machines is named on hover', () => {
    const [app, remoteApp] = activeProjects(build())
    expect(app!.leaves[0]!.host?.label).toBe('On this computer · Also on Omarchy')
    expect(remoteApp!.leaves[0]!.host?.label).toBe('On Omarchy · reachable · Also on this computer')
  })

  test('a disconnected machine keeps its rows, marked out of reach', () => {
    const source = build({ locations: [{ ...omarchy, connection: 'unreachable' }] })
    expect(activeProjects(source).some((project) => project.id === 'instance:f-remote')).toBe(true)
    expect(source.instanceRows.get('instance:f-remote')?.location).toMatchObject({
      off: true,
      label: 'Omarchy · /home/me/app · unreachable',
    })
  })

  test('the automatic icon: cloud first, then the host-reported OS, else generic', () => {
    const cloudVm = build({
      locations: [{ ...omarchy, kind: 'cloud' }],
      localOs: 'darwin',
    })
    expect(cloudVm.instanceRows.get('instance:f-remote')?.location.icon).toBe('cloud')
    expect(cloudVm.instanceRows.get('p-a')?.location).toMatchObject({
      icon: 'macos',
      label: 'This computer · macOS · /work/app',
    })
    const unknown = build({ localOs: undefined })
    expect(unknown.instanceRows.get('p-a')?.location.icon).toBe('machine')
  })

  test('a chosen icon stays on every row of the project', () => {
    const source = build({
      cloudProjects: [
        { id: 'p-a', name: 'App', sortOrder: 0, iconKey: 'rocket' },
        { id: 'p-b', name: 'Remote only', sortOrder: 1 },
      ],
    })
    const [app, remoteApp] = activeProjects(source)
    expect([app!.iconKey, remoteApp!.iconKey]).toEqual(['rocket', 'rocket'])
  })

  test("two folders here: each row lists its own repository's worktrees and sessions", () => {
    const source = build({
      bindings: [
        {
          ...binding('p-a', [
            { id: 's-main', title: 'Main work', worktreeId: 'wt-feature', state: 'active' },
            { id: 's-docs', title: 'Docs work', worktreeId: 'wt-docs-feature', state: 'active' },
            { id: 's-lost', title: 'Lost', worktreeId: 'wt-unlisted', state: 'active' },
          ]),
          repoIds: ['repo-p-a', 'repo-docs'],
        },
      ],
      worktrees: [
        worktree('wt-main', 'p-a', 'primary', { headRef: 'main' }),
        worktree('wt-feature', 'p-a', 'managed', { branchRef: 'feature' }),
        worktree('wt-docs', 'p-a', 'primary', { repoId: 'repo-docs', headRef: 'main' }),
        worktree('wt-docs-feature', 'p-a', 'managed', { repoId: 'repo-docs', branchRef: 'd' }),
      ],
      locations: [],
      projectFolders: [
        folders![0]!,
        {
          id: 'f-docs',
          projectId: 'p-a',
          hostId: 'local',
          path: '/work/docs',
          repoId: 'repo-docs',
        },
      ],
    })
    const [app, docs] = activeProjects(source)
    expect(docs!.id).toBe('instance:f-docs')
    // A session on a worktree no list reported stays on the project's own row.
    expect(app!.leaves.map((leaf) => leaf.id).toSorted()).toEqual(
      ['wt-feature', 'wt-main', 'wt-unlisted'].toSorted()
    )
    expect(docs!.leaves.map((leaf) => leaf.id).toSorted()).toEqual(['wt-docs', 'wt-docs-feature'])
    // Selecting a docs leaf selects in the project, not in the row.
    expect(source.targets.get('wt-docs-feature')).toMatchObject({
      projectId: 'p-a',
      sessions: [expect.objectContaining({ id: 's-docs' })],
    })
    expect(docs!.leaves.every((leaf) => leaf.projectId === 'instance:f-docs')).toBe(true)
  })

  test('a host-reported instance id is followed', () => {
    const source = build({
      projectFolders: [
        { ...folders![0]!, instanceId: 'p-a' },
        { ...folders![1]!, instanceId: 'f-remote' },
      ],
    })
    expect([...source.instanceRows.keys()]).toEqual(['p-a', 'instance:f-remote'])
  })

  test('the machine row keeps only the folders no project has', () => {
    const projects = activeProjects(build())
    const machine = projects.find((project) => project.machine)!
    expect(machine.leaves.map((leaf) => leaf.id)).toEqual(['root-loose'])
    expect(build().locationTargets.get('root-loose')?.project).toBeUndefined()
  })

  test('a project with only a folder on a machine lists it; an unknown root lists nothing', () => {
    const source = build({
      projectFolders: [
        ...folders!,
        {
          id: 'f-b',
          projectId: 'p-b',
          hostId: 'ssh:omarchy',
          path: '/home/me/scratch',
          rootId: 'root-loose',
        },
        {
          id: 'f-gone',
          projectId: 'p-b',
          hostId: 'ssh:omarchy',
          path: '/gone',
          rootId: 'root-gone',
        },
      ],
    })
    const remoteOnly = activeProjects(source).find((project) => project.id === 'p-b')!
    expect(remoteOnly.leaves.map((leaf) => leaf.id)).toEqual(['root-loose'])
    expect(activeProjects(source).find((project) => project.machine)!.leaves).toEqual([])
  })

  test('without folders the tree is as it was', () => {
    const before = activeProjects(build({ projectFolders: undefined }))
    expect(before[0]!.leaves.map((leaf) => leaf.id)).toEqual(['wt-main'])
    expect(before[0]!.leaves[0]!.host?.label).toBe('On this computer')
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

  test('worktrees OFF lists a kept worktree (its tab closed) while no live session works in it', () => {
    const kept = buildDevNavSource({
      ...base(),
      sourceControl: { worktrees: false, sessionBranches: [], keptWorktrees: ['wt-feature'] },
    })
    const leaf = activeProjects(kept)[0]!.leaves.find((entry) => entry.id === 'wt-feature')
    expect(leaf?.kind).toBe('worktree')
    expect(leaf?.branchRef).toBe('feature/a')
    expect(kept.targets.get('wt-feature')?.sessions).toEqual([])
    // A session started in it again is its row: the kept one goes.
    const reopened = buildDevNavSource({
      ...base(),
      bindings: [
        binding('p', [
          ...sessions,
          { id: 's-3', title: 'Again', worktreeId: 'wt-feature', state: 'active' },
        ]),
      ],
      sourceControl: { worktrees: false, sessionBranches: [], keptWorktrees: ['wt-feature'] },
    })
    const ids = activeProjects(reopened)[0]!.leaves.map((entry) => entry.id)
    expect(ids).toContain(sessionLeafId('s-3'))
    expect(ids).not.toContain('wt-feature')
  })

  // Andrew, Dec 13: closing a worktree tab hid it, then showed it again, disabled. The closing
  // session's row went at once, and the kept worktree's row waited for the host's archive.
  test('worktrees OFF: a session closing with its worktree kept gives its row to the worktree at once', () => {
    const closing = buildDevNavSource({
      ...base(),
      bindings: [
        binding('p', [
          ...sessions,
          { id: 's-3', title: 'Feature', worktreeId: 'wt-feature', state: 'active' },
        ]),
      ],
      sourceControl: {
        worktrees: false,
        sessionBranches: [],
        keptWorktrees: ['wt-feature'],
        closingSessions: ['s-3'],
      },
    })
    const ids = activeProjects(closing)[0]!.leaves.map((entry) => entry.id)
    expect(ids).toContain('wt-feature')
    expect(ids).not.toContain(sessionLeafId('s-3'))
    expect(closing.targets.get('wt-feature')?.sessions).toEqual([])
    // A session closing in a worktree nobody keeps keeps its row until the host archives it.
    const plain = buildDevNavSource({
      ...base(),
      sourceControl: { worktrees: false, sessionBranches: [], closingSessions: ['s-1'] },
    })
    expect(activeProjects(plain)[0]!.leaves.map((entry) => entry.id)).toContain(
      sessionLeafId('s-1')
    )
  })

  test('a worktree being kept stays listed while the host has it archived', () => {
    const feature = records[1]!
    const keeping = new Map([[feature.id, feature]])
    // Archived by the session's close, or gone from the live list: listed as it was.
    expect(withWorktreesKept([records[0]!, { ...feature, archived: true }], keeping)).toEqual(
      records
    )
    expect(withWorktreesKept([records[0]!], keeping)).toEqual(records)
    // Nothing being kept: the very same list.
    expect(withWorktreesKept(records, new Map())).toBe(records)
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

describe('machines this computer controls directly (adea#315)', () => {
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000009',
  }
  const peer = (projects: NonNullable<DevNavInput['peers']>[number]['projects']) => ({
    machineId: 'm1',
    name: 'studio',
    nickname: 'Studio',
    kind: 'desktop' as const,
    state: 'reachable' as const,
    access: 'full' as const,
    scope,
    projects,
  })

  test('each project there is a row with the machine’s mark and its sessions as leaves', () => {
    const source = buildDevNavSource(
      input({
        peers: [
          peer([
            {
              id: 'p1',
              name: 'adea',
              sessions: [
                {
                  id: 's1',
                  title: 'Amber Fox',
                  repoId: 'r1',
                  worktreeId: 'w1',
                  state: 'active',
                  generation: 1,
                },
              ],
            },
          ]),
        ],
      })
    )
    const projects = source.tree.workspaces[0]!.projects!
    const row = projects.find((project) => project.id === 'peer:m1:p1')!
    expect(row.name).toBe('adea on Studio')
    expect(source.machineHosts.get(row.id)).toMatchObject({ kind: 'desktop', title: 'Studio' })
    expect(row.leaves).toMatchObject([
      { id: 'peer-session:m1:s1', title: 'Amber Fox', status: 'running', machine: 'Studio' },
    ])
    expect(source.peerTargets.get('peer-session:m1:s1')).toMatchObject({
      machineId: 'm1',
      machineTitle: 'Studio',
      scope,
      projectId: 'p1',
      session: { id: 's1', worktreeId: 'w1' },
    })
    expect(source.peerProjects.get('peer:m1:p1')).toMatchObject({
      machineId: 'm1',
      project: { id: 'p1', name: 'adea' },
    })
    // The machine's rows never join this computer's project list or its targets.
    expect(source.targets.has('peer-session:m1:s1')).toBe(false)
  })

  test('a machine with no project yet keeps a bare row with its mark', () => {
    const source = buildDevNavSource(input({ peers: [peer([])] }))
    const row = source.tree.workspaces[0]!.projects!.find((project) => project.id === 'peer:m1')!
    expect(row).toMatchObject({ name: 'Studio', leaves: [], machine: { connection: 'connected' } })
    expect(source.machineHosts.get('peer:m1')).toBeDefined()
  })

  test('an account machine waiting for its person keeps a row that says where to approve', () => {
    const source = buildDevNavSource(
      input({
        peers: [
          {
            waiting: 'approval',
            machineId: 'account:n1',
            name: 'omarchy',
            state: 'reachable',
            projects: [],
          },
        ],
      })
    )
    const row = source.tree.workspaces[0]!.projects!.find(
      (project) => project.id === 'peer:account:n1'
    )!
    expect(row).toMatchObject({ name: 'omarchy · Approve on omarchy', leaves: [] })
    expect(source.peerProjects.size).toBe(0)
  })
})
