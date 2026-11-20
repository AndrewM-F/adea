import { workspaceStore } from '@adea-ai/state'
import { untrack } from 'solid-js'

/**
 * The workspace's conversation audience epoch at this moment: a fence token. A query function or a
 * mutation takes it when it starts and compares it when its answer lands, so an answer read under a
 * retired audience is dropped. The read is deliberately one-time (`untrack`): the token must stay
 * the epoch the work started under, and it must not subscribe whatever scope happens to start the
 * work (Query runs a query function's synchronous part inside the effect that set its options).
 */
export function audienceEpochNow(workspaceId: string | undefined): number {
  return untrack(() =>
    workspaceId ? (workspaceStore.getState().conversationAudienceEpochs[workspaceId] ?? 0) : 0
  )
}
