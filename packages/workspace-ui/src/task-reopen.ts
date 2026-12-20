import type { TaskSummary } from '@adea-ai/types'

/**
 * Where Reopen puts a resolved task (adea#444): back to the state it left. A finished task was
 * waiting for review, so it waits for review again; a cancelled task the agent had worked on (it
 * has a conversation) goes to review too, where a reply sends the agent back to it; one that never
 * ran goes back to the queue, where Octy asks before it spends. Archived tasks stay archived.
 */
export function taskReopenTarget(task: Pick<TaskSummary, 'lifecycleState' | 'conversation'>) {
  if (task.lifecycleState === 'completed') return 'in_review' as const
  if (task.lifecycleState === 'cancelled')
    return task.conversation.channelId ? ('in_review' as const) : ('queued' as const)
  return undefined
}
