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

/**
 * The cards each lane mounts: the first `limit(lane)` of the lane, plus any card `keep` names (the
 * open task, a card just moved), so a card the person is acting on is never windowed away.
 */
export function windowTaskLanes<T extends Pick<TaskSummary, 'id' | 'lifecycleState'>>(
  tasks: readonly T[],
  limit: (lane: string) => number,
  keep: (id: string) => boolean = () => false
): TaskLaneWindow<T> {
  const laneTotals = new Map<string, number>()
  const lastShown = new Map<string, string>()
  const shownCount = new Map<string, number>()
  const shown: T[] = []
  for (const task of tasks) {
    const lane = task.lifecycleState
    const index = laneTotals.get(lane) ?? 0
    laneTotals.set(lane, index + 1)
    if (index < limit(lane) || keep(task.id)) {
      shown.push(task)
      lastShown.set(lane, task.id)
      shownCount.set(lane, (shownCount.get(lane) ?? 0) + 1)
    }
  }
  const laneEnds = new Set<string>()
  for (const [lane, total] of laneTotals)
    if (total > (shownCount.get(lane) ?? 0)) laneEnds.add(lastShown.get(lane)!)
  return { tasks: shown, laneTotals, laneEnds }
}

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
