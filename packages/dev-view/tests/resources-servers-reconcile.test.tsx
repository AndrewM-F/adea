// The Resources sheet polls every couple of seconds. Its Servers tab draws the groups through a
// store reconciled by id, so a poll that only moved numbers updates those cells in place: the
// rows (and focus, hover and the reader's place on them) stay. The DOM is registered before the
// components load because Solid's browser build decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createStore, reconcile } = await import('solid-js/store')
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
          record: { protection: 'none' },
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
    const [drawn, setDrawn] = createStore<{ groups: Group[] }>({ groups: [] })
    setDrawn('groups', reconcile(structuredClone(groupsWith(10 * MiB)), { key: 'id' }))
    const dispose = render(
      () => (
        <ServersTab
          groups={drawn.groups}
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
    const before = container.querySelector('li')
    expect(container.textContent).toContain('10 MB')
    setDrawn('groups', reconcile(structuredClone(groupsWith(20 * MiB)), { key: 'id' }))
    expect(container.querySelector('li')).toBe(before)
    expect(container.textContent).toContain('20 MB')
    dispose()
  })
})
