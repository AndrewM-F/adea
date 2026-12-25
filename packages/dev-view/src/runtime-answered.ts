import { createSignal, onSettled } from 'solid-js'

import type { DevRuntimeService } from './platform'

/**
 * Whether the runtime has given its first answer about whose data this is. Until then its state
 * reads `unavailable`, which is not yet a fact to tell a person: a view shows its loading bar.
 */
export function createRuntimeAnswered(runtime: DevRuntimeService): () => boolean {
  const [answered, setAnswered] = createSignal(runtime.ready === undefined)
  onSettled(() => {
    let live = true
    const settle = () => {
      if (live) setAnswered(true)
    }
    void runtime.ready?.then(settle, settle)
    return () => {
      live = false
    }
  })
  return answered
}

/**
 * Said in a desktop window whose runtime did not start (no keyring, say); Dev view shows the
 * reason. A window with no `ready` has no runtime of its own to start: it is the web app.
 */
export const runtimeStoppedText = (runtime: DevRuntimeService): string | undefined =>
  runtime.ready === undefined
    ? undefined
    : 'This computer’s runtime isn’t running. Dev view says why.'
