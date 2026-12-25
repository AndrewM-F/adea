// Split panes are regions a screen reader jumps between: each says which one it is.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { DevLayoutView } = await import('../src/layout/layout-view')

afterAll(() => GlobalRegistrator.unregister())

const leaf = (id: string, title?: string) => ({
  kind: 'leaf',
  id,
  pane: 'terminal',
  ...(title ? { title } : {}),
})
const split = (id: string, first: unknown, second: unknown) => ({
  kind: 'split',
  id,
  direction: 'row',
  ratio: 0.5,
  children: [first, second],
})

test('a pane is named for what it was called or the agent it runs', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <DevLayoutView
        state={
          {
            center: split('s1', leaf('a', 'Server logs'), split('s2', leaf('b'), leaf('c'))),
            focusedLeafId: 'a',
          } as never
        }
        unavailable={false}
        paneAgent={(pane) =>
          pane.id === 'b' ? ({ id: 'claude-code', name: 'Claude Code' } as never) : undefined
        }
        onClose={() => ''}
        onFocus={() => undefined}
        onResize={() => undefined}
        onMoveTo={() => undefined}
      />
    ),
    host
  )
  flush()
  const names = [...host.querySelectorAll('section[aria-label]')].map((pane) =>
    pane.getAttribute('aria-label')
  )
  expect(names).toEqual([
    'Server logs, terminal pane',
    'Claude Code, terminal pane',
    'terminal pane',
  ])
  dispose()
  host.remove()
})
