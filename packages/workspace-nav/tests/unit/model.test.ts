import { describe, expect, test } from 'bun:test'

import {
  activeWorkspace,
  emptyWorkspaceHint,
  groupTree,
  navTimeAgo,
  projectCollapsedSummary,
  projectSummary,
  leafNeedsYou,
  reuseGrouping,
  leafGroups,
  sortProjectLeaves,
  zonedDateFormat,
  type NavLeaf,
  type NavProject,
  type NavWorkspace,
} from '../../src/model'

const at = (minute: number) => `2026-10-05T10:${String(minute).padStart(2, '0')}:00.000Z`

function leaf(partial: Partial<NavLeaf> & Pick<NavLeaf, 'id'>): NavLeaf {
  return {
    kind: 'worktree',
    projectId: 'adea',
    status: 'idle',
    lastActivityAt: at(0),
    ...partial,
  }
}

function project(partial: Partial<NavProject> & Pick<NavProject, 'id'>): NavProject {
  return { name: partial.id, source: 'local_repo', sortOrder: 0, leaves: [], ...partial }
}

describe('sortProjectLeaves', () => {
  test('keeps the checkout first and breaks activity ties by id', () => {
    const sorted = sortProjectLeaves([
      leaf({ id: 'b', lastActivityAt: at(3) }),
      leaf({ id: 'a', lastActivityAt: at(3) }),
      leaf({ id: 'c', kind: 'checkout', lastActivityAt: at(0) }),
    ])
    expect(sorted.map((entry) => entry.id)).toEqual(['c', 'a', 'b'])
  })

  test('lists pinned leaves after the checkout and before more recent ones', () => {
    const sorted = sortProjectLeaves([
      leaf({ id: 'recent', lastActivityAt: at(9) }),
      leaf({ id: 'pinned', lastActivityAt: at(1), pinned: true }),
      leaf({ id: 'main', kind: 'checkout', lastActivityAt: at(0) }),
    ])
    expect(sorted.map((entry) => entry.id)).toEqual(['main', 'pinned', 'recent'])
  })

  test('lists leaves with a group after the rest, each group together', () => {
    const sorted = sortProjectLeaves([
      leaf({ id: 'box', lastActivityAt: at(9), group: 'Sandboxes' }),
      leaf({ id: 'tree', lastActivityAt: at(1) }),
      leaf({ id: 'main', kind: 'checkout', lastActivityAt: at(0) }),
      leaf({ id: 'box-2', lastActivityAt: at(2), group: 'Sandboxes' }),
    ])
    expect(sorted.map((entry) => entry.id)).toEqual(['main', 'tree', 'box', 'box-2'])
    expect(
      leafGroups(sorted).map(({ label, leaves }) => [label, leaves.map(({ id }) => id)])
    ).toEqual([['Sandboxes', ['box', 'box-2']]])
  })
})

describe('summaries', () => {
  const adea = project({
    id: 'adea',
    leaves: [
      leaf({ id: '1', status: 'needs_you' }),
      leaf({ id: '2', status: 'running' }),
      leaf({ id: '3', status: 'running' }),
      leaf({ id: '4', status: 'in_review' }),
      leaf({ id: '5', status: 'idle' }),
    ],
  })

  test('projectSummary counts each status', () => {
    expect(projectSummary(adea)).toEqual({
      total: 5,
      needsYou: 1,
      running: 2,
      inReview: 1,
      idle: 1,
    })
  })

  test('the collapsed summary names the most urgent count only', () => {
    expect(projectCollapsedSummary(adea)).toBe('1 needs you')
    const running = project({ id: 'r', leaves: [leaf({ id: 'x', status: 'running' })] })
    expect(projectCollapsedSummary(running)).toBe('1 running')
    const idle = project({ id: 'i', leaves: [leaf({ id: 'y' })] })
    expect(projectCollapsedSummary(idle)).toBeUndefined()
  })

  test('a leaf with two working agents counts two running, not one', () => {
    const two = project({
      id: 'two',
      leaves: [leaf({ id: 'session', status: 'running', runningCount: 2 })],
    })
    expect(projectSummary(two).running).toBe(2)
    expect(projectCollapsedSummary(two)).toBe('2 running')
  })

  // Dec 11: the sidebar said "1 needs you" while no tab showed a dot; a wait the person has seen
  // (focused its pane) shows no dot on its tab, so it is not counted either.
  test('a seen wait keeps its status but is neither dotted nor counted', () => {
    const seen = leaf({ id: 's', status: 'needs_you', needsYouSeen: true })
    expect(leafNeedsYou(seen)).toBe(false)
    expect(leafNeedsYou(leaf({ id: 'w', status: 'needs_you' }))).toBe(true)
    const quiet = project({ id: 'q', leaves: [seen] })
    expect(projectSummary(quiet).needsYou).toBe(0)
    expect(projectCollapsedSummary(quiet)).toBeUndefined()
  })
})

