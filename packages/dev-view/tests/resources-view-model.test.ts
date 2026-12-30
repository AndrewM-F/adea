import { describe, expect, test } from 'bun:test'

import type {
  ForeignProcessRecord,
  PortRecord,
  ProcessRecord,
  ResourceMetric,
  ResourceSnapshot,
  Worktree,
} from '@adea-ai/types/dev-runtime'

import {
  adeaMemory,
  attentionIssues,
  attentionSummary,
  barSegments,
  cleanupCandidates,
  FALLBACK_PREFERENCES,
  formatDuration,
  formatSize,
  isResourcePreferences,
  leakState,
  leakText,
  memoryBreakdown,
  parseStartIdentity,
  reviewFlags,
  serverGroups,
  sparklinePoints,
  startedLabel,
  storageRows,
  storageTotals,
  trendGeometry,
} from '../src/resources/resources-view-model'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const MiB = 1024 * 1024
const GiB = 1024 * MiB
const alerts = FALLBACK_PREFERENCES.alerts

function worktree(id: string, overrides: Partial<Worktree> = {}): Worktree {
  return {
    id,
    scope,
    kind: 'managed',
    repoId: 'repo-1',
    projectId: 'project-1',
    canonicalRoot: `/code/${id}`,
    rootIdentity: { mtimeNs: '1', size: '1' },
    provenance: 'adea',
    branchRef: `refs/heads/${id}`,
    lifecycle: 'ready',
    bootstrap: 'completed',
    archived: false,
    generation: 1,
    version: 1,
    ...overrides,
  } as Worktree
}

function process(id: string, overrides: Partial<ProcessRecord> = {}): ProcessRecord {
  return {
    id,
    scope,
    ownerKind: 'server',
    ownerId: id,
    pid: 4000,
    startIdentity: 'start',
    executableIdentity: '/bin/node',
    generation: 1,
    state: 'running',
    ...overrides,
  }
}

function metric(processRecordId: string, at: number, bytes: number, cpu?: number): ResourceMetric {
  return {
    ownerId: processRecordId,
    processRecordId,
    generation: 1,
    residentBytes: String(bytes),
    ...(cpu !== undefined ? { cpuPercent: cpu } : {}),
    observedAt: new Date(at).toISOString(),
    confidence: 'measured',
  }
}

function foreign(id: string, overrides: Partial<ForeignProcessRecord> = {}): ForeignProcessRecord {
  return {
    id,
    observationGeneration: 1,
    pid: 9000,
    startIdentity: 'Tue Oct 6 09:14:03 2026',
    executableIdentity: '/opt/homebrew/bin/node',
    label: 'node',
    attribution: { kind: 'unknown' },
    listeningPorts: [],
    childCount: 0,
    residentBytes: String(100 * MiB),
    residentHistory: [String(100 * MiB)],
    protection: 'none',
    stoppable: true,
    observedAt: new Date(600_000).toISOString(),
    ...overrides,
  }
}

