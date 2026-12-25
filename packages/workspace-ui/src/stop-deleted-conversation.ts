import type { AgentHqApiClient } from '@adea-ai/api-client'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import type { ChannelSummary } from '@adea-ai/types'

import { leadTurnCanStop } from './lead-turn-state'

/** How many of the conversation's newest turns to look at. */
const NEWEST_TURNS = 5
/** The longest a delete waits for a machine to say that it stopped. */
const STOP_WAIT_MS = 5_000

/**
 * Stops the replies still running in a conversation that is about to be deleted: nobody could see
 * or stop them afterwards. Before the delete, because a deleted group's turns can't be reached any
 * more. It never holds the delete back for long, nor fails it; the person is told when a reply may
 * go on.
 */
export async function stopConversationTurns(
  client: Pick<AgentHqApiClient, 'cancelLeadTurn' | 'getChannelLeadTurns'>,
  channel: Pick<ChannelSummary, 'id' | 'workspaceId'>,
  waitMs = STOP_WAIT_MS
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = async () => {
    const { leadTurns } = await client.getChannelLeadTurns(channel.workspaceId, channel.id, {
      limit: NEWEST_TURNS,
    })
    const running = leadTurns.filter((turn) => leadTurnCanStop({ turn, busy: false }))
    await Promise.all(
      running.map(({ intentId }) => client.cancelLeadTurn(channel.workspaceId, intentId))
    )
  }
  const stopping = stop().catch(() =>
    notifyInfo('A reply in the deleted conversation may still be running', {
      key: `conversation-stop:${channel.id}`,
    })
  )
  await Promise.race([
    stopping,
    new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs))),
  ])
  clearTimeout(timer)
}
