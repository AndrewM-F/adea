import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamSetupStatus, RoamSetupStep } from '@adea-ai/types/roam/setup'

/** What is still to do, from what is really there: a step done anywhere counts as done here. */
export function nextSetupStep(status: RoamSetupStatus): RoamSetupStep | undefined {
  if (status.providers.length === 0) return 'provider'
  if (!status.model?.offered) return 'model'
  if (!status.session) return 'session'
  return undefined
}

/** A watch that ended because Roam is not in use here: there is nothing to show or retry. */
export const isRoamOff = (ended: RoamError | true | undefined): boolean =>
  ended instanceof RoamError && ended.code === 'off'

/** Why something in Roam did not happen, in words. Its own error text is never shown. */
export function roamErrorText(error: unknown): string {
  if (!(error instanceof RoamError)) return 'Try again.'
  if (error.reason === 'no_model') return 'Choose a model first.'
  if (error.reason === 'workspace_spend_unavailable')
    return 'Agents can only pay with your own provider key here.'
  if (error.reason === 'spend_limit_reached')
    return 'Your spending limit is reached. Raise it in Settings first.'
  if (error.reason === 'spend_not_counted')
    return 'What was spent isn’t known here, so this can’t be changed now.'
  switch (error.code) {
    case 'forbidden':
      return 'You do not have access to change this. Ask a workspace owner.'
    case 'not_found':
      return 'It is no longer there. Pick another one.'
    case 'refused':
      return 'Paid work is not allowed here right now.'
    case 'stale':
    case 'conflict':
      return 'It changed in the meantime. Look again and retry.'
    case 'off':
      return 'Roam is turned off for this workspace.'
    case 'unavailable':
      return 'The connection was lost. Check whether it took effect before you try again.'
    default:
      return 'Try again.'
  }
}
