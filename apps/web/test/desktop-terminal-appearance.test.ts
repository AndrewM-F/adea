import { expect, test } from 'bun:test'
import { rootTerminalScheme, watchTerminalAppearance } from '../src/lib/desktop-terminal-appearance'

/** A document root whose terminal background and colour scheme the test sets. */
function fakeRoot(initial: { background: string; colorScheme?: string }) {
  const state = { ...initial }
  let notify: (() => void) | undefined
  const frames: (() => void)[] = []
  const view = {
    getComputedStyle: () => ({
      getPropertyValue: (name: string) =>
        name === '--terminal-background' ? state.background : '',
    }),
    MutationObserver: class {
      constructor(callback: () => void) {
        notify = callback
      }
      observe() {}
      disconnect() {
        notify = undefined
      }
    },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => undefined,
  }
  const root = {
    ownerDocument: { defaultView: view },
    style: {
      get colorScheme() {
        return state.colorScheme ?? ''
      },
    },
  } as unknown as HTMLElement
  return {
    root,
    set(next: Partial<typeof state>) {
      Object.assign(state, next)
      notify?.()
      for (const frame of frames.splice(0)) frame()
    },
  }
}

test('the terminal background decides, then the colour scheme the theme declared', () => {
  expect(rootTerminalScheme(fakeRoot({ background: '#002b36' }).root)).toBe('dark')
  expect(rootTerminalScheme(fakeRoot({ background: '#fdf6e3' }).root)).toBe('light')
  expect(rootTerminalScheme(fakeRoot({ background: '', colorScheme: 'light' }).root)).toBe('light')
  expect(rootTerminalScheme(fakeRoot({ background: '' }).root)).toBeUndefined()
})

test('the shell hears the scheme at start and after each switch', async () => {
  const fake = fakeRoot({ background: '#1e1e2e' })
  const reported: string[] = []
  const stop = watchTerminalAppearance(fake.root, (scheme) => reported.push(scheme))
  fake.set({ background: '#eff1f5' })
  stop()
  fake.set({ background: '#000000' })
  await Promise.resolve()
  expect(reported).toEqual(['dark', 'light'])
})

test('the shell hears the colours programs in a terminal are told, and a change between two dark themes', async () => {
  const fake = fakeRoot({ background: 'oklch(100% 0 0)' })
  const reported: unknown[] = []
  const stop = watchTerminalAppearance(fake.root, (scheme, colors) =>
    reported.push([scheme, colors])
  )
  fake.set({ background: '#1e1e2e' })
  fake.set({ background: '#181825' })
  fake.set({ background: '#181825' })
  stop()
  await Promise.resolve()
  expect(reported).toEqual([
    ['light', { background: '#ffffff' }],
    ['dark', { background: '#1e1e2e' }],
    ['dark', { background: '#181825' }],
  ])
})
