// Records toasts instead of mounting a toaster. Bun's module mocks are process-wide, and the
// unit suite runs every file in one process: a file that replaced `notify` with stubs left the
// next file's `createNoticeToast` a no-op, and two toast mocks each kept their own list. So every
// file mocks the toast module the same way, into one shared list, and `notify` stays real.
// Because the mock outlives the file that loads it, it keeps every real export and method
// (`promise`, `clear`, `toaster`, ...) and replaces only what it records. The mock stays in place
// for the rest of the run on purpose, since every file that records toasts shares it.
import { mock } from 'bun:test'

// Copied before the mock goes in, because mocking patches the live module namespace in place.
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }

export type RecordedToast = { tone: string; title: string; description?: string }

const KEY = Symbol.for('adea.test.recorded-toasts')
const store = globalThis as { [KEY]?: RecordedToast[] }
export const recordedToasts: RecordedToast[] = (store[KEY] ??= [])

let nextId = 0
const record = (tone: string) => (title: string, options?: { description?: string }) => {
  recordedToasts.push({
    tone,
    title,
    ...(options?.description ? { description: options.description } : {}),
  })
  return ++nextId
}

mock.module('@adea-ai/ui/components/ui/toast', () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: record('error'),
    warning: record('warning'),
    info: record('info'),
    success: record('success'),
    show: (options: { tone?: string; title: string; description?: string }) =>
      record(options.tone ?? 'default')(options.title, options),
    dismiss: () => undefined,
  },
  Toaster: () => null,
}))

/** Titles recorded since the last `clearRecordedToasts`. */
export const recordedTitles = () => recordedToasts.map((entry) => entry.title)

export function clearRecordedToasts(): void {
  recordedToasts.length = 0
}