describe('groupTree', () => {
  const projects: NavProject[] = [
    project({
      id: 'ui',
      name: 'adea-ui',
      sortOrder: 2,
      leaves: [
        leaf({ id: 'ui-wt', projectId: 'ui', status: 'idle', lastActivityAt: at(7) }),
        leaf({
          id: 'ui-co',
          projectId: 'ui',
          kind: 'checkout',
          status: 'running',
          lastActivityAt: at(1),
        }),
      ],
    }),
    project({
      id: 'adea',
      name: 'adea',
      sortOrder: 1,
      leaves: [
        leaf({ id: 'a-co', kind: 'checkout', status: 'idle', lastActivityAt: at(0) }),
        leaf({ id: 'a-run', status: 'running', lastActivityAt: at(5) }),
        leaf({ id: 'a-need', status: 'needs_you', lastActivityAt: at(3) }),
        leaf({ id: 'a-pr', status: 'in_review', lastActivityAt: at(9) }),
      ],
    }),
    project({ id: 'brand', name: 'Brand and launch', source: 'none', sortOrder: 3 }),
  ]

  test('project mode orders projects by sortOrder and leaves checkout first then recent', () => {
    const grouping = groupTree(projects, 'project')
    if (grouping.mode !== 'project') throw new Error('expected project grouping')
    expect(grouping.projects.map((entry) => entry.project.id)).toEqual(['adea', 'ui', 'brand'])
    expect(grouping.projects[0]?.leaves.map((entry) => entry.id)).toEqual([
      'a-co',
      'a-pr',
      'a-run',
      'a-need',
    ])
    expect(grouping.projects[1]?.leaves.map((entry) => entry.id)).toEqual(['ui-co', 'ui-wt'])
    expect(grouping.projects[2]?.leaves).toEqual([])
  })

  test('status mode buckets in precedence order with project names and no empty groups', () => {
    const grouping = groupTree(projects, 'status')
    if (grouping.mode !== 'status') throw new Error('expected status grouping')
    expect(grouping.groups.map((group) => [group.label, group.items.length])).toEqual([
      ['Needs you', 1],
      ['Running', 2],
      ['In review', 1],
      ['Idle', 2],
    ])
    expect(grouping.groups[1]?.items.map((entry) => [entry.leaf.id, entry.projectName])).toEqual([
      ['a-run', 'adea'],
      ['ui-co', 'adea-ui'],
    ])
    const onlyIdle = groupTree([project({ id: 'x', leaves: [leaf({ id: 'z' })] })], 'status')
    if (onlyIdle.mode !== 'status') throw new Error('expected status grouping')
    expect(onlyIdle.groups.map((group) => group.status)).toEqual(['idle'])
  })

  test('recent mode is one flat list, most recent first', () => {
    const grouping = groupTree(projects, 'recent')
    if (grouping.mode !== 'recent') throw new Error('expected recent grouping')
    expect(grouping.items.map((entry) => entry.leaf.id)).toEqual([
      'a-pr',
      'ui-wt',
      'a-run',
      'a-need',
      'ui-co',
      'a-co',
    ])
    expect(grouping.items[1]?.projectName).toBe('adea-ui')
  })
})

const workspace = (id: string, sortOrder: number): NavWorkspace => ({
  id,
  name: id,
  logo: { kind: 'monogram' },
  accent: null,
  sortOrder,
})

