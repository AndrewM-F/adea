// Observe the shared toast store without replacing its renderer or its lifecycle.
// Bun keeps a module mock for the whole process, so the observer must still publish
// real toasts for other fixtures that check the visible feedback instead of this log.
import { mock } from 'bun:test'

// Copied before the mock goes in, because mocking patches the live module namespace in place.
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }

export type RecordedToast = { tone: string; title: string; description?: string }

const KEY = Symbol.for('adea.test.recorded-toasts')
const store = globalThis as { [KEY]?: RecordedToast[] }
export const recordedToasts: RecordedToast[] = (store[KEY] ??= [])

const actual = realToastModule.toast
mock.module('@adea-ai/ui/components/ui/toast', () => ({
  ...realToastModule,
  toast: {
    ...actual,
    show: (options: Parameters<typeof actual.show>[0]) => {
      const id = actual.show(options)
      // All tone helpers call show, so record each actual notification exactly once.
      const tone = options.tone === 'destructive' ? 'error' : (options.tone ?? 'default')
      recordedToasts.push({
        tone,
        title: options.title,
        ...(options.description === undefined ? {} : { description: options.description }),
      })
      return id
    },
  },
}))

/** Titles recorded since the last `clearRecordedToasts`. */
export const recordedTitles = () => recordedToasts.map((entry) => entry.title)

export function clearRecordedToasts(): void {
  actual.clear()
  recordedToasts.length = 0
}
