import { beforeEach, describe, expect, mock, test } from 'bun:test'

const calls: { kind: string; title?: string; options?: Record<string, unknown>; id?: number }[] = []
let nextId = 0
const record =
  (kind: string) =>
  (title: string, options?: Record<string, unknown>): number => {
    const id = ++nextId
    calls.push({ kind, title, options, id })
    return id
  }

mock.module('@adea-ai/ui/components/ui/toast', () => ({
  toast: {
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
