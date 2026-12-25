import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'

import { taskTurnSignal, type TaskTurnSignal } from './task-overview-model'

/** The server reads a workspace's task signals come from: none needs a machine to be online. */
export type TaskSignalsPort = Pick<
  AgentHqApiClient,
  'getAwaitingLeadTurns' | 'getActiveLeadTurns' | 'getChannelLeadTurns'
>

/** Conversations whose latest turn is read one by one, at most this many per read. */
const FOLLOWED_TASKS = 24

/** What an ended turn said, kept until its task or conversation moves. */
export type SettledTaskSignals = Map<string, Readonly<{ version: number; signal: TaskTurnSignal }>>

/**
 * The turns of the jobs still under way: a task the person has not settled, whose job had not ended
 * when it was last observed. A job can outlive its turn, so these are read beside the live ones.
 */
export const turnsOfOpenJobs = (tasks: readonly TaskSummary[]): string[] => [
  ...new Set(
    tasks.flatMap(({ job, lifecycleState }) =>
      job &&
      (lifecycleState === 'queued' || lifecycleState === 'in_progress') &&
      !['completed', 'failed', 'cancelled'].includes(job.state)
        ? [job.intentId]
        : []
    )
  ),
]

/**
 * What each In progress task's latest lead turn says, by conversation, for a list that follows many
 * tasks at once. Two workspace reads name the conversations that wait on the person and the ones
 * whose turn is live; only a conversation in neither is read on its own, and its answer is kept in
 * `settled` until the task changes or its turn runs again. A read that fails leaves its
 * conversation out, so the task reads by its own record.
 */
export async function readTaskSignals(
  client: TaskSignalsPort,
  workspaceId: string,
  tasks: readonly TaskSummary[],
  settled: SettledTaskSignals = new Map()
): Promise<ReadonlyMap<string, TaskTurnSignal>> {
  const followed = tasks.filter(
    (task) => task.lifecycleState === 'in_progress' && !task.job && task.conversation.channelId
  )
  if (!followed.length) return new Map()
  const [awaiting, active] = await Promise.all([
    client.getAwaitingLeadTurns(workspaceId),
    client.getActiveLeadTurns(workspaceId),
  ])
  const waiting = new Set(awaiting.leadTurns.map((turn) => turn.channelId))
  const live = new Set(active.leadTurns.map((turn) => turn.channelId))
  const signals = new Map<string, TaskTurnSignal>()
  const unread: Readonly<{ channelId: string; version: number }>[] = []
  for (const task of followed) {
    const channelId = task.conversation.channelId!
    if (waiting.has(channelId) || live.has(channelId)) {
      settled.delete(channelId)
      signals.set(channelId, waiting.has(channelId) ? 'awaiting_input' : 'running')
      continue
    }
    const kept = settled.get(channelId)
    if (kept?.version === task.version) signals.set(channelId, kept.signal)
    else unread.push({ channelId, version: task.version })
  }
  await Promise.all(
    unread.slice(0, FOLLOWED_TASKS).map(async ({ channelId, version }) => {
      try {
        const { leadTurns } = await client.getChannelLeadTurns(workspaceId, channelId, { limit: 1 })
        const signal = taskTurnSignal(leadTurns[0]?.state)
        signals.set(channelId, signal)
        // A turn still moving is not settled: the next read asks again.
        if (signal === 'completed' || signal === 'stopped')
          settled.set(channelId, { version, signal })
      } catch {
        // Unread: the task's own record says where it stands.
      }
    })
  )
  return signals
}
