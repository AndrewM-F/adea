import { expect, test } from 'bun:test'

test('a window made wide again gets back the sidebar it had before it was narrowed', async () => {
  let wide = true
  const listeners: ((event: { matches: boolean }) => void)[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      matchMedia: () => ({
        get matches() {
          return wide
        },
        addEventListener: (_type: string, listener: (typeof listeners)[number]) =>
          listeners.push(listener),
      }),
    },
  })
  try {
    const { workspaceStore } = await import(`../src/index.ts?viewport`)
    const resize = (next: boolean) => {
      wide = next
      for (const listener of listeners) listener({ matches: next })
      // The sidebar closes the sheet a narrowed window would open.
      if (!next) workspaceStore.getState().setMobileSidebarOpen(false)
    }
    resize(false)
    expect(workspaceStore.snapshot().mobileSidebarOpen).toBe(false)
    resize(true)
    expect(workspaceStore.snapshot().mobileSidebarOpen).toBe(true)
    // One the person had closed stays closed.
    workspaceStore.getState().setMobileSidebarOpen(false)
    resize(false)
    resize(true)
    expect(workspaceStore.snapshot().mobileSidebarOpen).toBe(false)
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
