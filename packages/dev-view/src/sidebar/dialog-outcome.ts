import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { onCleanup } from 'solid-js'

/**
 * Hands a dialog the outcome of the work it started. Once the person has closed the dialog, a
 * failure is a toast and a success is nothing: `land` would close (or write into) whichever dialog
 * they opened since.
 */
export function createOutcome(
  land: (failure: string | undefined) => void
): (failure: string | undefined) => void {
  let open = true
  onCleanup(() => {
    open = false
  })
  return (failure) => {
    if (open) land(failure)
    else if (failure) notifyError(failure)
  }
}