function snapshot(overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot {
  return {
    processes: [],
    ports: [],
    metrics: [],
    retainedData: [],
    observedAt: new Date(600_000).toISOString(),
    ...overrides,
  }
}

describe('leak detection', () => {
  test('growth over the window marks a server as leaking', () => {
    const points = [
      { at: 0, bytes: 1 * GiB },
      { at: 300_000, bytes: 1.3 * GiB },
      { at: 600_000, bytes: 1.6 * GiB },
    ]
    const state = leakState(points, alerts)
    expect(state.kind).toBe('growing')
    expect(state.growthBytes).toBeCloseTo(0.6 * GiB, 0)
    expect(state.windowSeconds).toBe(alerts.growthWindowSeconds)
    // The leak line names the window the growth happened in.
    expect(leakText(state)).toBe('Leaking · +614 MB in 10 min')
    expect(leakText({ kind: 'over_limit' })).toBe('Over your memory limit')
    expect(leakText({ kind: 'normal' })).toBeUndefined()
  })

  test('a server over the limit without growth is over_limit; a quiet one is normal', () => {
    expect(leakState([{ at: 0, bytes: 3 * GiB }], alerts).kind).toBe('over_limit')
    expect(
      leakState(
        [
          { at: 0, bytes: 200 * MiB },
          { at: 1000, bytes: 210 * MiB },
        ],
        alerts
      ).kind
    ).toBe('normal')
    expect(leakState([], alerts).kind).toBe('normal')
  })
})

describe('server groups', () => {
  test('groups Adea servers by worktree and foreign rows by where they run', () => {
    const port: PortRecord = {
      id: 'port-1',
      scope,
      protocol: 'tcp',
      host: 'localhost',
      port: 3000,
      owner: 'adea',
      processRecordId: 'p-web',
      preview: { browserLaneId: 'lane-1', url: 'http://localhost:3000' },
      state: 'observed',
      observedAt: new Date(0).toISOString(),
    }
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [
          process('p-web', { worktreeId: 'wt-main' }),
          process('p-orphan', { worktreeId: 'wt-gone', pid: 4001 }),
          process('p-exited', { state: 'exited' }),
        ],
        ports: [port],
        metrics: [metric('p-web', 0, 500 * MiB, 3), metric('p-web', 2000, 510 * MiB, 4)],
        foreign: [
          foreign('f-term', {
            worktreeId: 'wt-main',
            attribution: { kind: 'adea_terminal' },
            listeningPorts: [5173],
          }),
          foreign('f-claude', {
            attribution: { kind: 'harness', harness: 'Claude Code' },
            listeningPorts: [4000],
          }),
          foreign('f-pg', { protection: 'protected_list', stoppable: false, label: 'postgres' }),
        ],
      }),
      worktrees: [worktree('wt-main')],
      alerts,
    })
    expect(groups.map((group) => group.kind)).toEqual([
      'worktree',
      'missing_worktree',
      'elsewhere',
      'protected',
    ])
    const main = groups[0]!
    expect(main.title).toBe('wt-main')
    expect(main.rows.map((row) => row.id).toSorted()).toEqual(['f-term', 'p-web'])
    const web = main.rows.find((row) => row.id === 'p-web')!
    expect(web).toMatchObject({
      kind: 'owned',
      residentBytes: 510 * MiB,
      cpuPercent: 4,
      stoppable: true,
    })
    expect(web.kind === 'owned' && web.previewUrl).toBe('http://localhost:3000')
    // Exited launches are not listed as running servers.
    expect(groups.flatMap((group) => group.rows).some((row) => row.id === 'p-exited')).toBe(false)
    expect(groups[2]!.rows[0]).toMatchObject({ id: 'f-claude', attributionLabel: 'Claude Code' })
    expect(groups[3]!.rows[0]).toMatchObject({ id: 'f-pg', stoppable: false })
  })

  test('an Adea port without a process id joins the process of its session', () => {
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [process('p-browser', { ownerKind: 'browser', runtimeSessionId: 'session-1' })],
        ports: [
          {
            id: 'port-1',
            scope,
            protocol: 'tcp',
            host: 'localhost',
            port: 5173,
            owner: 'adea',
            runtimeSessionId: 'session-1',
            state: 'observed',
            observedAt: new Date(0).toISOString(),
          },
        ],
      }),
      worktrees: [],
      alerts,
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]!.kind).toBe('adea')
    expect(groups[0]!.rows[0]!.ports).toHaveLength(1)
  })

  test('unknown memory stays unknown, never zero', () => {
    const groups = serverGroups({
      snapshot: snapshot({ processes: [process('p-1')] }),
      worktrees: [],
      alerts,
    })
    expect(groups[0]!.rows[0]!.residentBytes).toBeUndefined()
    expect(groups[0]!.totalBytes).toBeUndefined()
    expect(formatSize(undefined)).toBe('—')
  })

  test('unsorted history matches the ordered host listing and keeps tie order', () => {
    const record = process('p-1', { worktreeId: 'wt-main' })
    const ordered = [
      metric('p-1', 0, 100 * MiB, 1),
      metric('p-1', 2000, 110 * MiB, 2),
      metric('p-1', 4000, 120 * MiB, 3),
      metric('p-1', 4000, 121 * MiB, 4),
      metric('p-1', 6000, 130 * MiB, 5),
      metric('p-1', 8000, 140 * MiB),
      metric('p-1', 10_000, 150 * MiB, 6),
    ]
    // Same tie order for the 4000 ms pair, everything else out of order.
    const unsorted = [
      ordered[4]!,
      ordered[0]!,
      ordered[6]!,
      ordered[2]!,
      ordered[1]!,
      ordered[5]!,
      ordered[3]!,
    ]
    const input = (metrics: readonly ResourceMetric[]) => ({
      snapshot: snapshot({ processes: [record], metrics: [...metrics] }),
      worktrees: [worktree('wt-main')],
      alerts,
    })
    const expected = serverGroups(input(ordered))
    const actual = serverGroups(input(unsorted))
    expect(actual).toEqual(expected)
    const row = actual[0]!.rows[0]!
    expect(row.kind).toBe('owned')
    if (row.kind !== 'owned') throw new Error('expected an owned row')
    expect(row.history.map((point) => point.bytes)).toEqual(
      [100, 110, 120, 121, 130, 140, 150].map((mib) => mib * MiB)
    )
    expect(row.history.map((point) => point.at)).toEqual(
      [0, 2000, 4000, 4000, 6000, 8000, 10_000].map((at) => Date.parse(new Date(at).toISOString()))
    )
    expect(row.cpuHistory).toEqual([1, 2, 3, 4, 5, 6])
    expect(row.cpuPoints.map((point) => point.value)).toEqual([1, 2, 3, 4, 5, 6])
    expect(row.cpuPercent).toBe(6)
    expect(row.residentBytes).toBe(150 * MiB)
  })

  test('generation filtering drops foreign generations and keeps the last matching CPU reading', () => {
    const record = process('p-1', { generation: 1 })
    const points: ResourceMetric[] = [
      metric('p-1', 0, 100 * MiB, 1),
      { ...metric('p-1', 2000, 900 * MiB, 50), generation: 2 },
      { ...metric('p-1', 4000, 200 * MiB, 2), generation: undefined },
      metric('p-1', 6000, 300 * MiB),
      { ...metric('p-1', 8000, 950 * MiB, 60), generation: 2 },
    ]
    const [row] = serverGroups({
      snapshot: snapshot({ processes: [record], metrics: points }),
      worktrees: [],
      alerts,
    })[0]!.rows
    expect(row).toMatchObject({
      kind: 'owned',
      residentBytes: 300 * MiB,
      cpuPercent: 2,
    })
    if (row?.kind !== 'owned') throw new Error('expected an owned row')
    expect(row.history.map((point) => point.bytes)).toEqual([100, 200, 300].map((mib) => mib * MiB))
    expect(row.cpuHistory).toEqual([1, 2])
    expect(row.cpuPoints.map((point) => point.value)).toEqual([1, 2])
  })
})

