import type { ApiLeadTurnStatus } from '@adea-ai/api-client'

import { preparedProfileVersion } from './lead-record'

/**
 * The lead profile version this machine's own host serves now. A host refuses every turn prepared
 * under another one for good, with the code it also gives for a passing outage, so a wrong guess
 * here would end a turn that still runs. The host's own word (the version it states when it
 * prepares a turn) replaces the pinned one; with neither, no turn is taken for refused for good.
 */
export function createServedProfile(pinned: string | undefined) {
  let served = pinned
  return {
    current: () => served,
    /** Reads the version from a prepare step's record, when the host answered it. */
    prepared(before: ApiLeadTurnStatus, after: ApiLeadTurnStatus) {
      if (after !== before && after.state === 'prepared')
        served = preparedProfileVersion(after) ?? served
    },
  }
}
