// A view whose import failed (offline, or a file a deploy replaced) is loaded again: when it is
// opened again, and when the connection comes back while it is still showing. The DOM is registered
// before Solid loads because its browser build decides what it is when imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { defineApp, fullWidth } = await import('../../src/define')
const { createAppHost } = await import('../../src/host')
const { AppRegion } = await import('../../src/shell')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** An app whose main view cannot load until `connect` is called, and a way to open it. */
function offlineApp(id: string) {
  let connected = false
  let loads = 0
  const app = defineApp({
    id,
    name: 'Notes',
    description: 'Notes view',
    icon: () => null,
    surface: 'agent',
    layout: fullWidth,
    main: async () => {
      loads += 1
      if (!connected) throw new Error('Failed to fetch')
      return () => <p data-view="">Notes</p>
    },
  })
  const host = createAppHost({ app, active: () => true })
  const open = () => {
    const container = document.createElement('div')
    document.body.append(container)
    const dispose = render(() => <AppRegion app={app} host={host} />, container)
    disposers.push(dispose)
    return { container, dispose }
  }
  return { open, connect: () => (connected = true), loads: () => loads }
}

test('opening a view again after its import failed loads it again', async () => {
  const notes = offlineApp('retry-open')
  const first = notes.open()
  await settle()
  expect(first.container.textContent).toContain("Notes couldn't open")
  first.dispose()

  notes.connect()
  const second = notes.open()
  await settle()
  expect(second.container.querySelector('[data-view]')).not.toBeNull()
  expect(second.container.textContent).not.toContain("couldn't open")
  expect(notes.loads()).toBe(2)
})

test('a view that failed loads when the connection comes back, and only then', async () => {
  const notes = offlineApp('retry-online')
  const { container } = notes.open()
  await settle()
  expect(container.textContent).toContain("Notes couldn't open")

  notes.connect()
  window.dispatchEvent(new Event('online'))
  await settle()
  expect(container.querySelector('[data-view]')).not.toBeNull()

  window.dispatchEvent(new Event('online'))
  await settle()
  expect(notes.loads()).toBe(2)
})

test('Try again loads a view that failed', async () => {
  const notes = offlineApp('retry-button')
  const { container } = notes.open()
  await settle()
  expect(container.textContent).toContain("Notes couldn't open")
  notes.connect()
  container.querySelector('button')!.click()
  await settle()
  expect(container.querySelector('[data-view]')).not.toBeNull()
  expect(notes.loads()).toBe(2)
})
