import { ApiClientError } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'
import type { BoardColumn } from '@adea-ai/ui/components/ui/board'
import type { MenuSwatchTone } from '@adea-ai/ui/components/ui/select'
import {
  ArrowDown,
  ArrowUp,
  Bug,
  ChevronsUp,
  Minus,
  Sparkles,
  Wrench,
  type LucideIcon,
} from '@lucide/solid'

export type TaskState = TaskSummary['lifecycleState']

/**
 * The board's lanes, in lifecycle order. Each lane takes a chart hue so lanes
 * read apart at a glance, while the lane's name always says what it is; the
 * colour never carries the meaning on its own.
 */
export const taskLanes = [
  // New tasks land in Planned, so it stays open even when empty.
  { id: 'created', label: 'Planned', tone: 'neutral', collapsible: false },
  { id: 'queued', label: 'Queued', tone: 'chart-2' },
  { id: 'in_progress', label: 'In progress', tone: 'chart-1' },
  { id: 'in_review', label: 'In review', tone: 'chart-5' },
  { id: 'completed', label: 'Completed', tone: 'chart-4' },
  { id: 'cancelled', label: 'Cancelled', tone: 'chart-6' },
] as const satisfies readonly (BoardColumn & { id: TaskState })[]

export const laneFor = (state: TaskState) => taskLanes.find((lane) => lane.id === state)

// Mirrors the server transition map in packages/db/src/tasks.ts. Cards may only
// be dropped on columns the Task can legally transition to.
export const validTransitions: Record<TaskState, readonly TaskState[]> = {
  archived: [],
  // Reopen (adea#444): a finished task goes back to review; a cancelled one to where it waited.
  cancelled: ['queued', 'in_review', 'archived'],
  completed: ['in_review', 'archived'],
  created: ['queued', 'in_progress', 'completed', 'cancelled', 'archived'],
  in_progress: ['in_review', 'completed', 'cancelled', 'archived'],
  in_review: ['in_progress', 'completed', 'cancelled', 'archived'],
  queued: ['in_progress', 'completed', 'cancelled', 'archived'],
}

export type BadgeTone = 'destructive' | 'warning' | 'info' | 'secondary' | 'outline'
type Option<Value> = Readonly<{ value: Value; label: string; Icon: LucideIcon; badge: BadgeTone }>

/**
 * Type tags take their own status tint so a bug reads apart from a feature at a
 * glance; the glyph and the word carry the meaning, the tint only sorts.
 */
export const kindOptions: readonly Option<TaskSummary['kind']>[] = [
  { value: 'feature', label: 'Feature', Icon: Sparkles, badge: 'info' },
  { value: 'bug', label: 'Bug', Icon: Bug, badge: 'destructive' },
  { value: 'chore', label: 'Chore', Icon: Wrench, badge: 'secondary' },
]

/**
 * Priority is shown as a glyph *and* a word on a tinted badge: urgent and high
 * take the destructive and warning tints, so the two that need attention stand
 * out, and the word means the tint is never the only signal.
 */
export const priorityOptions: readonly Option<TaskSummary['priority']>[] = [
  { value: 'urgent', label: 'Urgent', Icon: ChevronsUp, badge: 'destructive' },
  { value: 'high', label: 'High', Icon: ArrowUp, badge: 'warning' },
  { value: 'normal', label: 'Normal', Icon: Minus, badge: 'secondary' },
  { value: 'low', label: 'Low', Icon: ArrowDown, badge: 'outline' },
]

export const kindOption = (kind: TaskSummary['kind'] | undefined) =>
  kindOptions.find((option) => option.value === (kind ?? 'feature')) ?? kindOptions[0]!

export const priorityOption = (priority: TaskSummary['priority']) =>
  priorityOptions.find((option) => option.value === priority) ?? priorityOptions[2]!

/**
 * The menu swatch ladder speaks the Badge tone vocabulary — the dot a dropdown
 * row shows is the tint its card badge carries. The grey tints (secondary,
 * outline) carry no status meaning, so they read as neutral dots.
 */
export const swatchTone = (badge: BadgeTone): MenuSwatchTone =>
  badge === 'secondary' || badge === 'outline' ? 'neutral' : badge

/** Why a task write failed, in words the person can act on. */
export function taskWriteFailureCopy(error: unknown, action: 'create' | 'save'): string {
  const status = error instanceof ApiClientError ? error.status : undefined
  if (status === 401 || status === 403) return 'Your session ended. Sign in again, then retry.'
  if (status === 409 || status === 428) return 'Something changed. Try again.'
  if (status === 400) return 'Couldn’t save the task. Check the title and description.'
  // Adea holds no such workspace for this account (a Home that lives only on this Mac, sent to
  // Adea), or the reader lost access to it.
  if (status === 404) return 'This workspace isn’t available. Reload, then retry.'
  if (status === 502 || status === 503) return 'ADEA is unreachable. Try again shortly.'
  // No answer at all: the network (a fetch rejects with a TypeError), or this Mac's own task board
  // behind the shell bridge (its commands fail as `local_agent_*`).
  if (status === undefined && error instanceof Error) {
    if (error.message.startsWith('local_agent'))
      return 'This computer’s task board isn’t responding. Restart ADEA.'
    if (error instanceof TypeError) return 'ADEA is unreachable. Try again shortly.'
  }
  return action === 'create' ? 'Couldn’t create the task. Try again.' : 'Couldn’t save the task.'
}
