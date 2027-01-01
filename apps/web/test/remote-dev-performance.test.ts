// Correctness, operation bounds and cache semantics for the remote Dev read/projection hot paths.
// Projections must equal the previous scans for every ordering edge, unchanged refreshes must not
// rebuild rows, changed inputs must invalidate, and every input list is scanned once.
import { beforeEach, describe, expect, mock, test } from 'bun:test'

import type {
  HarnessRun,
  LocalRuntimeSession,
  TerminalRecord,
  Worktree,
} from '@adea-ai/types/dev-runtime'

const UUID = '00000000-0000-4000-8000-000000000001'
const scope = { accountId: UUID, workspaceId: UUID, runtimeNodeId: UUID }

type Session = LocalRuntimeSession
type Terminal = TerminalRecord
type Tree = Worktree
type Waiting = Pick<HarnessRun, 'runtimeSessionId' | 'pendingApprovals' | 'pendingQuestion'>
type Fixture = {
  sessions: Session[]
  terminals: Terminal[]
  worktrees: Tree[]
  waiting: Waiting[]
}
type Machine = { machineId: string; name: string; state: 'online' | 'offline' }

const session = (id: string, extra: Partial<Session> = {}): Session =>
  ({
    id,
    scope,
    projectId: 'p',
    repoId: 'r',
    worktreeId: `wt-${id}`,
    lifecycle: 'active',
    archived: false,
    projection: 'terminal_fallback',
    generation: 1,
    version: 1,
    ...extra,
  }) as Session

const terminal = (id: string, runtimeSessionId: string, extra: Partial<Terminal> = {}): Terminal =>
  ({
    id,
    scope,
    runtimeSessionId,
    worktreeId: `wt-${runtimeSessionId}`,
    sidecarId: 'sidecar',
    processRecordId: `proc-${id}`,
    state: 'running',
    health: 'healthy',
    lastSeq: '1',
    generation: 1,
    ...extra,
  }) as Terminal

const tree = (id: string, extra: Partial<Tree> = {}): Tree =>
  ({
    id,
    projectId: 'p',
    repoId: 'r',
    title: '',
    canonicalRoot: `/Users/sam/code/${id}`,
    archived: false,
    lifecycle: 'ready',
    kind: 'managed',
    ...extra,
  }) as Tree

const pending = (requestId: string, requestedAt: string) => ({
  requestId,
  requestEventId: `event-${requestId}`,
  generation: 1,
  prompt: `Run ${requestId}`,
  effectDigest: `sha256:${requestId}`,
  requestedAt,
})

const shortRef = (ref?: string) => ref?.replace(/^refs\/heads\//, '')
const answer = (value: unknown) => ({
  kind: 'answered',
  status: 200,
  body: { ok: true, value },
})
type Counter = { reads: number; numeric: number; lengths: number }
const readCounter = (): Counter => ({ reads: 0, numeric: 0, lengths: 0 })
function counted<T>(value: T, counter: Counter): T {
  if (value === null || typeof value !== 'object') return value
  return new Proxy(value as never, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        counter.reads += 1
        if (/^\d+$/.test(property)) counter.numeric += 1
        if (property === 'length') counter.lengths += 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
}
const countedList = <T extends object>(items: T[], counter: Counter) =>
  counted(
    items.map((item) => counted(item, counter)),
    counter
  ) as T[]

const agentItem = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    family: id,
    displayName: id,
    version: '1.0.0',
    health: 'healthy',
    eligibility: { eligible: true, blockers: [] },
    ...extra,
  }) as never

