// Records toasts instead of mounting a toaster. Bun's module mocks are process-wide, and the
// unit suite runs every file in one process: a file that replaced `notify` with stubs left the
// next file's `createNoticeToast` a no-op, and two toast mocks each kept their own list. So every
// file mocks the toast module the same way, into one shared list, and `notify` stays real.
import { mock } from 'bun:test'

export type RecordedToast = { tone: string; title: string }

const KEY = Symbol.for('adea.test.recorded-toasts')
const store = globalThis as { [KEY]?: RecordedToast[] }
export const recordedToasts: RecordedToast[] = (store[KEY] ??= [])

let nextId = 0
const record = (tone: string) => (title: string) => {
  recordedToasts.push({ tone, title })
  return ++nextId
}

mock.module('@adea-ai/ui/components/ui/toast', () => ({
  toast: {
    error: record('error'),
    warning: record('warning'),
    info: record('info'),
    success: record('success'),
    show: record('show'),
    dismiss: () => undefined,
  },
  Toaster: () => null,
}))

/** Titles recorded since the last `clearRecordedToasts`. */
export const recordedTitles = () => recordedToasts.map((entry) => entry.title)

export function clearRecordedToasts(): void {
  recordedToasts.length = 0
}
