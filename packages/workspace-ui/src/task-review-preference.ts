import { createSignal } from 'solid-js'

/**
 * Whether a task Octy finished waits in In review for the person (the default) or goes straight to
 * Completed. One choice for this device, kept in its own storage: a reload keeps it, and it never
 * reaches another viewer.
 */
const KEY = 'adea.task-review.v1'

function stored(): boolean {
  try {
    return globalThis.localStorage?.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}

const [review, setReviewSignal] = createSignal(stored())

export const taskReviewRequired = review

// Another window changed it, or cleared storage (no key).
globalThis.addEventListener?.('storage', (event: StorageEvent) => {
  if (event.key === null || event.key === KEY) setReviewSignal(stored())
})

export function setTaskReviewRequired(required: boolean) {
  setReviewSignal(required)
  try {
    globalThis.localStorage?.setItem(KEY, required ? 'on' : 'off')
  } catch {
    // Without storage the choice lasts until the window closes.
  }
}
