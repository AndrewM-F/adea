import { expect, test } from 'bun:test'

test('a window made wide again gets back the sidebar it had before it was narrowed', async () => {
  let width = 80
  const queries: { matches: () => boolean; listener: (event: { matches: boolean }) => void }[] = []
  const matcher = (query: string) => {
    const [, bound, rem] = /^\((min|max)-width: (\d+)rem\)$/.exec(query)!
    return () => (bound === 'min' ? width >= Number(rem) : width <= Number(rem))
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      matchMedia: (query: string) => {
        const matches = matcher(query)
        return {
          get matches() {
            return matches()
          },
          addEventListener: (_type: string, listener: (typeof queries)[number]['listener']) =>
            queries.push({ matches, listener }),
        }
      },
    },
  })
  try {
    const { workspaceStore } = await import(`../src/index.ts?viewport`)
    const open = () => workspaceStore.snapshot().mobileSidebarOpen
    const resize = (next: number) => {
      const before = queries.map(({ matches }) => matches())
      const wasSheet = width <= 48
      width = next
      for (const [index, { matches, listener }] of queries.entries())
        if (matches() !== before[index]) listener({ matches: matches() })
      // The sidebar closes the sheet a narrowed window would open.
      if (!wasSheet && width <= 48) workspaceStore.getState().setMobileSidebarOpen(false)
    }
    resize(20)
    expect(open()).toBe(false)
    // At exactly 48rem the sidebar is still a sheet, which must not open over the page.
    resize(48)
    expect(open()).toBe(false)
    resize(80)
    expect(open()).toBe(true)
    // One the person had closed stays closed.
    workspaceStore.getState().setMobileSidebarOpen(false)
    resize(20)
    resize(80)
    expect(open()).toBe(false)
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
