/** What a refused Roam call means, in words for the person. */
import { RoamError } from '@adea-ai/types/roam/core'
import { toast } from '@adea-ai/ui/components/ui/toast'

const REASONS: Partial<Record<string, string>> = {
  workspace_spend_unavailable: 'Only chats on your own model account can do this.',
}
const CODES: Partial<Record<RoamError['code'], string>> = {
  forbidden: 'You no longer have access to do that.',
  not_found: 'It was removed.',
  too_large: 'It is too large.',
  busy: 'Too much at once. Try again in a moment.',
  unavailable: 'Pi Roam did not answer. Check whether it was saved before you try again.',
}

/** `what` is a full sentence: "The board could not be made." */
export function roamNotice(what: string, error: unknown): void {
  if (error instanceof RoamError && error.code === 'cancelled') return
  const why =
    error instanceof RoamError
      ? ((error.reason ? REASONS[error.reason] : undefined) ?? CODES[error.code])
      : undefined
  toast.error(why ? `${what} ${why}` : what, { persistent: false })
}