describe('memory breakdown', () => {
  test('splits Adea, listed rows elsewhere, other apps, and free', () => {
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [process('p-1')],
        metrics: [metric('p-1', 0, 1 * GiB)],
        foreign: [
          foreign('f-term', {
            attribution: { kind: 'adea_terminal' },
            residentBytes: String(1 * GiB),
          }),
          foreign('f-else', { residentBytes: String(2 * GiB) }),
        ],
      }),
      worktrees: [],
      alerts,
    })
    const breakdown = memoryBreakdown(groups, {
      memoryTotalBytes: String(32 * GiB),
      memoryUsedBytes: String(12 * GiB),
      observedAt: new Date(0).toISOString(),
    })
    expect(breakdown).toEqual({
      adeaBytes: 2 * GiB,
      elsewhereBytes: 2 * GiB,
      otherBytes: 8 * GiB,
      freeBytes: 20 * GiB,
      totalBytes: 32 * GiB,
      usedBytes: 12 * GiB,
    })
    expect(memoryBreakdown([], undefined)).toEqual({})
  })

  test('an agent and a browser started in an ADEA terminal are not dev tools as well', () => {
    const groups = serverGroups({
      snapshot: snapshot({
        foreign: [
          foreign('f-claude', {
            attribution: { kind: 'harness', harness: 'Claude Code' },
            adeaTerminal: true,
            residentBytes: String(2 * GiB),
          }),
          foreign('f-chrome', {
            attribution: { kind: 'automation', label: 'Chrome for Testing' },
            adeaTerminal: true,
            residentBytes: String(1 * GiB),
          }),
          foreign('f-else', { residentBytes: String(1 * GiB) }),
        ],
      }),
      worktrees: [],
      alerts,
    })
    const breakdown = memoryBreakdown(groups, {
      memoryTotalBytes: String(16 * GiB),
      memoryUsedBytes: String(8 * GiB),
      // The host's own sum already holds what runs in ADEA's terminals.
      adeaResidentBytes: String(4 * GiB),
      observedAt: new Date(0).toISOString(),
    })
    expect(breakdown).toMatchObject({
      adeaBytes: 4 * GiB,
      elsewhereBytes: 1 * GiB,
      otherBytes: 3 * GiB,
    })
  })

  test("the host's ADEA process tree total wins over the listed rows", () => {
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [process('p-1')],
        metrics: [metric('p-1', 0, 1 * MiB)],
      }),
      worktrees: [],
      alerts,
    })
    const breakdown = memoryBreakdown(groups, {
      memoryTotalBytes: String(32 * GiB),
      memoryUsedBytes: String(12 * GiB),
      adeaResidentBytes: String(700 * MiB),
      observedAt: new Date(0).toISOString(),
    })
    expect(breakdown.adeaBytes).toBe(700 * MiB)
    expect(breakdown.otherBytes).toBe(12 * GiB - 700 * MiB)
  })

  test('small sizes keep a decimal instead of reading as nothing', () => {
    expect(formatSize(0)).toBe('0 B')
    expect(formatSize(3.4 * MiB)).toBe('3.4 MB')
    expect(formatSize(340 * MiB)).toBe('340 MB')
    expect(formatSize(1.5 * GiB)).toBe('1.50 GB')
  })

  test('bar segments are proportional and empty input draws nothing', () => {
    expect(barSegments([1, 3])).toEqual([25, 75])
    expect(barSegments([undefined, 0])).toEqual([0, 0])
  })
})

