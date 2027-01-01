import type { TaskSummary } from '@adea-ai/types'

/**
 * How many cards a Kanban lane mounts before the person scrolls it: more than a tall screen shows.
 * A lane mounts its next page when its last mounted card scrolls near view, so a workspace with
 * thousands of tasks mounts a hundred or so cards instead of every one of them (each card is a
 * dozen components; 5,000 of them took over 20 s to mount at 4x CPU throttle). Opening the board
 * and clearing its filter mount every lane's first page at once, so they wait on this size.
 */
export const TASK_LANE_PAGE = 20

export type TaskLaneWindow<T> = Readonly<{
  /** The cards to mount, in the order given. */
  tasks: readonly T[]
  /** Every matching card per lane, mounted or not: the lane's count. */
  laneTotals: ReadonlyMap<string, number>
  /** The last mounted card of each lane that holds more cards than it mounts. */
  laneEnds: ReadonlySet<string>
}>

const searchText = new WeakMap<object, string>()

/**
 * The lower-cased text a task matches a filter against, computed once per task object. The board
 * filters on every keystroke; lower-casing six fields of every task each time was most of a
 * keystroke's cost on a large board.
 */
export function taskSearchText(
  task: Pick<TaskSummary, 'title' | 'objective' | 'kind' | 'priority'>
): string {
  let text = searchText.get(task)
  if (text === undefined) {
    text = [task.title, task.objective, task.kind, task.priority]
      .filter((value): value is string => typeof value === 'string')
      .join('\n')
      .toLowerCase()
    searchText.set(task, text)
  }
  return text
}
