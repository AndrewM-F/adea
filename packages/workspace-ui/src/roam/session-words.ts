import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamSpend } from '@adea-ai/types/roam/spend'

const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' })

/** Why nothing can be sent for now, by the reason the bridge gave. */
export const ROAM_BLOCKED: Readonly<Record<string, string>> = {
  workspace_spend_unavailable:
    'This workspace pays for its chats, and those do not run on Pi Roam. Use another conversation.',
  spend_limit_reached: 'Your spending limit is reached. Raise it in Settings to send again.',
  spend_not_counted: 'Adding up what was spent. You can send in a moment.',
}

export function spendBlocked(spend: RoamSpend | undefined): string | undefined {
  if (spend?.state === 'counting') return ROAM_BLOCKED['spend_not_counted']
  if (spend?.state !== 'reached') return undefined
  return `You have spent ${dollars.format(spend.spentUsd)} of your ${dollars.format(spend.capUsd)} limit. Raise it in Settings to send again.`
}

/** What the limit is, for the figures beside the composer. It is never a guarantee. */
export function spendWords(spend: RoamSpend): string {
  return `${dollars.format(spend.spentUsd)} of ${dollars.format(spend.capUsd)} spent on your own account. Work already under way finishes, so the total can end above the limit.${
    spend.unpricedTokens > 0 ? ' Some models have no known price and are not counted.' : ''
  }`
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
  return failure.detail ? `The run failed: ${failure.detail}` : 'The run failed.'
}