describe('storage rows', () => {
  test('sorts by size, badges state, and keeps unmeasured sizes unknown', () => {
    const rows = storageRows(
      [
        worktree('small'),
        worktree('big', { archived: true }),
        worktree('pending', { kind: 'primary' }),
      ],
      [
        { worktreeId: 'small', state: 'measured', sourceBytes: '10', buildBytes: '0' },
        {
          worktreeId: 'big',
          state: 'measured',
          sourceBytes: String(GiB),
          buildBytes: String(2 * GiB),
        },
        { worktreeId: 'pending', state: 'measuring' },
      ]
    )
    expect(rows.map((row) => row.worktree.id)).toEqual(['big', 'small', 'pending'])
    expect(rows[0]!.totalBytes).toBe(3 * GiB)
    expect(rows[0]!.badges.map((badge) => badge.label)).toContain('Archived')
    expect(rows[2]!.totalBytes).toBeUndefined()
    const totals = storageTotals(rows, [
      {
        id: 'r',
        ownerId: 'o',
        kind: 'screenshot',
        byteLength: '100',
        protected: false,
        observedAt: new Date(0).toISOString(),
      },
    ])
    expect(totals).toMatchObject({ buildBytes: 2 * GiB, retainedBytes: 100, partial: true })
  })
})

describe('storage attribution', () => {
  test('a removed worktree is not listed, and only a running measurement reads as one', () => {
    const worktrees = [
      worktree('made'),
      worktree('gone', { archived: true, lifecycle: 'cleaned' }),
      worktree('trash', { archived: true, lifecycle: 'quarantined' }),
      worktree('missing', { lifecycle: 'recovery_required' }),
    ]
    const rows = storageRows(worktrees, [
      { worktreeId: 'made', state: 'measured', sourceBytes: '10', buildBytes: '20' },
      { worktreeId: 'missing', state: 'unreadable' },
    ])
    expect(rows.map((row) => row.worktree.id)).toEqual(['made', 'trash', 'missing'])
    expect(storageTotals(rows, []).partial).toBe(false)
  })

  test('a project checkout and adopted worktrees are the person’s, not ADEA’s', () => {
    const rows = storageRows(
      [
        worktree('made'),
        worktree('primary', { kind: 'primary', provenance: 'external' }),
        worktree('adopted', { kind: 'external', provenance: 'external' }),
      ],
      [
        { worktreeId: 'made', state: 'measured', sourceBytes: '10', buildBytes: '20' },
        {
          worktreeId: 'primary',
          state: 'measured',
          sourceBytes: String(GiB),
          buildBytes: String(30 * GiB),
        },
        { worktreeId: 'adopted', state: 'measured', sourceBytes: '5', buildBytes: '5' },
      ]
    )
    const totals = storageTotals(rows, [])
    expect(totals).toMatchObject({
      sourceBytes: 10,
      buildBytes: 20,
      totalBytes: 30,
      checkoutBytes: 31 * GiB + 10,
      partial: false,
    })
  })
})

