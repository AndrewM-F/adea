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
  return { target, calls, listeners, documentListeners, values }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const originalWindow = globalThis.window

afterEach(() => {
  globalThis.window = originalWindow
})

describe('renderer storage carry-over', () => {
  test('a shell without deltas gets the whole store now, and again only once it changed', async () => {
    const fake = fakeWindow(() => ({ wanted: true }))
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    expect(fake.calls).toEqual([
      { origin: 'http://127.0.0.1:4789', entries: { rail: 'wide', sound: '1' } },
    ])
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls).toHaveLength(1)
    fake.values.set('rail', 'narrow')
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls.at(-1)).toEqual({
      origin: 'http://127.0.0.1:4789',
      entries: { rail: 'narrow', sound: '1' },
    })
    expect(fake.listeners.size).toBe(1)
  })

  test('a saved plugin catalog, too large for the shell to accept, is left out', async () => {
    const fake = fakeWindow(() => ({ wanted: true }))
    fake.values.set('adea:plugin-catalog-global:v2', 'x'.repeat(300_000))
    fake.values.set('adea:plugin-catalog-cache:v2', 'x'.repeat(300_000))
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    expect(fake.calls).toEqual([
      { origin: 'http://127.0.0.1:4789', entries: { rail: 'wide', sound: '1' } },
    ])
  })

  test('a shell that takes deltas gets only the changed keys on its last revision', async () => {
    let revision = 0
    const fake = fakeWindow(() => ({ wanted: true, revision: `r${++revision}`, delta: 1 }))
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    fake.values.set('rail', 'narrow')
    fake.values.delete('sound')
    fake.values.set('editor', 'wrap')
    fake.documentListeners.get('visibilitychange')?.()
    // Two change events before the send reads the store: one delta, the second finds no change.
    fake.values.set('editor', 'nowrap')
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls).toEqual([
      { origin: 'http://127.0.0.1:4789', entries: { rail: 'wide', sound: '1' } },
      {
        origin: 'http://127.0.0.1:4789',
        delta: {
          version: 1,
          baseRevision: 'r1',
          set: { rail: 'narrow', editor: 'nowrap' },
          remove: ['sound'],
        },
      },
    ])
    // Unchanged: nothing is sent.
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls).toHaveLength(2)
  })

  test('a delta the shell cannot apply is followed by the whole store', async () => {
    const answers = [
      { wanted: true, revision: 'r1', delta: 1 },
      { wanted: true, resync: true },
      { wanted: true, revision: 'r9', delta: 1 },
    ]
    const fake = fakeWindow(() => answers.shift())
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    fake.values.set('rail', 'narrow')
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls.slice(1)).toEqual([
      {
        origin: 'http://127.0.0.1:4789',
        delta: { version: 1, baseRevision: 'r1', set: { rail: 'narrow' }, remove: [] },
      },
      { origin: 'http://127.0.0.1:4789', entries: { rail: 'narrow', sound: '1' } },
    ])
    fake.values.set('sound', '0')
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls.at(-1)).toEqual({
      origin: 'http://127.0.0.1:4789',
      delta: { version: 1, baseRevision: 'r9', set: { sound: '0' }, remove: [] },
    })
  })

  test('a delta version or revision the renderer does not know keeps whole stores', async () => {
    const fake = fakeWindow(() => ({ wanted: true, revision: 'r1', delta: 2 }))
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    fake.values.set('rail', 'narrow')
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls.at(-1)).toEqual({
      origin: 'http://127.0.0.1:4789',
      entries: { rail: 'narrow', sound: '1' },
    })
  })

  test('a send refused later in the session is made again with the next change', async () => {
    let full = false
    const fake = fakeWindow(() => {
      if (full) throw new Error('ENOSPC')
      return { wanted: true, revision: 'r1', delta: 1 }
    })
    globalThis.window = fake.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(fake.target as unknown as Window)
    await settle()
    full = true
    fake.values.set('rail', 'narrow')
    fake.listeners.get('pagehide')?.()
    await settle()
    full = false
    fake.listeners.get('pagehide')?.()
    await settle()
    expect(fake.calls).toHaveLength(3)
    expect(fake.calls.at(-1)).toMatchObject({ delta: { set: { rail: 'narrow' } } })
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
