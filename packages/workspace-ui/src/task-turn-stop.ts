import type { AgentHqApiClient } from '@adea-ai/api-client'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import type { TaskSummary } from '@adea-ai/types'

import { leadTurnEnded } from './lead-turn-state'
import { taskRunIntent } from './task-agent-runner'

/** How many of the conversation's newest turns to look at for the one that runs the task. */
const NEWEST_TURNS = 5

/** The stop for the turn working on `task`: the one this device's runner started, or the newest. */
export function taskTurnStop(
  client: Pick<AgentHqApiClient, 'cancelLeadTurn' | 'getChannelLeadTurns'>,
  task: TaskSummary
): () => Promise<void> {
  const intentId = taskRunIntent(task.workspaceId, task.id)
  return async () => {
    try {
      const { leadTurns } = await client.getChannelLeadTurns(
        task.workspaceId,
        task.conversation.channelId!,
        { limit: NEWEST_TURNS }
      )
      // Its own turn, when known: the conversation may be answering something else by now.
      const turn = leadTurns.find((entry) =>
        intentId ? entry.intentId === intentId : !leadTurnEnded(entry)
      )
      const stop = turn ? (leadTurnEnded(turn) ? undefined : turn.intentId) : intentId
      if (stop) await client.cancelLeadTurn(task.workspaceId, stop)
    } catch {
      notifyInfo('Task cancelled. Its agent may keep working until its machine is back online', {
        key: `task-stop:${task.id}`,
      })
    }
  }
}
