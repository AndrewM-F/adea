import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import type { TaskSummary } from '@adea-ai/types'

import { leadTurnEnded } from './lead-turn-state'
import { followUpPrompt, taskPrompt, taskRunIntent } from './task-agent-runner'

/** How many of the conversation's newest turns to look at for the one that runs the task. */
const NEWEST_TURNS = 5

export type TaskTurnClient = Pick<
  AgentHqApiClient,
  'cancelLeadTurn' | 'getChannelLeadTurns' | 'listMessages'
>

/**
 * Which of several running turns works on `task`, on a device that did not start it: the one its
 * latest check fired, or the one asked for in the runner's own words. Undefined when none says so.
 */
async function turnOfTask(
  client: TaskTurnClient,
  task: TaskSummary,
  running: readonly ApiLeadTurnStatus[]
): Promise<ApiLeadTurnStatus | undefined> {
  const fired = new Set(task.followUps?.map((entry) => entry.intentId))
  const checking = running.find(({ intentId }) => fired.has(intentId))
  if (checking) return checking
  const { messages } = await client.listMessages(task.workspaceId, task.conversation.channelId!, {
    tail: true,
    limit: 100,
  })
  const words = new Set([
    taskPrompt(task),
    ...(task.followUps ?? []).map((entry) => followUpPrompt(task, entry)),
  ])
  const asked = new Set(
    messages.flatMap(({ id, bodyText }) => (bodyText && words.has(bodyText) ? [id] : []))
  )
  return running.find(({ messageId }) => asked.has(messageId))
}

/** The stop for the turn working on `task`: the one this device's runner started, or found. */
export function taskTurnStop(client: TaskTurnClient, task: TaskSummary): () => Promise<void> {
  const intentId = taskRunIntent(task.workspaceId, task.id)
  return async () => {
    try {
      const { leadTurns } = await client.getChannelLeadTurns(
        task.workspaceId,
        task.conversation.channelId!,
        { limit: NEWEST_TURNS }
      )
      // Its own turn, when known: the conversation may be answering something else by now.
      const running = leadTurns.filter((entry) => !leadTurnEnded(entry))
      const turn = intentId
        ? leadTurns.find((entry) => entry.intentId === intentId)
        : running.length > 1
          ? await turnOfTask(client, task, running)
          : running[0]
      // Several run and none is known to be the task's: none is stopped in its place.
      if (!intentId && !turn && running.length > 1) throw new Error('Task turn unknown')
      const stop = turn ? (leadTurnEnded(turn) ? undefined : turn.intentId) : intentId
      if (stop) await client.cancelLeadTurn(task.workspaceId, stop)
    } catch {
      notifyInfo('Task cancelled. Its agent may keep working until its machine is back online', {
        key: `task-stop:${task.id}`,
      })
    }
  }
}
