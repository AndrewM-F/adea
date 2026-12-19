import type { TaskLifecycleState } from './index'

/**
 * A one-off check a task schedules for itself: "look at the first backup run at 3:30 AM". It is not
 * an automation (those recur); it belongs to its task, fires once, and is cancelled with the task.
 */
export type TaskFollowUpState = 'scheduled' | 'fired' | 'cancelled'

export type TaskFollowUp = Readonly<{
  id: string
  /** What to check, in the words the task's steps show. */
  title: string
  /** When it is due, as an ISO timestamp. */
  dueAt: string
  state: TaskFollowUpState
  /** Who scheduled it: the person, or the agent working the task. */
  author: 'person' | 'agent'
  createdAt: string
  /** When it fired, once it has. */
  firedAt?: string
}>

export type TaskFollowUpCommand =
  | Readonly<{ op: 'schedule'; title: string; dueAt: string; author?: 'person' | 'agent' }>
  | Readonly<{ op: 'cancel'; followUpId: string }>
  | Readonly<{ op: 'fire'; followUpId: string }>

/** At most this many follow-ups are kept per task; the oldest settled ones drop off first. */
export const TASK_FOLLOW_UP_LIMIT = 20
/** At most this many may wait at once. */
export const TASK_FOLLOW_UP_SCHEDULED_LIMIT = 8
export const TASK_FOLLOW_UP_TITLE_LIMIT = 200
/** A follow-up is due within a year. */
const HORIZON_MS = 366 * 24 * 60 * 60 * 1000
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SETTLED: ReadonlySet<TaskLifecycleState> = new Set(['completed', 'cancelled', 'archived'])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The command a follow-up request carries, or undefined when it is malformed. */
export function readTaskFollowUpCommand(body: unknown): TaskFollowUpCommand | undefined {
  if (!isObject(body)) return undefined
  if (body.op === 'schedule') {
    const { title, dueAt, author } = body
    if (
      typeof title !== 'string' ||
      !title.trim() ||
      title.length > TASK_FOLLOW_UP_TITLE_LIMIT ||
      typeof dueAt !== 'string' ||
      !Number.isFinite(Date.parse(dueAt)) ||
      (author !== undefined && author !== 'person' && author !== 'agent')
    )
      return undefined
    return {
      op: 'schedule',
      title: title.trim(),
      dueAt: new Date(dueAt).toISOString(),
      ...(author ? { author } : {}),
    }
  }
  if ((body.op === 'cancel' || body.op === 'fire') && typeof body.followUpId === 'string')
    return ID.test(body.followUpId) ? { op: body.op, followUpId: body.followUpId } : undefined
  return undefined
}

export type TaskFollowUpOutcome =
  | Readonly<{
      ok: true
      followUps: readonly TaskFollowUp[]
      lifecycleState: TaskLifecycleState
    }>
  | Readonly<{ ok: false; reason: 'invalid' | 'conflict' }>

/**
 * Applies one follow-up command to a task, the same on Adea and on a signed-out machine.
 *
 * - schedule: a task that is still open gets one more waiting check, due within a year.
 * - cancel: a waiting check is dropped.
 * - fire: a waiting check is marked fired, and a task waiting for review goes back to In progress,
 *   because the agent is working it again.
 */
export function applyTaskFollowUp(
  task: Readonly<{ lifecycleState: TaskLifecycleState; followUps?: readonly TaskFollowUp[] }>,
  command: TaskFollowUpCommand,
  context: Readonly<{ now: string; id: string }>
): TaskFollowUpOutcome {
  const current = task.followUps ?? []
  if (SETTLED.has(task.lifecycleState)) return { ok: false, reason: 'conflict' }
  if (command.op === 'schedule') {
    const due = Date.parse(command.dueAt)
    if (due - Date.parse(context.now) > HORIZON_MS) return { ok: false, reason: 'invalid' }
    if (
      current.filter((entry) => entry.state === 'scheduled').length >=
      TASK_FOLLOW_UP_SCHEDULED_LIMIT
    )
      return { ok: false, reason: 'conflict' }
    const next: TaskFollowUp = {
      id: context.id,
      title: command.title,
      dueAt: command.dueAt,
      state: 'scheduled',
      author: command.author ?? 'person',
      createdAt: context.now,
    }
    return {
      ok: true,
      followUps: trimFollowUps([...current, next]),
      lifecycleState: task.lifecycleState,
    }
  }
  const target = current.find((entry) => entry.id === command.followUpId)
  if (!target) return { ok: false, reason: 'invalid' }
  if (target.state !== 'scheduled') return { ok: false, reason: 'conflict' }
  const followUps = current.map((entry) =>
    entry.id !== target.id
      ? entry
      : command.op === 'cancel'
        ? { ...entry, state: 'cancelled' as const }
        : { ...entry, state: 'fired' as const, firedAt: context.now }
  )
  return {
    ok: true,
    followUps,
    lifecycleState:
      command.op === 'fire' && task.lifecycleState === 'in_review'
        ? 'in_progress'
        : task.lifecycleState,
  }
}

/** A task that is done, cancelled or archived has nothing left to check: its waiting checks drop. */
export function settleTaskFollowUps(
  followUps: readonly TaskFollowUp[] | undefined,
  target: TaskLifecycleState
): readonly TaskFollowUp[] | undefined {
  if (!followUps?.length || !SETTLED.has(target)) return undefined
  if (!followUps.some((entry) => entry.state === 'scheduled')) return undefined
  return followUps.map((entry) =>
    entry.state === 'scheduled' ? { ...entry, state: 'cancelled' as const } : entry
  )
}

/** The waiting checks, soonest first. */
export function scheduledTaskFollowUps(
  followUps: readonly TaskFollowUp[] | undefined
): readonly TaskFollowUp[] {
  return (followUps ?? [])
    .filter((entry) => entry.state === 'scheduled')
    .toSorted((a, b) => a.dueAt.localeCompare(b.dueAt))
}

function trimFollowUps(followUps: readonly TaskFollowUp[]): readonly TaskFollowUp[] {
  let extra = followUps.length - TASK_FOLLOW_UP_LIMIT
  if (extra <= 0) return followUps
  return followUps.filter((entry) => {
    if (extra > 0 && entry.state !== 'scheduled') {
      extra -= 1
      return false
    }
    return true
  })
}
