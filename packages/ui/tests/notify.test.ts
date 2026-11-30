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

const { NOTIFY_ERROR_DURATION_MS, dismissNotice, notifyError, notifyInfo } =
  await import('../src/lib/notify')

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
})
