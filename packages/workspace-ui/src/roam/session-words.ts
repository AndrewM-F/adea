import { hasSpendCap } from '@adea-ai/types/octy-spend-cap'
import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamSpend } from '@adea-ai/types/roam/spend'

const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' })

/** An agent waits for the person's answer: the word and the mark that Octy's turns use. */
export const ROAM_NEEDS_YOU = { tone: 'warning', label: 'Needs you' } as const

/** At the cap, where a provider or a model would be asked for. Roam then hides them. */
export const SPEND_CAP = {
  reached: 'Spend cap reached',
  raise: 'Raise the spend cap',
} as const

/** Why nothing can be sent for now, by the reason the bridge gave. */
export const ROAM_BLOCKED: Readonly<Record<string, string>> = {
  workspace_spend_unavailable:
    'This workspace pays for its chats, and those do not run on Pi Roam. Use another conversation.',
  spend_limit_reached: 'The spend cap is reached. Raise it in Settings, Octy, to send again.',
  spend_not_counted:
    'ADEA can’t count what is spent here, so nothing can be sent. Only an owner of this Pi Roam gets a count.',
}

/** `paid`: the workspace pays for the chosen model, so a person's own cap says nothing about it. */
export function spendBlocked(spend: RoamSpend | undefined, paid = false): string | undefined {
  // This count is on its way. One that never comes ends the watch with `spend_not_counted`.
  if (spend?.state === 'counting') return 'Adding up what was spent. You can send in a moment.'
  if (spend?.state !== 'reached' || paid) return undefined
  return `Pi Roam spent ${dollars.format(spend.spentUsd)} of the ${dollars.format(spend.capUsd)} spend cap. Raise it in Settings, Octy, to send again.`
}

/** What was spent, in the composer's menu. A cap is soft, so this never promises an end. */
export function spendWords(spend: RoamSpend): string {
  const spent = dollars.format(spend.spentUsd)
  const words = hasSpendCap(spend.capUsd)
    ? `${spent} of ${dollars.format(spend.capUsd)} spent. Chats on your own key stop near this limit. They can go slightly over.`
    : `${spent} spent on your own key.`
  return spend.unpricedTokens > 0
    ? `${words} Some models have no known price and are not counted.`
    : words
}

/** Words for a refusal. `doing` completes “Couldn’t …”. */
export function roamFailure(error: unknown, doing: string): string {
  if (!(error instanceof RoamError)) return `Couldn’t ${doing}. Try again.`
  const blocked = error.reason === undefined ? undefined : ROAM_BLOCKED[error.reason]
  if (blocked) return blocked
  if (error.reason === 'nothing_to_compact') return 'There is nothing to summarize yet.'
  if (error.reason === 'stop_unconfirmed')
    return `Couldn’t ${doing}: its work did not stop. Try again.`
  if (error.code === 'forbidden') return `Couldn’t ${doing}. You may not have access.`
  if (error.code === 'not_found') return `Couldn’t ${doing}. It is no longer here.`
  if (error.code === 'too_large') return `Couldn’t ${doing}. It is too large.`
  if (error.code === 'busy') return `Couldn’t ${doing}. Pi Roam is busy. Try again.`
  if (error.code === 'off') return 'Turn Pi Roam on to use this.'
  if (error.code === 'unavailable')
    return `Pi Roam did not answer, so it may or may not have worked. Look before you try again.`
  return `Couldn’t ${doing}. Try again.`
}

/** The same for a read, which changes nothing: with no answer it simply failed. */
export function roamReadFailure(error: unknown, doing: string): string {
  if (error instanceof RoamError && error.code === 'unavailable' && error.reason === undefined)
    return `Couldn’t ${doing}. Pi Roam did not answer. Try again.`
  return roamFailure(error, doing)
}

/** Whether the provider turned the key or sign-in down, by the start of what it answered, or Roam
 * says that a stored sign-in no longer works. */
export const keyRefused = (error: string | undefined): boolean =>
  /^\s*401\b|\bneeds a sign-in again\b/.test(error ?? '')
export const KEY_REFUSED =
  'The provider didn’t accept your key or sign-in. Replace it in Settings, Providers.'

/** Short codes Roam gives for a run that ended without an answer. */
const FAILURES: Readonly<Record<string, string>> = {
  no_model: 'No model is chosen. Choose one below.',
  aborted: '',
}

export function runFailure(
  failure: Readonly<{ reason: string; detail?: string }>
): string | undefined {
  const words = FAILURES[failure.reason]
  if (words !== undefined) return words || undefined
  if (keyRefused(failure.detail)) return KEY_REFUSED
  return failure.detail ? `The run failed: ${failure.detail}` : 'The run failed.'
}