// Reference projections from before the indexing and single-pass change. Kept literal so the
// optimized implementations are checked against the old ordering and fallback rules.
function referenceSessions(
  sessions: readonly Session[],
  terminals: readonly Terminal[],
  worktrees: readonly Pick<Tree, 'id' | 'title' | 'branchRef' | 'headRef'>[] = [],
  waiting: readonly Waiting[] = []
) {
  const byId = new Map(terminals.map((item) => [item.id, item]))
  const bySession = new Map<string, Terminal>()
  for (const item of terminals)
    if (item.state !== 'exited' && !bySession.has(item.runtimeSessionId))
      bySession.set(item.runtimeSessionId, item)
  const trees = new Map(worktrees.map((item) => [item.id, item]))
  const asks = new Map<string, { need: string; message: string }>()
  for (const { runtimeSessionId, pendingApprovals, pendingQuestion } of waiting) {
    const approval = pendingApprovals?.[0]
    if (approval) asks.set(runtimeSessionId, { need: 'permission', message: approval.prompt })
    else if (pendingQuestion && !asks.has(runtimeSessionId))
      asks.set(runtimeSessionId, { need: 'question', message: pendingQuestion.prompt })
  }
  const order: Record<Session['lifecycle'], number> = {
    active: 0,
    preparing: 1,
    ready: 2,
    disconnected: 3,
    failed: 4,
    completed: 5,
    cancelled: 6,
  }
  return sessions
    .filter((item) => !item.archived)
    .map((item) => {
      const found =
        (item.terminalId ? byId.get(item.terminalId) : undefined) ?? bySession.get(item.id)
      const worktree = trees.get(item.worktreeId)
      const status = found?.agentStatus
      const branch = item.branch ?? shortRef(worktree?.branchRef ?? worktree?.headRef)
      const asked = asks.get(item.id)
      const need =
        asked?.need ?? (status?.state === 'blocked' ? (status.kind ?? 'blocked') : undefined)
      const needMessage = asked?.message ?? status?.message
      return {
        id: item.id,
        title: item.displayName || worktree?.title || branch || 'Session',
        projectId: item.projectId,
        repoId: item.repoId,
        worktreeId: item.worktreeId,
        ...(status?.app ? { app: status.app } : {}),
        generation: item.generation,
        lifecycle: item.lifecycle,
        ...(branch ? { branch } : {}),
        ...(found
          ? {
              terminal: {
                id: found.id,
                generation: found.generation,
                lastSeq: found.lastSeq,
                running: found.state === 'running' || found.state === 'detached',
              },
            }
          : {}),
        working: status?.state === 'working',
        ...(need ? { need } : {}),
        ...(need && needMessage ? { needMessage } : {}),
      }
    })
    .toSorted(
      (left, right) =>
        Number(Boolean(right.need)) - Number(Boolean(left.need)) ||
        order[left.lifecycle] - order[right.lifecycle] ||
        left.title.localeCompare(right.title)
    )
}

function referenceApprovals(
  runs: readonly Pick<HarnessRun, 'id' | 'runtimeSessionId' | 'pendingApprovals'>[],
  runtimeSessionId: string
) {
  return runs
    .filter((run) => run.runtimeSessionId === runtimeSessionId)
    .flatMap((run) =>
      (run.pendingApprovals ?? []).map((item) => ({
        harnessRunId: run.id,
        requestId: item.requestId,
        generation: item.generation,
        prompt: item.prompt,
        effectDigest: item.effectDigest,
        requestedAt: item.requestedAt,
      }))
    )
    .toSorted((left, right) => left.requestedAt.localeCompare(right.requestedAt))
}

function referenceCheckouts(
  worktrees: readonly Pick<
    Tree,
    | 'id'
    | 'projectId'
    | 'repoId'
    | 'title'
    | 'canonicalRoot'
    | 'branchRef'
    | 'headRef'
    | 'headSha'
    | 'kind'
    | 'archived'
    | 'lifecycle'
  >[]
) {
  const start = new Set<Tree['lifecycle']>(['ready', 'conflicted'])
  return worktrees
    .filter((item) => !item.archived && start.has(item.lifecycle))
    .map((item) => {
      const branch = shortRef(item.branchRef ?? item.headRef)
      const folder = item.canonicalRoot.split(/[\\/]/).filter(Boolean).at(-1)
      return {
        worktreeId: item.id,
        projectId: item.projectId,
        repoId: item.repoId,
        label: item.title || folder || branch || 'Checkout',
        ...(branch ? { branch } : {}),
        ...(item.headSha ? { headSha: item.headSha } : {}),
        primary: item.kind === 'primary',
      }
    })
    .toSorted(
      (left, right) =>
        Number(right.primary) - Number(left.primary) || left.label.localeCompare(right.label)
    )
}

function referenceAgents(items: readonly ReturnType<typeof agentItem>[]) {
  return items
    .map((item) => {
      const startable =
        item.eligibility.eligible ||
        (item.health !== 'unhealthy' &&
          item.eligibility.blockers.length > 0 &&
          item.eligibility.blockers.every(
            (blocker: { code: string }) => blocker.code === 'unavailable'
          ))
      const blocked = startable
        ? undefined
        : (item.eligibility.blockers[0]?.message ?? 'Not ready on this machine')
      return {
        installationId: item.id,
        family: item.family,
        name: item.displayName,
        ...(item.version ? { version: item.version } : {}),
        ...(blocked ? { blocked } : {}),
      }
    })
    .toSorted(
      (left, right) =>
        Number(Boolean(left.blocked)) - Number(Boolean(right.blocked)) ||
        left.name.localeCompare(right.name)
    )
}

// A small network state for loadRemoteDev, readMachine and peerLink tests.
let workspaces: Array<{
  id: string
  name: string
  isPersonal?: boolean
  deletionPending?: boolean
}> = []
let machineLists = new Map<string, Machine[]>()
let fixtures = new Map<string, Fixture>()
let failLinkOnce = new Set<string>()
let failMachinesOnce = new Set<string>()
let failReads = new Map<string, Set<string>>()
let linkCreations = 0
let sendLog: Array<{ machineId: string; operation: string; body: Record<string, unknown> }> = []
let linkGate: Promise<void> | undefined
let listError: Error | undefined
let sequence = 0