describe('clean-up candidates', () => {
  test('pre-selects orphaned Adea servers and archived Adea worktrees only', () => {
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [
          process('p-orphan', { worktreeId: 'wt-gone' }),
          process('p-leak', { worktreeId: 'wt-gone', pid: 4002 }),
        ],
        metrics: [metric('p-leak', 0, 1 * GiB), metric('p-leak', 60_000, 2 * GiB)],
        foreign: [foreign('f-port', { listeningPorts: [4000] }), foreign('f-quiet')],
      }),
      worktrees: [],
      alerts,
    })
    const worktrees = [
      worktree('wt-archived', { archived: true }),
      worktree('wt-active'),
      worktree('wt-external', { archived: true, provenance: 'external', kind: 'external' }),
    ]
    const candidates = cleanupCandidates({
      groups,
      worktrees,
      storage: storageRows(worktrees, []),
      preferences: FALLBACK_PREFERENCES,
    })
    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
    expect(byId.get('p-orphan')?.preselected).toBe(true)
    // A leaking server is listed but never pre-selected.
    expect(byId.get('p-leak')?.preselected).toBe(false)
    expect(byId.get('wt-archived')?.preselected).toBe(true)
    expect(byId.has('wt-active')).toBe(false)
    expect(byId.has('wt-external')).toBe(false)
    // Foreign rows holding a port are listed, never pre-selected; quiet ones are not listed.
    expect(byId.get('f-port')).toMatchObject({ kind: 'foreign', preselected: false })
    expect(byId.has('f-quiet')).toBe(false)

    const summary = attentionSummary(candidates, groups)
    // Holding a port is normal: it never raises the banner on its own.
    expect(summary).not.toHaveProperty('foreignCount')
    expect(summary.count).toBe(2)
    expect(summary.leaking.map((row) => row.id)).toEqual(['p-leak'])
  })

  test('an archived worktree already moved to the trash is not offered again', () => {
    const worktrees = [
      worktree('wt-archived', { archived: true }),
      worktree('wt-trash', { archived: true, lifecycle: 'quarantined' }),
      worktree('wt-gone', { archived: true, lifecycle: 'cleaned' }),
    ]
    const candidates = cleanupCandidates({
      groups: [],
      worktrees,
      storage: storageRows(worktrees, []),
      preferences: FALLBACK_PREFERENCES,
    })
    expect(candidates.map((candidate) => candidate.id)).toEqual(['wt-archived'])
  })

  test('a busy start before the idle window does not keep a server from being idle', () => {
    const prefs = {
      ...FALLBACK_PREFERENCES,
      cleanup: { ...FALLBACK_PREFERENCES.cleanup, serverIdleSeconds: 240 },
    }
    const reasons = (cpu: readonly number[]) => {
      const groups = serverGroups({
        snapshot: snapshot({
          processes: [process('p-1')],
          metrics: cpu.map((value, minute) => metric('p-1', minute * 60_000, 100 * MiB, value)),
        }),
        worktrees: [worktree('wt-1')],
        alerts,
      })
      return cleanupCandidates({ groups, worktrees: [], storage: [], preferences: prefs }).map(
        (candidate) => candidate.reason
      )
    }
    expect(reasons([90, 40, 0.1, 0.1, 0.1, 0.1])).toEqual(['Idle'])
    // The 40% was measured until the window began; anything inside it still counts.
    expect(reasons([90, 0.1, 0.1, 40, 0.1, 0.1])).toEqual([])
  })

  test('an idle server needs CPU history covering the idle window', () => {
    const quiet = [0, 1, 2, 3, 4].map((minute) => metric('p-1', minute * 60_000, 100 * MiB, 0.1))
    const prefs = {
      ...FALLBACK_PREFERENCES,
      cleanup: { ...FALLBACK_PREFERENCES.cleanup, serverIdleSeconds: 240 },
    }
    const groups = serverGroups({
      snapshot: snapshot({ processes: [process('p-1')], metrics: quiet }),
      worktrees: [],
      alerts,
    })
    expect(
      cleanupCandidates({ groups, worktrees: [], storage: [], preferences: prefs })[0]
    ).toMatchObject({
      kind: 'server',
      reason: 'Idle',
      preselected: true,
    })
    const longer = { ...prefs, cleanup: { ...prefs.cleanup, serverIdleSeconds: 3600 } }
    expect(cleanupCandidates({ groups, worktrees: [], storage: [], preferences: longer })).toEqual(
      []
    )
  })
})

