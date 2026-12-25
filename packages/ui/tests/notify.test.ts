import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'

// Bun's module mocks last for the whole `bun test` process, so a later file in the lane sees this
// toast module. Keep every real export and method, record only what notify calls, and put the
// real module back once this file is done. The exports are copied before the mock goes in,
// because mocking patches the live module namespace in place.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }

const calls: { kind: string; title?: string; options?: Record<string, unknown>; id?: number }[] = []
let nextId = 0
const record =
  (kind: string) =>
  (title: string, options?: Record<string, unknown>): number => {
    const id = ++nextId
    calls.push({ kind, title, options, id })
    return id
  }

mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: record('error'),
    warning: record('warning'),
    success: record('success'),
    info: record('info'),
    dismiss: (id: number) => {
      calls.push({ kind: 'dismiss', id })
      return id
    },
  },
}))
afterAll(() => {
  void mock.module(TOAST_MODULE, () => realToastModule)
})

const { NOTIFY_ERROR_DURATION_MS, createNoticeToast, dismissNotice, notifyError, notifyInfo } =
  await import('../src/lib/notify')
const { createRoot, createSignal, flush } = await import('solid-js')

beforeEach(() => {
  calls.length = 0
})

describe('notify', () => {
  test('an error leaves on a timer unless it is kept', () => {
    notifyError('Could not open')
    expect(calls[0]).toMatchObject({
      kind: 'error',
      title: 'Could not open',
      options: { persistent: false, duration: NOTIFY_ERROR_DURATION_MS },
    })
    notifyError('Still offline', { persistent: true })
    expect(calls[1]!.options).toMatchObject({ persistent: true })
    expect(calls[1]!.options).not.toHaveProperty('duration')
  })

  test('a keyed toast replaces the one shown for the same key', () => {
    const first = notifyInfo('Session archived', { key: 'recovery' })
    notifyInfo('Session archived', { key: 'recovery' })
    expect(calls.map((call) => call.kind)).toEqual(['info', 'dismiss', 'info'])
    expect(calls[1]!.id).toBe(first)
    dismissNotice('recovery')
    expect(calls.at(-1)).toMatchObject({ kind: 'dismiss', id: calls[2]!.id })
    dismissNotice('recovery')
    expect(calls.filter((call) => call.kind === 'dismiss')).toHaveLength(2)
  })

  // Device run 2026-12-18: a chat's persistent "older runtime generation" toast stayed on screen
  // after the person switched to another session's tab.
  test('a persistent notice goes with the component that shows it; a passing one stays', () => {
    const [message] = createSignal<string | undefined>('Transcript is stale')
    const dispose = createRoot((disposeRoot) => {
      createNoticeToast(message, { key: 'session-a-stale', persistent: true })
      createNoticeToast(() => 'Saved', { key: 'session-a-saved', tone: 'success' })
      return disposeRoot
    })
    flush()
    const stale = calls.find((call) => call.title === 'Transcript is stale')!
    const saved = calls.find((call) => call.title === 'Saved')!
    dispose()
    expect(calls.filter((call) => call.kind === 'dismiss').map((call) => call.id)).toEqual([
      stale.id,
    ])
    expect(saved.id).toBeDefined()
  })

  // A group conversation draws one lead turn per agent asked, all under the workspace's one key.
  test('a notice with nothing to say leaves the toast another one shows for the same key', () => {
    const [first, setFirst] = createSignal<string | undefined>('Spending limit reached')
    const [second, setSecond] = createSignal<string | undefined>()
    const dispose = createRoot((disposeRoot) => {
      createNoticeToast(first, { key: 'lead-turn-spend' })
      createNoticeToast(second, { key: 'lead-turn-spend' })
      return disposeRoot
    })
    flush()
    expect(calls.map((call) => call.kind)).toEqual(['error'])
    // Its own words still go when they clear, and only its own.
    setSecond('Another turn hit the limit')
    flush()
    setFirst(undefined)
    flush()
    expect(calls.map((call) => call.kind)).toEqual(['error', 'dismiss', 'error'])
    setSecond(undefined)
    flush()
    expect(calls.at(-1)).toMatchObject({ kind: 'dismiss', id: calls[2]!.id })
    dispose()
  })
})