const fresh = <T>(value: T): T => structuredClone(value)

const hello = () => ({
  scope: { accountId: UUID, workspaceId: UUID, runtimeNodeId: UUID },
  label: 'Studio',
  access: 'full',
  worktreeSessions: true,
  sandboxSessions: true,
})

void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => ({
    listWorkspaces: async () => {
      if (listError) throw listError
      return workspaces.map((workspace) => ({ ...workspace }))
    },
  }),
  remoteUserId: async () => undefined,
}))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async () => 'connected',
}))
void mock.module('../src/lib/offline/account', () => ({
  accountSettled: async () => null,
}))
void mock.module('@adea-ai/workspace-ui/machine-relay', () => ({
  createAccountPeerLink: async (input: { workspaceId: string }) => {
    linkCreations += 1
    if (linkGate) await linkGate
    if (failLinkOnce.delete(input.workspaceId)) throw new Error('link down')
    return {
      machines: async () => {
        if (failMachinesOnce.delete(input.workspaceId)) throw new Error('machines down')
        return (machineLists.get(input.workspaceId) ?? []).map((machine) => ({ ...machine }))
      },
      send: async (
        machineId: string,
        request: { operation: string; body: Record<string, unknown> }
      ) => {
        sendLog.push({ machineId, operation: request.operation, body: fresh(request.body) })
        if (failReads.get(machineId)?.delete(request.operation)) throw new Error('read failed')
        const fixture = fixtures.get(machineId)
        if (!fixture) return { kind: 'refused', reason: 'revoked', code: 'RELAY_MACHINE_UNKNOWN' }
        if (request.operation === 'peer.hello') {
          return { kind: 'answered', status: 200, body: fresh(hello()) }
        }
        const ok = (value: unknown) => ({
          kind: 'answered',
          status: 200,
          body: { ok: true, value: fresh(value) },
        })
        const page = (items: unknown[], body: Record<string, unknown>) => {
          const start = Number(body.cursor ?? 0)
          const limit = Number(body.limit)
          const next = start + limit < items.length ? String(start + limit) : undefined
          return ok({
            items: items.slice(start, start + limit),
            ...(next ? { nextCursor: next } : {}),
          })
        }
        if (request.operation === 'dev.session.list') return page(fixture.sessions, request.body)
        if (request.operation === 'dev.worktree.list') return page(fixture.worktrees, request.body)
        if (request.operation === 'dev.terminal.list')
          return ok({ items: fixture.terminals.slice(0, Number(request.body.limit)) })
        if (request.operation === 'dev.harness.runs')
          return ok({ items: fixture.waiting.slice(0, Number(request.body.limit)) })
        return { kind: 'refused', reason: 'invalid', code: 'UNKNOWN_OPERATION' }
      },
    }
  },
}))

const remoteDev = await import('../src/lib/remote-dev')
const {
  askAll,
  askRemote,
  loadRemoteDev,
  peerLink,
  remoteDevAgents,
  remoteDevApprovals,
  remoteDevCheckouts,
  remoteDevSessions,
} = remoteDev
const { RemoteSignedOutError } = await import('../src/lib/remote-machines')

beforeEach(() => {
  workspaces = []
  machineLists = new Map()
  fixtures = new Map()
  failLinkOnce = new Set()
  failMachinesOnce = new Set()
  failReads = new Map()
  linkCreations = 0
  sendLog = []
  linkGate = undefined
  listError = undefined
})

const nextId = () => `perf-${++sequence}`
function addMachine(
  workspaceId: string,
  fixture: Fixture,
  options: { machineId?: string; name?: string; state?: 'online' | 'offline' } = {}
) {
  const machineId = options.machineId ?? `${workspaceId}-machine`
  const machine: Machine = {
    machineId,
    name: options.name ?? 'Studio',
    state: options.state ?? 'online',
  }
  const list = machineLists.get(workspaceId) ?? []
  list.push(machine)
  machineLists.set(workspaceId, list)
  fixtures.set(machineId, fixture)
  return machine
}

