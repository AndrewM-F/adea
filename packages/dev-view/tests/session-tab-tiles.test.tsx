// Dec 4 feedback: a session tab shows a tile per terminal pane, the focused pane's in front and
// naming the tab; a session that needs the person puts a dot over the tiles instead of a warning
// glyph; one at work shows three dots where the close button sits. The DOM is registered before
// the components load because Solid's browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')

afterAll(() => GlobalRegistrator.unregister())

const mount = (view: () => unknown) => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(view as never, host)
  flush()
  return {
    host,
    done: () => {
      dispose()
      host.remove()
    },
  }
}

const panes = [
  { id: 'p1', name: 'Pi', agent: { id: 'pi', name: 'Pi' }, status: 'Idle' },
  {
    id: 'p2',
    name: 'Claude Code',
    agent: { id: 'claude-code', name: 'Claude Code' },
    status: 'Idle',
  },
  { id: 'p3', name: 'zsh', folder: '~/adea', status: 'Idle' },
  { id: 'p4', name: 'fish', status: 'Idle' },
]

test('a tab shows at most three pane tiles, the first pane in front', () => {
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[{ id: 'leaf-a', label: 'Pi', status: 'idle', panes }]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
    />
  ))
  const tab = host.querySelector('[data-dev-session-tab="leaf-a"]')!
  const tiles = [...tab.querySelectorAll('[data-slot="entity-icon-stack-tile"]')]
  expect(tiles).toHaveLength(3)
  // Drawn back to front: the last tile in the DOM is the one in front.
  expect(tiles.at(-1)!.querySelector('[data-harness-mark="pi"]')).not.toBeNull()
  expect(tab.querySelector('[data-dev-session-tab-label]')!.textContent).toBe('Pi')
  expect(tab.querySelector('[data-slot="entity-icon-stack-dot"]')).toBeNull()
  done()
})

test('needs you is a dot over the tiles, and work is dots in the close button spot', () => {
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[
        { id: 'leaf-a', label: 'Pi', status: 'needs_you', detail: 'a reply', panes },
        { id: 'leaf-b', label: 'zsh', status: 'running' },
      ]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
    />
  ))
  const waiting = host.querySelector('[data-dev-session-tab="leaf-a"]')!
  expect(waiting.querySelector('[data-slot="entity-icon-stack-dot"]')).not.toBeNull()
  expect(waiting.textContent).toContain('Needs you: a reply')
  const working = host.querySelector('[data-dev-session-tab-wrap][data-working]')!
  expect(working.querySelector('[data-dev-session-tab-working]')).not.toBeNull()
  expect(working.querySelector('[data-dev-session-tab-close="leaf-b"]')).not.toBeNull()
  // A session not shown yet still gets a tile.
  expect(working.querySelectorAll('[data-slot="entity-icon-stack-tile"]')).toHaveLength(1)
  done()
})

test('a wait the person has seen keeps its words but drops the dot', () => {
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[
        {
          id: 'leaf-a',
          label: 'Pi',
          status: 'needs_you',
          needsYouSeen: true,
          detail: 'a reply',
          panes,
        },
      ]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
    />
  ))
  const tab = host.querySelector('[data-dev-session-tab="leaf-a"]')!
  expect(tab.querySelector('[data-slot="entity-icon-stack-dot"]')).toBeNull()
  expect(tab.textContent).toContain('Needs you: a reply')
  done()
})
