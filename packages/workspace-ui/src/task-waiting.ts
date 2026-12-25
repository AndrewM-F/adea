import type { TaskSummary } from '@adea-ai/types'

import type { TaskRunNote } from './task-run-notes'

/**
 * Whose computer starts the workspace's queued tasks, as this window sees it:
 *
 * - `here`: this window's runner does, and says itself why one has not started.
 * - `own_computer`: the person's own computer, or that of another owner or admin.
 * - `owner_or_admin`: only an owner's or admin's. A member may queue a task in a project they
 *   edit, but Octy never runs for them.
 */
export type TaskStarter = 'here' | 'own_computer' | 'owner_or_admin'

const STARTER_COPY: Readonly<Record<Exclude<TaskStarter, 'here'>, string>> = {
  own_computer: 'Waiting for ADEA to be open on your computer.',
  owner_or_admin: 'Waiting for an owner’s or admin’s computer.',
}

function waitingText(
  task: TaskSummary,
  byId: ReadonlyMap<string, TaskSummary>,
  starter: TaskStarter
): string | undefined {
  const held = task.dependencyIds
    .map((id) => byId.get(id))
    .filter((entry) => entry && !['completed', 'archived'].includes(entry.lifecycleState))
  // A cancelled one never finishes, so it is what needs the person.
  const cancelled = held.find((entry) => entry?.lifecycleState === 'cancelled')
  if (cancelled) return `“${cancelled.title}” was cancelled. Reopen it or remove the dependency.`
  if (held[0]) return `Waiting on “${held[0].title}”.`
  return starter === 'here' ? undefined : STARTER_COPY[starter]
}

/**
 * Why each queued task has not started, for the board, the Tasks sidebar and the phone alike. Only
 * Octy's tasks and unassigned ones: nothing starts another agent's, and a job the lead spun off
 * has its own state.
 */
export function taskWaitingNotes(
  tasks: readonly TaskSummary[],
  leadId: string | undefined,
  starter: TaskStarter
): ReadonlyMap<string, TaskRunNote> {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const notes = new Map<string, TaskRunNote>()
  for (const task of tasks) {
    if (task.lifecycleState !== 'queued' || task.job) continue
    if (task.agentId && task.agentId !== leadId) continue
    const text = waitingText(task, byId, starter)
    if (text) notes.set(task.id, { tone: 'waiting', text })
  }
  return notes
}