function smallFixture(id = nextId()): Fixture {
  const sessions: Session[] = [
    session(`${id}-ask`, {
      displayName: 'Ask',
      terminalId: `${id}-t-ask`,
      worktreeId: `${id}-wt`,
    }),
    session(`${id}-busy`, {
      displayName: 'Busy',
      terminalId: `${id}-t-busy`,
      lifecycle: 'preparing',
    }),
    session(`${id}-done`, { displayName: 'Done', lifecycle: 'completed' }),
    session(`${id}-hidden`, { archived: true, displayName: 'Hidden' }),
    session(`${id}-wait`, {
      displayName: 'Wait',
      branch: 'feat/wait',
      worktreeId: `${id}-wt`,
    }),
  ]
  const terminals: Terminal[] = [
    terminal(`${id}-t-ask`, `${id}-ask`, {
      agentStatus: { state: 'blocked', kind: 'permission', message: 'Allow Bash?', app: 'claude' },
    }),
    terminal(`${id}-t-busy`, `${id}-busy`, {
      agentStatus: { state: 'working', app: 'codex' },
    }),
    terminal(`${id}-t-old`, `${id}-done`, { state: 'exited' }),
  ]
  const worktrees: Tree[] = [
    tree(`${id}-wt`, { title: 'Folder', branchRef: 'refs/heads/feat/from-tree' }),
    tree(`${id}-wt-2`, { title: 'Second', canonicalRoot: '/Users/sam/code/second/' }),
  ]
  const waiting: Waiting[] = [
    {
      runtimeSessionId: `${id}-wait`,
      pendingQuestion: { prompt: 'Which port?', requestedAt: '2026-12-31T00:00:00Z' } as never,
    },
  ]
  return { sessions, terminals, worktrees, waiting }
}

async function prepareLoad(workspaceId: string, machineId?: string) {
  const id = machineId ?? nextId()
  const fixture = smallFixture(id)
  const machine = addMachine(workspaceId, fixture, { machineId: id })
  workspaces.push({ id: workspaceId, name: 'Workspace', isPersonal: true })
  return { fixture, machine }
}

describe('remote Dev projection equivalence', () => {
  test('sessions keep exact need, terminal, worktree, branch, title and ordering rules', () => {
    const id = nextId()
    const fixture = smallFixture(id)
    fixture.sessions.push(
      session(`${id}-unicode`, { displayName: 'Ärger', lifecycle: 'failed' }),
      session(`${id}-numeric`, { displayName: '10', lifecycle: 'cancelled' }),
      session(`${id}-two`, { displayName: '2', lifecycle: 'cancelled' }),
      session(`${id}-empty-title`, { displayName: '', worktreeId: `${id}-wt-2` }),
      session(`${id}-terminal-id`, { terminalId: `${id}-t-old` })
    )
    fixture.terminals.push(
      // Duplicate runtime session: the first non-exited terminal wins for bySession.
      terminal(`${id}-t-first`, `${id}-wait`, { state: 'detached' }),
      terminal(`${id}-t-second`, `${id}-wait`, { state: 'running' }),
      // Duplicate terminal id: the last one wins for byId.
      terminal(`${id}-t-ask`, `${id}-other`, { generation: 9, lastSeq: '99' })
    )
    fixture.worktrees.push(
      tree(`${id}-wt`, { title: 'Later duplicate', branchRef: 'refs/heads/late' }),
      tree(`${id}-empty-path`, { canonicalRoot: '/' })
    )
    fixture.waiting.push(
      { runtimeSessionId: `${id}-wait`, pendingApprovals: [pending('p', '2020-01-01T00:00:00Z')] },
      { runtimeSessionId: `${id}-ask`, pendingQuestion: { prompt: 'Ignored?' } as never },
      { runtimeSessionId: `${id}-ask`, pendingApprovals: [pending('a', '2020-01-01T00:00:00Z')] }
    )
    expect(
      remoteDevSessions(fixture.sessions, fixture.terminals, fixture.worktrees, fixture.waiting)
    ).toEqual(
      referenceSessions(fixture.sessions, fixture.terminals, fixture.worktrees, fixture.waiting)
    )
  })

  test('checkout paths, branch refs, primary ordering and filtering match the previous split', () => {
    const id = nextId()
    const paths = [
      '/Users/sam/code/web',
      '/Users/sam/code/trailing/',
      'C:\\Users\\sam\\code\\win\\',
      'a//b',
      '/',
      '\\\\',
      '',
      'plain',
      '/w/ümlaut/',
    ]
    const trees = [
      ...paths.map((canonicalRoot, index) =>
        tree(`${id}-${index}`, {
          canonicalRoot,
          title: index % 3 === 0 ? '' : `Project ${index}`,
          branchRef: index % 4 === 0 ? 'refs/heads/' : `refs/heads/feat/${index}`,
          headRef: 'refs/heads/main',
          headSha: index % 2 ? `sha-${index}` : undefined,
          kind: index % 5 === 0 ? 'primary' : 'managed',
        })
      ),
      tree(`${id}-archived`, { archived: true }),
      tree(`${id}-creating`, { lifecycle: 'creating' }),
      tree(`${id}-conflicted`, { lifecycle: 'conflicted' }),
    ]
    expect(remoteDevCheckouts(trees)).toEqual(referenceCheckouts(trees))
    expect(remoteDevCheckouts([])).toEqual([])
  })

  test('approvals and agents preserve all grouping, blockers and ordering', () => {
    const runs = [
      {
        id: 'run-1',
        runtimeSessionId: 's',
        pendingApprovals: [
          pending('b', '2026-12-15T10:02:00Z'),
          pending('a', '2026-12-15T10:00:00Z'),
        ],
      },
      {
        id: 'run-2',
        runtimeSessionId: 'other',
        pendingApprovals: [pending('x', '2026-12-15T09:00:00Z')],
      },
      { id: 'run-3', runtimeSessionId: 's' },
      {
        id: 'run-4',
        runtimeSessionId: 's',
        pendingApprovals: [pending('c', '2026-12-15T10:01:00Z')],
      },
    ] as const
    expect(remoteDevApprovals(runs, 's')).toEqual(referenceApprovals(runs, 's'))
    expect(remoteDevApprovals(runs, 'missing')).toEqual([])
    const items = [
      agentItem('zeta', {
        displayName: 'Zeta',
        eligibility: { eligible: false, blockers: [{ code: 'unavailable', message: 'Not found' }] },
      }),
      agentItem('alpha', {
        displayName: 'Alpha',
        health: 'degraded',
        eligibility: { eligible: false, blockers: [{ code: 'unavailable', message: 'Not found' }] },
      }),
      agentItem('signed', {
        displayName: 'Signed',
        eligibility: { eligible: false, blockers: [{ code: 'auth_required', message: 'Sign in' }] },
      }),
      agentItem('broken', {
        displayName: 'Broken',
        health: 'unhealthy',
        eligibility: { eligible: false, blockers: [{ code: 'unavailable', message: 'Broken' }] },
      }),
      agentItem('ready', { displayName: 'Ready', version: undefined }),
      agentItem('blank', {
        displayName: 'Blank',
        eligibility: { eligible: false, blockers: [] },
      }),
    ]
    expect(remoteDevAgents(items)).toEqual(referenceAgents(items))
  })

  test('inputs are not mutated by any projection', () => {
    const fixture = smallFixture()
    const before = fresh(fixture)
    remoteDevSessions(fixture.sessions, fixture.terminals, fixture.worktrees, fixture.waiting)
    remoteDevApprovals(
      [
        {
          id: 'run',
          runtimeSessionId: fixture.sessions[0]!.id,
          pendingApprovals: [pending('p', '2026-01-01T00:00:00Z')],
        },
      ],
      fixture.sessions[0]!.id
    )
    remoteDevCheckouts(fixture.worktrees)
    remoteDevAgents([agentItem('a')])
    expect(fixture).toEqual(before)
  })
})

