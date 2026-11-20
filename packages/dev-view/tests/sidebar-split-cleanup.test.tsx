// The split observes its own frame's size (and the divider's pointer and keys) from the frame's
// ref. Solid 2 forbids registering cleanup inside a ref callback: it threw there, which took the
// whole desktop window down to the root error page. The observer and listeners are still released
// when the split goes away. The DOM is registered before Solid loads because its browser build
// decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const observers: { observed: Element[]; disconnected: number }[] = []
globalThis.ResizeObserver = class {
  record = { observed: [] as Element[], disconnected: 0 }
  constructor() {
    observers.push(this.record)
  }
  observe(element: Element) {
    this.record.observed.push(element)
  }
  unobserve() {}
  disconnect() {
    this.record.disconnected += 1
  }
} as unknown as typeof ResizeObserver

const { render } = await import('@solidjs/web')
const { SidebarSplit } = await import('../src/sidebar/sidebar-split')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the split observes its frame and lets go of it when it unmounts', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SidebarSplit top={<p>Projects</p>} bottom={<p>Files</p>} bottomId="files" />,
    host
  )
  await Promise.resolve()
  const frame = host.querySelector('[data-split]')
  expect(frame).not.toBeNull()
  expect(observers).toHaveLength(1)
  expect(observers[0]!.observed).toEqual([frame!])
  expect(observers[0]!.disconnected).toBe(0)

  dispose()
  expect(observers[0]!.disconnected).toBe(1)
  host.remove()
})
