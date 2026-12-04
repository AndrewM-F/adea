// Dec 4 feedback: clicking between session tabs felt sluggish. A picked tab shows selected in the
// same frame and the switch runs after that paint; terminal panes left by a session switch are kept
// alive, so going back shows the same terminal instead of building and re-attaching a new one. The
// DOM is registered before the components load because Solid's browser build decides what it is
// when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Show, createRoot, createSignal, flush, onCleanup } = await import('solid-js')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')
const { createKeptPanes } = await import('../src/terminal/kept-panes')

afterAll(() => GlobalRegistrator.unregister())

const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(), 5)))

test('a picked tab shows selected at once and reaches the host after the paint', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const [active, setActive] = createSignal('a')
  const picks: string[] = []
  const dispose = render(
    () => (
      <DevSessionTabs
        projectName="Project"
        tabs={[
          { id: 'a', label: 'One', status: 'idle' },
          { id: 'b', label: 'Two', status: 'idle' },
        ]}
        activeId={active()}
        onSelect={(id) => {
          picks.push(id)
          setActive(id)
        }}
        onClose={() => undefined}
      />
    ),
    host
  )
  flush()
  const two = host.querySelector<HTMLElement>('[data-dev-session-tab="b"]')!
  two.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  two.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  two.click()
  flush()
  expect(two.getAttribute('aria-selected')).toBe('true')
  // The host has not heard of it yet: its work waits for the frame the selection painted in.
  expect(picks).toEqual([])
  await frame()
  flush()
  expect(picks).toEqual(['b'])
  expect(two.getAttribute('aria-selected')).toBe('true')
  dispose()
  host.remove()
})

test('a pane left by a session switch is kept and comes back as the same nodes', () => {
  createRoot((disposeRoot) => {
    const [session, setSession] = createSignal('s1')
    let made = 0
    let disposed = 0
    const kept = createKeptPanes({ selectedSession: session, max: 1 })
    const pane = (sessionId: string) =>
      kept.take(`${sessionId}:leaf`, sessionId, () => {
        made += 1
        onCleanup(() => (disposed += 1))
        const element = document.createElement('div')
        element.dataset.session = sessionId
        return element
      })
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <Show when={session()} keyed>
          {(id) => pane(id)}
        </Show>
      ),
      host
    )
    flush()
    const first = host.firstElementChild
    expect(made).toBe(1)

    setSession('s2')
    flush()
    expect(made).toBe(2)
    expect(kept.keptCount()).toBe(1)
    expect(disposed).toBe(0)

    setSession('s1')
    flush()
    // The same element, not a new pane.
    expect(made).toBe(2)
    expect(host.firstElementChild).toBe(first)

    // Past the bound the oldest kept pane goes.
    setSession('s3')
    flush()
    expect(kept.keptCount()).toBe(1)
    expect(disposed).toBe(1)

    // A session no longer listed loses its kept panes.
    kept.retain(new Set(['s3']))
    expect(kept.keptCount()).toBe(0)
    expect(disposed).toBe(2)
    dispose()
    disposeRoot()
  })
})

test('a pane that goes without a session switch is disposed, not kept', () => {
  createRoot((disposeRoot) => {
    const [shown, setShown] = createSignal(true)
    let disposed = 0
    const kept = createKeptPanes({ selectedSession: () => 's1' })
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <Show when={shown()}>
          {kept.take('s1:leaf', 's1', () => {
            onCleanup(() => (disposed += 1))
            return document.createElement('div')
          })}
        </Show>
      ),
      host
    )
    flush()
    setShown(false)
    flush()
    expect(disposed).toBe(1)
    expect(kept.keptCount()).toBe(0)
    dispose()
    disposeRoot()
  })
})
