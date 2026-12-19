import type { TaskLifecycleState } from './index'

/** A job's own state, as the lead turn's child observation last reported it. */
export type TaskLeadJobState =
  | 'requested'
  | 'dispatched'
  | 'running'
  | 'awaiting_input'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'manual_intervention'

/**
 * A job the workspace lead spun off from a conversation, which Adea keeps as a Task: the lead
 * turn's intent, the job's delegation and role, and the job's last observed state.
 */
export type TaskLeadJob = Readonly<{
  intentId: string
  delegationId: string
  role: string
  state: TaskLeadJobState
}>

export const TASK_LEAD_JOB_STATES: ReadonlySet<TaskLeadJobState> = new Set([
  'requested',
  'dispatched',
  'running',
  'awaiting_input',
  'completed',
  'failed',
  'cancelled',
  'manual_intervention',
])

export const TASK_LEAD_JOB_DELEGATION = /^dlg_[0-9A-HJKMNP-TV-Z]{26}$/
const TITLE_MAX = 120

/** Where a job sits on the board. A job that needs the person still counts as in progress. */
export function leadJobLifecycle(state: TaskLeadJobState): TaskLifecycleState {
  switch (state) {
    case 'requested':
    case 'dispatched':
      return 'queued'
    case 'completed':
      // Finished work waits for the person to look and mark it done, as any task does.
      return 'in_review'
    case 'failed':
    case 'cancelled':
      return 'cancelled'
    default:
      return 'in_progress'
  }
}

/** A one-line title the board can show: the job's own, else "<Role> job". */
export function leadJobTitle(job: Readonly<{ role: string; title?: string }>): string {
  const own = job.title?.replaceAll(/\s+/g, ' ').trim()
  if (own) return own.length > TITLE_MAX ? `${own.slice(0, TITLE_MAX - 1)}…` : own
  const role = job.role.replaceAll(/[_-]+/g, ' ').trim() || 'Agent'
  return `${role[0]!.toUpperCase()}${role.slice(1)} job`
}

/**
 * Which lifecycle moves a job's own progress may make. A task the person already finished,
 * cancelled or archived keeps its place; only the job's state is updated there.
 */
export const LEAD_JOB_MOVES: Readonly<Record<TaskLifecycleState, readonly TaskLifecycleState[]>> = {
  archived: [],
  cancelled: [],
  completed: [],
  created: ['queued', 'in_progress', 'in_review', 'cancelled'],
  in_progress: ['in_review', 'cancelled'],
  in_review: ['cancelled'],
  queued: ['in_progress', 'in_review', 'cancelled'],
}