describe('helpers', () => {
  test('preference replies are recognised only when complete', () => {
    expect(isResourcePreferences({})).toBe(false)
    expect(
      isResourcePreferences({
        ...FALLBACK_PREFERENCES,
        version: 0,
        updatedAt: new Date(0).toISOString(),
      })
    ).toBe(true)
  })

  test('sparkline points span the box', () => {
    expect(sparklinePoints([0, 10], 72, 20)).toBe('0.0,19.0 72.0,1.0')
    expect(sparklinePoints([], 72, 20)).toBe('')
  })
})

describe('owned server rows', () => {
  test('name the command, PID, uptime, and session', () => {
    const started = new Date(2026, 9, 6, 9, 0, 0).getTime()
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [
          process('p-web', {
            worktreeId: 'wt-main',
            startIdentity: 'Tue Oct  6 09:00:00 2026',
            executableIdentity: '/opt/homebrew/bin/node',
            runtimeSessionId: 'session-abcdef123456',
            pid: 4321,
          }),
          process('p-here', {
            pid: 4322,
            runtimeSessionId: 'session-current',
            state: 'unknown',
          }),
        ],
      }),
      worktrees: [worktree('wt-main', { projectId: 'project-9' })],
      alerts,
      now: started + 2 * 3_600_000,
      currentSessionId: 'session-current',
    })
    const rows = groups.flatMap((group) => group.rows)
    const web = rows.find((row) => row.id === 'p-web')!
    expect(web).toMatchObject({
      kind: 'owned',
      title: 'Server · p-web',
      detail: 'node · PID 4321 · up 2h · session session-',
      command: 'node',
      startedAt: started,
      projectId: 'project-9',
    })
    const here = rows.find((row) => row.id === 'p-here')!
    // Not running: the state stays visible instead of an uptime.
    expect(here.detail).toBe('node · PID 4322 · Identity unproven · this session')
  })

  test('a deleted worktree keeps the branch it was last listed with', () => {
    const groups = serverGroups({
      snapshot: snapshot({ processes: [process('p-1', { worktreeId: 'wt-gone' })] }),
      worktrees: [],
      alerts,
      rememberedWorktreeTitles: new Map([['wt-gone', 'feat/login']]),
    })
    expect(groups[0]).toMatchObject({
      kind: 'missing_worktree',
      title: 'feat/login',
      subtitle: 'Worktree deleted · its servers are orphaned',
    })
    const unknown = serverGroups({
      snapshot: snapshot({ processes: [process('p-1', { worktreeId: 'wt-gone' })] }),
      worktrees: [],
      alerts,
    })
    expect(unknown[0]).toMatchObject({ title: 'Worktree deleted' })
  })
})

describe('attention issues', () => {
  test('the banner names every kind of issue, not only leaks', () => {
    const groups = serverGroups({
      snapshot: snapshot({
        processes: [
          process('p-orphan', { worktreeId: 'wt-gone' }),
          process('p-leak', { pid: 4002 }),
        ],
        metrics: [metric('p-leak', 0, 1 * GiB), metric('p-leak', 60_000, 2 * GiB)],
        foreign: [
          foreign('f-port', { listeningPorts: [4000] }),
          foreign('f-big', { residentBytes: String(3 * GiB), residentHistory: [String(3 * GiB)] }),
        ],
      }),
      worktrees: [],
      alerts,
    })
    const worktrees = [worktree('wt-archived', { archived: true })]
    const candidates = cleanupCandidates({
      groups,
      worktrees,
      storage: storageRows(worktrees, []),
      preferences: FALLBACK_PREFERENCES,
    })
    expect(attentionIssues(candidates, groups)).toEqual([
      '1 server leaking memory',
      '1 server over your memory limit',
      '1 server whose worktree was deleted',
      '1 archived worktree',
    ])
    expect(attentionIssues([], [])).toEqual([])
  })

  test('ordinary processes holding ports never raise the banner', () => {
    const groups = serverGroups({
      snapshot: snapshot({
        foreign: [
          foreign('f-claude', { listeningPorts: [52_100] }),
          foreign('f-chrome', { listeningPorts: [9222, 9223] }),
        ],
      }),
      worktrees: [],
      alerts,
    })
    const candidates = cleanupCandidates({
      groups,
      worktrees: [],
      storage: [],
      preferences: FALLBACK_PREFERENCES,
    })
    // Still listed in clean-up, but nothing needs a look.
    expect(candidates.map((candidate) => candidate.kind)).toEqual(['foreign', 'foreign'])
    const summary = attentionSummary(candidates, groups)
    expect(summary.count).toBe(0)
    expect(summary.leaking).toEqual([])
    expect(attentionIssues(candidates, groups)).toEqual([])
  })
})

