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
type Group = import('../src/resources/resources-view-model').ServerGroup

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const MiB = 1024 * 1024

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
