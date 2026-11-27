import { afterEach, describe, expect, test } from 'bun:test'

import { startRendererStorageCarryOver } from '../src/lib/desktop-bridge'

type Listener = () => void

function fakeWindow(answer: (args: Record<string, unknown> | undefined) => unknown) {
  const values = new Map([
    ['rail', 'wide'],
    ['sound', '1'],
  ])
  const listeners = new Map<string, Listener>()
  const documentListeners = new Map<string, Listener>()
  const calls: Array<Record<string, unknown> | undefined> = []
  const target = {
    localStorage: {
      get length() {
        return values.size
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
    },
    location: { origin: 'http://127.0.0.1:4789' },
    addEventListener: (event: string, listener: Listener) => void listeners.set(event, listener),
    removeEventListener: (event: string) => void listeners.delete(event),
    document: {
      addEventListener: (event: string, listener: Listener) =>
        void documentListeners.set(event, listener),
      removeEventListener: (event: string) => void documentListeners.delete(event),
    },
    __adeaDesktop: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        expect(command).toBe('renderer_storage_snapshot')
        calls.push(args)
        return answer(args)
      },
      listen: async () => () => {},
    },
  }
  return { target, calls, listeners, documentListeners }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const originalWindow = globalThis.window

afterEach(() => {
  globalThis.window = originalWindow
})

describe('renderer storage carry-over', () => {
  test('a CEF shell gets the whole store now and again when the window hides', async () => {
    const fake = fakeWindow(() => ({ wanted: true }))
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    expect(fake.calls).toEqual([
      { origin: 'http://127.0.0.1:4789', entries: { rail: 'wide', sound: '1' } },
    ])
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls).toHaveLength(2)
  })

  test('a shell that does not want snapshots, or cannot answer, gets one call only', async () => {
    for (const answer of [() => ({ wanted: false }), () => Promise.reject(new Error('unknown'))]) {
      const fake = fakeWindow(answer)
      globalThis.window = fake.target as unknown as Window & typeof globalThis
      startRendererStorageCarryOver(fake.target as unknown as Window)
      await settle()
      expect(fake.calls).toHaveLength(1)
      expect(fake.listeners.size).toBe(0)
      expect(fake.documentListeners.size).toBe(0)
    }
  })
})