// Owner report: "2 things need a look", then Review marked nothing. The banner
// counted every leaking or over-limit row, protected ones included, while
// Review listed only clean-up candidates, so a busy Adea server that was
// neither idle nor orphaned (and any protected process) never showed.
function flaggedGroups() {
  const big = String(3 * GiB)
  return serverGroups({
    snapshot: snapshot({
      processes: [process('p-busy', { pid: 4002 })],
      metrics: [metric('p-busy', 0, 1 * GiB, 50), metric('p-busy', 60_000, 2 * GiB, 50)],
      foreign: [
        foreign('f-big', { residentBytes: big, residentHistory: [big] }),
        foreign('f-system', {
          residentBytes: big,
          residentHistory: [big],
          protection: 'system',
          stoppable: false,
        }),
        foreign('f-listed', {
          residentBytes: big,
          residentHistory: [big],
          protection: 'protected_list',
          stoppable: false,
        }),
      ],
    }),
    worktrees: [],
    alerts,
  })
}

describe('banner and review agree', () => {
  test('the banner count equals the rows Review marks, each with a reason', () => {
    const groups = flaggedGroups()
    for (const mode of ['ask', 'off'] as const) {
      const preferences = {
        ...FALLBACK_PREFERENCES,
        cleanup: { ...FALLBACK_PREFERENCES.cleanup, mode },
      }
      const candidates =
        mode === 'off' ? [] : cleanupCandidates({ groups, worktrees: [], storage: [], preferences })
      const summary = attentionSummary(candidates, groups)
      const flags = reviewFlags(groups)
      expect(summary.count).toBe(0)
      expect(flags.map((flag) => flag.row.id)).toEqual(summary.leaking.map((row) => row.id))
      expect(flags.map((flag) => flag.row.id).toSorted()).toEqual(['f-big', 'p-busy'])
      expect(flags.find((flag) => flag.row.id === 'p-busy')?.reason).toStartWith('Leaking · +')
      expect(flags.find((flag) => flag.row.id === 'f-big')?.reason).toBe('Over your memory limit')
    }
  })

  test('each marked row carries its memory, so two of the same command read apart', () => {
    for (const flag of reviewFlags(flaggedGroups()))
      expect(flag.detail).toContain(formatSize(flag.row.residentBytes))
  })

  test('a process this sheet cannot stop never raises the banner', () => {
    const groups = flaggedGroups()
    const ids = attentionSummary([], groups).leaking.map((row) => row.id)
    expect(ids).not.toContain('f-system')
    expect(ids).not.toContain('f-listed')
    expect(attentionIssues([], groups)).toEqual([
      '1 server leaking memory',
      '1 server over your memory limit',
    ])
  })
})

describe('time and charts', () => {
  test('start identities read as local time and format relative plus locale', () => {
    const at = new Date(2026, 9, 6, 9, 14, 3).getTime()
    expect(parseStartIdentity('Tue Oct  6 09:14:03 2026')).toBe(at)
    expect(parseStartIdentity('start')).toBeUndefined()
    const label = startedLabel('Tue Oct 6 09:14:03 2026', at + 3 * 3_600_000)
    expect(label.startsWith('3h ago · ')).toBe(true)
    expect(label).toContain('2026')
    expect(startedLabel('not a time', at)).toBe('not a time')
    expect(formatDuration(600)).toBe('10 min')
    expect(formatDuration(30)).toBe('30 s')
    expect(formatDuration(7200)).toBe('2 h')
  })

  test('trend charts carry a time axis and draw a nearby threshold', () => {
    const samples = [
      { at: 0, value: 1 * GiB },
      { at: 600_000, value: 1.5 * GiB },
    ]
    const near = trendGeometry(samples, { width: 240, height: 64, threshold: 2 * GiB })
    expect(near.startLabel).toBe('10 min ago')
    expect(near.endLabel).toBe('now')
    expect(near.thresholdY).toBeDefined()
    expect(near.thresholdY!).toBeLessThan(64)
    // A limit far above the samples is not drawn, so the trend stays readable.
    const far = trendGeometry(samples, { width: 240, height: 64, threshold: 64 * GiB })
    expect(far.thresholdY).toBeUndefined()
    expect(trendGeometry([], { width: 240, height: 64 })).toEqual({
      points: '',
      startLabel: '',
      endLabel: '',
    })
  })
})