describe('askAll protocol and cancellation', () => {
  const machine = { machineId: 'm', name: 'Studio' }

  test('follows cursors in order with exact request bodies and stops on an empty cursor', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const pages = [
      { items: [1, 2], nextCursor: 'next-1' },
      { items: [3], nextCursor: 'next-2' },
      { items: [4, 5], nextCursor: '' },
    ]
    const link = {
      send: async (
        _machineId: string,
        request: { operation: string; body: Record<string, unknown> }
      ) => {
        expect(request.operation).toBe('dev.session.list')
        bodies.push(fresh(request.body))
        return answer(pages[bodies.length - 1])
      },
    }
    expect(await askAll(link as never, machine, 'dev.session.list')).toEqual([1, 2, 3, 4, 5])
    expect(bodies).toEqual([
      { archived: false, limit: 100 },
      { archived: false, limit: 100, cursor: 'next-1' },
      { archived: false, limit: 100, cursor: 'next-2' },
    ])
  })

  test('caps a cursor that never ends at twenty pages', async () => {
    let calls = 0
    const link = {
      send: async () => {
        calls += 1
        return answer({ items: [calls], nextCursor: `cursor-${calls}` })
      },
    }
    const items = await askAll(link as never, machine, 'dev.worktree.list')
    expect(calls).toBe(20)
    expect(items).toEqual(Array.from({ length: 20 }, (_, index) => index + 1))
  })

  test('a failed page stops the walk with the same error and reads the remaining items uninstrumented', async () => {
    let calls = 0
    const link = {
      send: async () => {
        calls += 1
        if (calls === 1) return answer({ items: [1], nextCursor: 'c1' })
        throw new Error('machine gone')
      },
    }
    await expect(askAll(link as never, machine, 'dev.worktree.list')).rejects.toThrow(
      'machine gone'
    )
    expect(calls).toBe(2)
  })

  test('accepts a page larger than the argument spread limit without losing order', async () => {
    const count = 200_000
    const items = Array.from({ length: count }, (_, index) => index)
    const link = {
      send: async () => answer({ items }),
    }
    const all = await askAll<number>(link as never, machine, 'dev.session.list')
    expect(all.length).toBe(count)
    expect(all[0]).toBe(0)
    expect(all[count - 1]).toBe(count - 1)
  })
})

