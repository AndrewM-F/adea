// The Resources sheet polls every couple of seconds. Its Servers tab draws the groups through a
// projection reconciled by id, so a poll that only moved numbers updates those cells in place: the
// rows (and focus, hover and the reader's place on them) stay. The DOM is registered before the
// components load because Solid's browser build decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createProjection, createRoot, createSignal, flush } = await import('solid-js')
const { TrendChart } = await import('../src/resources/resources-charts')
const { ServersTab } = await import('../src/resources/resources-servers')
const { copyServerGroupsForProjection, FALLBACK_PREFERENCES, serverGroups } =
  await import('../src/resources/resources-view-model')
type Group = import('../src/resources/resources-view-model').ServerGroup

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const MiB = 1024 * 1024

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value)) deepFreeze(nested)
  }
  return value
}

function groupsWith(residentBytes: number): Group[] {
  return [
    {
      id: 'worktree:wt-1',
      kind: 'worktree',
      title: 'Worktree',
      subtitle: 'wt-1',
      rows: [
        {
          kind: 'foreign',
          id: 'pid:1',
          record: { protection: 'none', attribution: { kind: 'unknown' } },
          title: 'node server',
          detail: 'node',
          ports: [3000],
          residentBytes,
          history: [],
          leak: { kind: 'normal' },
          stoppable: false,
        },
      ],
    } as unknown as Group,
  ]
}

describe('Servers tab reconcile', () => {
  test('a poll that moves a number keeps the row element and updates the cell', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    // The pane's shape: each poll hands a fresh copy, and the projection keys it by id.
    const [groups, setGroups] = createSignal(structuredClone(groupsWith(10 * MiB)))
    const drawn = createRoot(() =>
      createProjection<Group[]>(() => structuredClone(groups()), [], { key: 'id' })
    )
    const dispose = render(
      () => (
        <ServersTab
          groups={drawn}
          actions={{
            busy: false,
            onDetails: () => undefined,
            onStop: () => undefined,
            onRestart: () => undefined,
          }}
        />
      ),
      container
    )
    flush()
    const before = container.querySelector('li')
    expect(container.textContent).toContain('10 MB')
    setGroups(structuredClone(groupsWith(20 * MiB)))
    flush()
    expect(container.querySelector('li')).toBe(before)
    expect(container.textContent).toContain('20 MB')
    dispose()
  })

  test('a shallow projection copy keeps frozen model history shared while cells update in place', () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const record = {
      id: 'p-1',
      scope,
      worktreeId: 'wt-1',
      ownerKind: 'server' as const,
      ownerId: 'p-1',
      pid: 4321,
      startIdentity: 'Tue Oct  6 09:00:00 2026',
      executableIdentity: '/bin/node',
      generation: 1,
      state: 'running' as const,
    }
    const modelGroups = (residentBytes: number): Group[] => {
      const baseAt = Date.parse('2026-10-06T09:00:00.000Z')
      const metrics = Array.from({ length: 720 }, (_, index) => ({
        ownerId: 'p-1',
        processRecordId: 'p-1',
        generation: 1,
        residentBytes: String(residentBytes),
        ...(index > 0 ? { cpuPercent: index % 10 } : {}),
        observedAt: new Date(baseAt + index * 2000).toISOString(),
        confidence: 'measured' as const,
      }))
      return serverGroups({
        snapshot: {
          processes: [record],
          ports: [],
          metrics,
          retainedData: [],
          observedAt: new Date(baseAt + 720 * 2000).toISOString(),
        },
        worktrees: [
          {
            id: 'wt-1',
            scope,
            kind: 'managed',
            repoId: 'repo-1',
            projectId: 'project-1',
            canonicalRoot: '/code/wt-1',
            rootIdentity: { mtimeNs: '1', size: '1' },
            provenance: 'adea',
            branchRef: 'refs/heads/work',
            lifecycle: 'ready',
            bootstrap: 'completed',
            archived: false,
            generation: 1,
            version: 1,
          },
        ],
        alerts: FALLBACK_PREFERENCES.alerts,
      })
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const before = deepFreeze(modelGroups(10 * MiB))
    const copy = copyServerGroupsForProjection(before)
    expect(copy).not.toBe(before)
    expect(copy[0]).not.toBe(before[0])
    expect(copy[0]!.rows[0]).not.toBe(before[0]!.rows[0])
    expect(copy[0]!.rows[0]!.history).toBe(before[0]!.rows[0]!.history)
    const owned = before[0]!.rows[0]!
    if (owned.kind !== 'owned') throw new Error('expected an owned row')
    expect(copy[0]!.rows[0]!.kind === 'owned' && copy[0]!.rows[0]!.cpuPoints).toBe(owned.cpuPoints)
    const original = JSON.stringify(before)
    const [groups, setGroups] = createSignal(before)
    const drawn = createRoot(() =>
      createProjection<Group[]>(() => copyServerGroupsForProjection(groups()), [], { key: 'id' })
    )
    const dispose = render(
      () => (
        <ServersTab
          groups={drawn}
          actions={{
            busy: false,
            onDetails: () => undefined,
            onStop: () => undefined,
            onRestart: () => undefined,
          }}
        />
      ),
      container
    )
    flush()
    const beforeRow = container.querySelector('li')
    expect(container.textContent).toContain('10 MB')
    setGroups(deepFreeze(modelGroups(20 * MiB)))
    flush()
    expect(container.querySelector('li')).toBe(beforeRow)
    expect(container.textContent).toContain('20 MB')
    expect(JSON.stringify(before)).toBe(original)
    expect(before[0]!.rows[0]!.history).toBe(owned.history)
    dispose()
  })

  test('Show more keeps the focus on its button as the list opens and closes', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const [group] = groupsWith(MiB)
    const rows = Array.from({ length: 10 }, (_, index) => ({
      ...group!.rows[0]!,
      id: `pid:${index}`,
    }))
    const dispose = render(
      () => (
        <ServersTab
          groups={[{ ...group!, id: 'worktree:many', rows } as Group]}
          actions={{
            busy: false,
            onDetails: () => undefined,
            onStop: () => undefined,
            onRestart: () => undefined,
          }}
        />
      ),
      container
    )
    flush()
    const more = [...container.querySelectorAll('button')].at(-1)!
    expect(more.textContent).toBe('Show 2 more')
    more.focus()
    more.click()
    flush()
    expect(container.querySelectorAll('li')).toHaveLength(10)
    expect(document.activeElement?.textContent).toBe('Show less')
    ;(document.activeElement as HTMLElement).click()
    flush()
    expect(document.activeElement?.textContent).toBe('Show 2 more')
    dispose()
  })

  test('a history chart says in its name what the line shows', () => {
    const container = document.createElement('div')
    const dispose = render(
      () => (
        <TrendChart
          label="Memory history for web"
          format={(value) => `${value} MB`}
          now={600_000}
          threshold={50}
          thresholdLabel="Limit 50 MB"
          samples={[
            { at: 0, value: 20 },
            { at: 300_000, value: 45 },
            { at: 600_000, value: 30 },
          ]}
        />
      ),
      container
    )
    flush()
    expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      'Memory history for web: 20 MB 10 min ago, 30 MB now. lowest 20 MB, highest 45 MB. Limit 50 MB'
    )
    dispose()
  })
})