describe('server grouping cost', () => {
  test('each sample is attributed once, not once per process', () => {
    // 40 processes with 30 samples each: grouping read each sample's owner once
    // per process (40 x 1200 reads) on every refresh.
    let ownerReads = 0
    const processes = Array.from({ length: 40 }, (_, index) =>
      process(`p-${index}`, { pid: 5000 + index })
    )
    const metrics = processes.flatMap((record) =>
      Array.from({ length: 30 }, (_, sample) => {
        const point = metric(record.id, sample * 2000, 100 * MiB + sample)
        return Object.defineProperty({ ...point }, 'processRecordId', {
          enumerable: true,
          get: () => {
            ownerReads += 1
            return record.id
          },
        })
      })
    )
    const groups = serverGroups({
      snapshot: snapshot({ processes, metrics }),
      worktrees: [],
      alerts: FALLBACK_PREFERENCES.alerts,
    })
    expect(groups.flatMap((group) => group.rows)).toHaveLength(40)
    expect(groups[0]!.rows.every((row) => row.history.length === 30)).toBe(true)
    expect(ownerReads).toBeLessThanOrEqual(metrics.length * 3)
  })
})

describe('ADEA memory by part', () => {
  const MB = 1_000_000
  const machine = {
    adeaResidentBytes: String(1500 * MB),
    adeaAppBytes: String(900 * MB),
    adeaMemoryMeasure: 'footprint' as const,
    adeaComponents: [
      { component: 'app' as const, processCount: 1, bytes: String(300 * MB) },
      { component: 'window' as const, processCount: 3, bytes: String(420 * MB) },
      { component: 'browser' as const, processCount: 0, bytes: '0' },
      { component: 'terminal_core' as const, processCount: 1, bytes: String(80 * MB) },
      { component: 'helpers' as const, processCount: 2, bytes: String(100 * MB) },
      { component: 'terminals' as const, processCount: 2, bytes: String(200 * MB) },
      { component: 'agents' as const, processCount: 1, bytes: String(400 * MB) },
      { component: 'launches' as const, processCount: 1, bytes: '0' },
    ],
  }

  test('the headline is the app total, with what ADEA runs beside it', () => {
    const memory = adeaMemory(machine)
    expect(memory.appBytes).toBe(900 * MB)
    expect(memory.runsBytes).toBe(600 * MB)
    expect(memory.note).toBeUndefined()
  })

  test('app parts come first, then what ADEA runs, in display order, empty ones hidden', () => {
    const memory = adeaMemory(machine)
    expect(memory.app.map((row) => [row.label, row.count, row.bytes])).toEqual([
      ['ADEA app', '1 process', 300 * MB],
      ['Window', '3 processes', 420 * MB],
      ['Herdr Core', '1 process', 80 * MB],
      ['Other helpers', '2 processes', 100 * MB],
    ])
    expect(memory.runs.map((row) => row.label)).toEqual(['Agents', 'Terminal programs'])
  })

  test('Terminal programs says how many terminals other workspaces keep running', () => {
    const terminals = (summary: typeof machine) =>
      adeaMemory(summary).runs.find((row) => row.component === 'terminals')?.count
    expect(terminals(machine)).toBe('2 processes')
    expect(terminals({ ...machine, otherWorkspaceTerminals: 1 })).toBe(
      '2 processes · 1 terminal in other workspaces'
    )
    expect(terminals({ ...machine, otherWorkspaceTerminals: 5 })).toBe(
      '2 processes · 5 terminals in other workspaces'
    )
  })

  test('resident or mixed measures say they include shared memory', () => {
    expect(adeaMemory({ ...machine, adeaMemoryMeasure: 'mixed' }).note).toBe(
      'Includes shared memory'
    )
    expect(adeaMemory({ ...machine, adeaMemoryMeasure: 'resident' }).note).toBe(
      'Includes shared memory'
    )
  })

  test('a host without the split keeps the one total and shows no rows', () => {
    const memory = adeaMemory({ adeaResidentBytes: String(1500 * MB) })
    expect(memory).toEqual({ app: [], runs: [] })
    expect(adeaMemory(undefined)).toEqual({ app: [], runs: [] })
  })
})