describe('unchanged refresh cache and invalidation', () => {
  test('reuses the same rows for an unchanged refresh while updating readAt', async () => {
    const workspaceId = `wsp-${nextId()}`
    const machineId = nextId()
    await prepareLoad(workspaceId, machineId)
    const first = await loadRemoteDev(() => 1000)
    const firstMachine = first.workspaces[0]!.machines[0]!
    const second = await loadRemoteDev(() => 2000)
    const secondMachine = second.workspaces[0]!.machines[0]!
    expect(secondMachine.readAt).toBe(2000)
    expect(secondMachine.sessions).toBe(firstMachine.sessions)
    expect(secondMachine.sessions).toEqual(
      referenceSessions(
        fixtures.get(machineId)!.sessions,
        fixtures.get(machineId)!.terminals,
        fixtures.get(machineId)!.worktrees,
        fixtures.get(machineId)!.waiting
      )
    )
    // A failed list keeps the cached rows that are already on screen.
    fixtures.get(machineId)!.sessions = []
    failReads.set(machineId, new Set(['dev.session.list']))
    const failed = await loadRemoteDev(() => 3000)
    expect(failed.workspaces[0]!.machines[0]!.sessions).toBe(firstMachine.sessions)
    expect(failed.workspaces[0]!.machines[0]!.unavailable).toBe('read failed')
  })

  test('invalidates when any projection input changes and never lets one machine reuse another', async () => {
    const workspaceId = `wsp-${nextId()}`
    const machineA = nextId()
    const machineB = nextId()
    const fixtureA = smallFixture(machineA)
    const fixtureB = smallFixture(machineB)
    addMachine(workspaceId, fixtureA, { machineId: machineA, name: 'A' })
    addMachine(workspaceId, fixtureB, { machineId: machineB, name: 'B' })
    workspaces.push({ id: workspaceId, name: 'Workspace' })
    const first = await loadRemoteDev()
    const rowsA = first.workspaces[0]!.machines[0]!.sessions
    const rowsB = first.workspaces[0]!.machines[1]!.sessions
    expect(rowsA).not.toBe(rowsB)

    const mutations: Array<[string, () => void]> = [
      ['session displayName', () => (fixtureA.sessions[0]!.displayName = 'Renamed')],
      ['session lifecycle', () => (fixtureA.sessions[1]!.lifecycle = 'failed')],
      ['session branch', () => (fixtureA.sessions[4]!.branch = 'feat/moved')],
      ['session worktree', () => (fixtureA.sessions[0]!.worktreeId = `${machineA}-wt-2`)],
      ['session terminal', () => (fixtureA.sessions[0]!.terminalId = `${machineA}-t-busy`)],
      ['session archive', () => (fixtureA.sessions[2]!.archived = true)],
      ['session generation', () => (fixtureA.sessions[0]!.generation = 7)],
      [
        'terminal status',
        () => (fixtureA.terminals[0]!.agentStatus = { state: 'working', app: 'new' }),
      ],
      ['terminal exited', () => (fixtureA.terminals[1]!.state = 'exited')],
      ['terminal lastSeq', () => (fixtureA.terminals[0]!.lastSeq = '42')],
      ['worktree title', () => (fixtureA.worktrees[0]!.title = 'New folder')],
      ['worktree branch', () => (fixtureA.worktrees[0]!.branchRef = 'refs/heads/new')],
      [
        'waiting question',
        () =>
          (fixtureA.waiting[0]!.pendingQuestion = { prompt: 'Now?', requestedAt: 'x' } as never),
      ],
      [
        'waiting approval',
        () => (fixtureA.waiting[0]!.pendingApprovals = [pending('new', '2020-01-01T00:00:00Z')]),
      ],
    ]
    for (const [, mutate] of mutations) {
      mutate()
      const next = await loadRemoteDev()
      const nextRowsA = next.workspaces[0]!.machines[0]!.sessions
      expect(nextRowsA).not.toBe(rowsA)
      expect(nextRowsA).toEqual(
        referenceSessions(
          fixtureA.sessions,
          fixtureA.terminals,
          fixtureA.worktrees,
          fixtureA.waiting
        )
      )
      // The other machine's rows stay identical and its data never leaks across.
      expect(next.workspaces[0]!.machines[1]!.sessions).toBe(rowsB)
      expect(next.workspaces[0]!.machines[1]!.sessions).toEqual(
        referenceSessions(
          fixtureB.sessions,
          fixtureB.terminals,
          fixtureB.worktrees,
          fixtureB.waiting
        )
      )
    }
  })

  test('offline and reconnect keep the machine’s own cached sessions', async () => {
    const workspaceId = `wsp-${nextId()}`
    const machineId = nextId()
    const { machine } = await prepareLoad(workspaceId, machineId)
    const online = await loadRemoteDev()
    const rows = online.workspaces[0]!.machines[0]!.sessions
    machine.state = 'offline'
    const beforeSends = sendLog.length
    const offline = await loadRemoteDev()
    expect(sendLog.length).toBe(beforeSends)
    expect(offline.workspaces[0]!.machines[0]!.sessions).toBe(rows)
    expect(offline.workspaces[0]!.machines[0]!.unavailable).toBe('Open ADEA on Studio')
    machine.state = 'online'
    const reconnected = await loadRemoteDev()
    expect(reconnected.workspaces[0]!.machines[0]!.sessions).toBe(rows)
    expect(reconnected.workspaces[0]!.machines[0]!.unavailable).toBeUndefined()
  })
})