describe('workspaces', () => {
  test('resolve the active workspace', () => {
    const workspaces = [workspace('b', 2), workspace('a', 1)]
    expect(activeWorkspace({ activeWorkspaceId: 'b', workspaces })?.id).toBe('b')
    expect(activeWorkspace({ activeWorkspaceId: 'z', workspaces })).toBeUndefined()
  })
})

describe('navTimeAgo', () => {
  const now = Date.parse('2026-10-05T12:00:00.000Z')
  const ago = (ms: number) => navTimeAgo(new Date(now - ms).toISOString(), now)
  const minute = 60_000

  test('compact text with words for assistive technology', () => {
    expect(ago(20_000)).toEqual({ text: 'now', label: 'Active just now' })
    expect(ago(minute)).toEqual({ text: '1m', label: 'Active 1 minute ago' })
    expect(ago(4 * minute)).toEqual({ text: '4m', label: 'Active 4 minutes ago' })
    expect(ago(90 * minute)).toEqual({ text: '1h', label: 'Active 1 hour ago' })
    expect(ago(3 * 24 * 60 * minute)).toEqual({ text: '3d', label: 'Active 3 days ago' })
    expect(ago(15 * 24 * 60 * minute)).toEqual({ text: '2w', label: 'Active 2 weeks ago' })
    expect(ago(60 * 24 * 60 * minute)?.text).toBe('Aug 6')
  })

  test('stale sidebar rows follow a timezone change without reloading', () => {
    const model = new URL('../../src/model.ts', import.meta.url).href
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        '--conditions=development',
        '-e',
        `import { navTimeAgo } from ${JSON.stringify(model)}
        const date = '2026-08-01T00:02:00Z'
        const now = Date.parse('2026-10-05T12:00:00Z')
        const before = navTimeAgo(date, now)
        process.env.TZ = 'America/Puerto_Rico'
        console.log(JSON.stringify([before, navTimeAgo(date, now)]))`,
      ],
      env: { ...process.env, TZ: 'UTC' },
    })
    expect(child.exitCode).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual([
      { text: 'Aug 1', label: 'Active Aug 1' },
      { text: 'Jul 31', label: 'Active Jul 31' },
    ])
  })

  test('future times read as now; unreadable times show nothing', () => {
    expect(ago(-5 * minute)?.text).toBe('now')
    expect(navTimeAgo('not a date', now)).toBeUndefined()
  })
})

describe('emptyWorkspaceHint', () => {
  test('explains how to start, offering the add button only when it is wired', () => {
    expect(emptyWorkspaceHint('Project', true)).toBe(
      'No projects yet. Use the add button above to start one.'
    )
    expect(emptyWorkspaceHint('Room', true)).toBe(
      'No rooms yet. Use the add button above to start one.'
    )
    expect(emptyWorkspaceHint('Project', false)).toBe('No projects yet.')
  })
})

describe('grouping identity', () => {
  const a = project({
    id: 'a',
    sortOrder: 0,
    leaves: [leaf({ id: 'a1' }), leaf({ id: 'a2', status: 'running' })],
  })
  const b = project({ id: 'b', sortOrder: 1, leaves: [leaf({ id: 'b1', status: 'needs_you' })] })

  test('an unchanged project keeps its group wrapper when another project changes', () => {
    const first = groupTree([a, b], 'project')
    const changedB = project({
      id: 'b',
      sortOrder: 1,
      leaves: [leaf({ id: 'b1', status: 'idle' })],
    })
    const second = groupTree([a, changedB], 'project')
    if (first.mode !== 'project' || second.mode !== 'project') throw new Error('mode')
    expect(second.projects[0]).toBe(first.projects[0])
    expect(second.projects[1]).not.toBe(first.projects[1])
  })

  test('leaf entries keep identity across runs and follow a project rename', () => {
    const first = groupTree([a, b], 'recent')
    const second = groupTree([a, b], 'recent')
    if (first.mode !== 'recent' || second.mode !== 'recent') throw new Error('mode')
    expect(second.items[0]).toBe(first.items[0])
    const renamed = groupTree([{ ...a, name: 'renamed' }, b], 'recent')
    if (renamed.mode !== 'recent') throw new Error('mode')
    const entry = renamed.items.find((item) => item.leaf.id === 'a1')
    expect(entry?.projectName).toBe('renamed')
  })

  test('reuseGrouping returns the previous grouping or group when nothing changed', () => {
    const first = groupTree([a, b], 'status')
    expect(reuseGrouping(first, groupTree([a, b], 'status'))).toBe(first)
    const changedB = project({
      id: 'b',
      sortOrder: 1,
      leaves: [leaf({ id: 'b1', status: 'idle' })],
    })
    const next = reuseGrouping(first, groupTree([a, changedB], 'status'))
    if (first.mode !== 'status' || next.mode !== 'status') throw new Error('mode')
    expect(next).not.toBe(first)
    const running = (grouping: typeof next) =>
      grouping.groups.find((group) => group.status === 'running')
    expect(running(next)).toBe(running(first))
    expect(reuseGrouping(first, groupTree([a, b], 'project')).mode).toBe('project')
  })
})

