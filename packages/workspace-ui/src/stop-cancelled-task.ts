import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'

/**
 * Cancels a task, then stops the turn working on it, as the phone does. The record goes first: it
 * is what every device shows, and a machine that is offline cannot be asked to stop. The stop is
 * not waited for; the person is told when the agent may still be working.
 */
export async function cancelTaskAndTurn<T>(
  client: Pick<AgentHqApiClient, 'cancelLeadTurn' | 'getChannelLeadTurns'>,
  task: TaskSummary,
  cancel: () => Promise<T>
): Promise<T> {
  // A job shares the conversation of the turn that asked for it, which goes on without it.
  if (task.lifecycleState !== 'in_progress' || task.job || !task.conversation?.channelId)
    return cancel()
  // Loaded here, because the sidebar is part of the app's start and this is not. The turn is found
  // before the cancel: the runner forgets a cancelled task's run.
  const stop = await import('./task-turn-stop').then(
    ({ taskTurnStop }) => taskTurnStop(client, task),
    () => undefined
  )
  const result = await cancel()
  void stop?.()
  return result
}