describe('auth, refusal and peer link cleanup semantics', () => {
  test('concurrent peerLink callers share one creation and a failed link is not cached', async () => {
    const workspaceId = `wsp-${nextId()}`
    let release!: () => void
    linkGate = new Promise<void>((resolve) => (release = resolve))
    const first = peerLink(workspaceId)
    const second = peerLink(workspaceId)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(linkCreations).toBe(1)
    release()
    await expect(Promise.all([first, second])).resolves.toBeDefined()
    linkGate = undefined

    const bad = `wsp-${nextId()}`
    failLinkOnce.add(bad)
    await expect(peerLink(bad)).rejects.toThrow('link down')
    await expect(peerLink(bad)).resolves.toBeDefined()
    expect(linkCreations).toBe(3)
  })

  test('askRemote keeps refusal codes/messages and the older-machine update guidance', async () => {
    const refused = {
      send: async () => ({ kind: 'refused', reason: 'revoked', code: 'CONTROL_GRANT_REVOKED' }),
    }
    await expect(
      askRemote(
        refused as never,
        { machineId: 'm', name: 'Studio' },
        {
          v: 1,
          operation: 'dev.session.history',
          body: {},
        }
      )
    ).rejects.toMatchObject({
      message: 'Studio no longer lets this device control it',
      code: 'permission_denied',
    })
    const oldMachine = {
      send: async () => ({
        kind: 'refused',
        reason: 'invalid',
        code: 'PEER_DEV_INVALID',
      }),
    }
    await expect(
      askRemote(
        oldMachine as never,
        { machineId: 'm', name: 'Studio' },
        {
          v: 1,
          operation: 'dev.session.history',
          body: {},
        }
      )
    ).rejects.toMatchObject({
      message: 'Update ADEA on Studio to do this from here.',
      code: 'capability_unavailable',
    })
    await expect(
      askRemote(
        oldMachine as never,
        { machineId: 'm', name: 'Studio' },
        {
          v: 1,
          operation: 'dev.session.list',
          body: {},
        }
      )
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })

  test('loadRemoteDev maps a 401 to sign-out and a failed workspace list does not silently pass', async () => {
    const api = await import('@adea-ai/api-client')
    listError = new api.ApiClientError('Signed out', 401, {} as never)
    await expect(loadRemoteDev()).rejects.toBeInstanceOf(RemoteSignedOutError)
    listError = new api.ApiClientError('Server down', 503, {} as never)
    await expect(loadRemoteDev()).rejects.toMatchObject({ status: 503 })
  })
})

describe('operation bounds', () => {
  test('large projections read each list once, avoid length rescans, and match reference output', () => {
    const counts = {
      sessions: readCounter(),
      terminals: readCounter(),
      worktrees: readCounter(),
      waiting: readCounter(),
    }
    const id = nextId()
    const sessions = countedList(
      Array.from({ length: 1200 }, (_, index) =>
        session(`${id}-s-${index}`, {
          projectId: `p-${index % 5}`,
          worktreeId: `${id}-wt-${index % 600}`,
          lifecycle: (['active', 'ready', 'completed', 'preparing', 'failed'] as const)[index % 5],
          archived: index % 9 === 0,
          ...(index % 3 === 0 ? { displayName: `Session ${index}` } : {}),
          ...(index % 4 === 0 ? { branch: `feat/${index % 20}` } : {}),
          ...(index % 2 === 0 ? { terminalId: `${id}-t-${index}` } : {}),
        })
      ),
      counts.sessions
    )
    const terminals = countedList(
      Array.from({ length: 400 }, (_, index) =>
        terminal(`${id}-t-${index}`, `${id}-s-${index * 2}`, {
          state: index % 7 === 0 ? 'exited' : 'running',
          lastSeq: String(index),
          ...(index % 3 === 0
            ? {
                agentStatus: {
                  state: index % 2 ? 'blocked' : 'working',
                  kind: 'permission',
                  message: `m-${index}`,
                  app: 'claude',
                },
              }
            : {}),
        })
      ),
      counts.terminals
    )
    const worktrees = countedList(
      Array.from({ length: 600 }, (_, index) =>
        tree(`${id}-wt-${index}`, {
          title: index % 2 ? `Tree ${index}` : '',
          canonicalRoot: `/Users/sam/code/project-${index}`,
          branchRef: `refs/heads/b-${index % 40}`,
          headRef: 'refs/heads/main',
          archived: index % 11 === 0,
        })
      ),
      counts.worktrees
    )
    const waiting = countedList(
      Array.from({ length: 150 }, (_, index) =>
        index % 2 === 0
          ? {
              runtimeSessionId: `${id}-s-${index * 5}`,
              pendingApprovals: [pending(`r-${index}`, '2026-01-01T00:00:00Z')],
            }
          : {
              runtimeSessionId: `${id}-s-${index * 5}`,
              pendingQuestion: { prompt: `Q ${index}?`, requestedAt: 'x' } as never,
            }
      ),
      counts.waiting
    )

    const expected = referenceSessions(sessions, terminals, worktrees, waiting)
    for (const counter of Object.values(counts)) {
      counter.reads = 0
      counter.numeric = 0
      counter.lengths = 0
    }
    const rows = remoteDevSessions(sessions, terminals, worktrees, waiting)
    expect(rows).toEqual(expected)
    // Each input list is visited exactly once; the old terminals loop visited it twice.
    expect(counts.sessions.numeric).toBe(1200)
    expect(counts.terminals.numeric).toBe(400)
    expect(counts.worktrees.numeric).toBe(600)
    expect(counts.waiting.numeric).toBe(150)
    // Length is read a constant number of times, never once per item.
    expect(
      counts.sessions.lengths +
        counts.terminals.lengths +
        counts.worktrees.lengths +
        counts.waiting.lengths
    ).toBeLessThan(20)
    // Total property reads stay below the old two-scan implementation (23,463 on this fixture).
    const totalReads =
      counts.sessions.reads + counts.terminals.reads + counts.worktrees.reads + counts.waiting.reads
    expect(totalReads).toBeLessThan(20_000)
  })

  test('checkouts, approvals and agents each read their list once and stay bounded', () => {
    const id = nextId()
    const treeCounter = readCounter()
    const worktrees = countedList(
      Array.from({ length: 600 }, (_, index) =>
        tree(`${id}-wt-${index}`, {
          canonicalRoot: `/Users/sam/code/project-${index}`,
          branchRef: `refs/heads/b-${index % 40}`,
          title: index % 2 ? `Tree ${index}` : '',
          archived: index % 11 === 0,
        })
      ),
      treeCounter
    )
    const expectedCheckouts = referenceCheckouts(worktrees)
    treeCounter.reads = 0
    treeCounter.numeric = 0
    treeCounter.lengths = 0
    expect(remoteDevCheckouts(worktrees)).toEqual(expectedCheckouts)
    expect(treeCounter.numeric).toBe(600)
    expect(treeCounter.lengths).toBe(1)

    const approvalCounter = readCounter()
    const runs = countedList(
      Array.from({ length: 300 }, (_, index) => ({
        id: `run-${index}`,
        runtimeSessionId: `s-${index % 100}`,
        pendingApprovals:
          index % 2 === 0 ? [pending(`r-${index}`, '2026-01-01T00:00:00Z')] : undefined,
      })),
      approvalCounter
    )
    const expectedApprovals = referenceApprovals(runs, 's-0')
    approvalCounter.reads = 0
    approvalCounter.numeric = 0
    approvalCounter.lengths = 0
    expect(remoteDevApprovals(runs, 's-0')).toEqual(expectedApprovals)
    expect(approvalCounter.numeric).toBe(300)
    expect(approvalCounter.lengths).toBeLessThan(10)

    const agentCounter = readCounter()
    const agents = countedList(
      Array.from({ length: 200 }, (_, index) =>
        agentItem(`a-${index}`, {
          displayName: `Agent ${index}`,
          health: index % 5 ? 'healthy' : 'unhealthy',
          eligibility: {
            eligible: index % 7 === 0,
            blockers:
              index % 3
                ? [{ code: 'unavailable', message: 'Not found' }]
                : [{ code: 'auth_required', message: 'Sign in' }],
          },
        })
      ),
      agentCounter
    )
    const expectedAgents = referenceAgents(agents)
    agentCounter.reads = 0
    agentCounter.numeric = 0
    agentCounter.lengths = 0
    expect(remoteDevAgents(agents)).toEqual(expectedAgents)
    expect(agentCounter.numeric).toBe(200)
    expect(agentCounter.lengths).toBe(1)
  })
})