describe('recent sorts', () => {
  test('read each leaf time once per sort, and keep the most recent first with id ties', () => {
    const leaves = Array.from({ length: 500 }, (_, index) =>
      leaf({
        id: `leaf-${String(index).padStart(3, '0')}`,
        status: index % 2 ? 'idle' : 'running',
        lastActivityAt: new Date(
          Date.UTC(2026, 9, 5) + ((index * 7919) % 500) * 60_000
        ).toISOString(),
      })
    )
    const sample = [project({ id: 'adea', leaves })]
    const realParse = Date.parse
    let parses = 0
    Date.parse = (value: string) => {
      parses++
      return realParse(value)
    }
    let recent: ReturnType<typeof groupTree>
    let status: ReturnType<typeof groupTree>
    try {
      recent = groupTree(sample, 'recent')
      const recentParses = parses
      parses = 0
      status = groupTree(sample, 'status')
      expect(recentParses).toBeLessThanOrEqual(leaves.length)
      expect(parses).toBeLessThanOrEqual(leaves.length)
    } finally {
      Date.parse = realParse
    }
    const expected = leaves
      .map((item) => ({ id: item.id, time: realParse(item.lastActivityAt) }))
      .toSorted((left, right) => right.time - left.time || left.id.localeCompare(right.id))
      .map((item) => item.id)
    if (recent!.mode !== 'recent') throw new Error('expected recent grouping')
    expect(recent!.items.map((entry) => entry.leaf.id)).toEqual(expected)
    if (status!.mode !== 'status') throw new Error('expected status grouping')
    const running = status!.groups.find((group) => group.status === 'running')!
    expect(running.items.map((entry) => entry.leaf.id)).toEqual(
      expected.filter((id) => leaves.find((item) => item.id === id)!.status === 'running')
    )
  })
})

describe('zonedDateFormat', () => {
  test('formats in the zone the machine has now, and follows a change on the next task', async () => {
    const instant = new Date('2026-01-01T00:00:00Z')
    const options = { hour: 'numeric', minute: '2-digit' } as const
    const realZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    const inZone = (timeZone: string) =>
      new Intl.DateTimeFormat('en-US', { ...options, timeZone }).format(instant)
    expect(zonedDateFormat('test-clock', 'en-US', options).format(instant)).toBe(inZone(realZone))
    // Within one task a formatter is reused rather than rebuilt for each row.
    expect(zonedDateFormat('test-clock', 'en-US', options)).toBe(
      zonedDateFormat('test-clock', 'en-US', options)
    )
    const original = Intl.DateTimeFormat.prototype.resolvedOptions
    Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
      return { ...original.call(this), timeZone: 'Pacific/Auckland' }
    }
    try {
      // A zone change reaches the page between tasks, so the next task reads the zone again.
      await Promise.resolve()
      expect(zonedDateFormat('test-clock', 'en-US', options).format(instant)).toBe(
        inZone('Pacific/Auckland')
      )
    } finally {
      Intl.DateTimeFormat.prototype.resolvedOptions = original
    }
  })
})
