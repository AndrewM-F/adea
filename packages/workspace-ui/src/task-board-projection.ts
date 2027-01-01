import type { TaskSummary } from '@adea-ai/types'

import type { TaskLaneWindow } from './task-board-window'

/**
 * The board's task list projection: active cards and the active order needed
 * to merge kept cards without rescanning the list on selection. The order map
 * is built only when an action actually needs it.
 */
export type TaskListProjection = Readonly<{
  source: readonly TaskSummary[]
  tasks: readonly TaskSummary[]
  orderById: ReadonlyMap<string, number>
}>

const sameStrings = (
  previous: readonly string[] | undefined,
  next: readonly string[] | undefined
) => {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

function sameAttempt(
  previous: NonNullable<TaskSummary['execution']>['current'],
  next: NonNullable<TaskSummary['execution']>['current']
): boolean {
  return (
    previous === next ||
    (previous.attempt === next.attempt &&
      previous.change === next.change &&
      previous.locationKind === next.locationKind &&
      previous.runtimeNodeId === next.runtimeNodeId &&
      previous.recordedAt === next.recordedAt)
  )
}

function sameExecution(
  previous: TaskSummary['execution'],
  next: TaskSummary['execution']
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  if (!sameAttempt(previous.current, next.current)) return false
  if (previous.attempts === next.attempts) return true
  if (previous.attempts.length !== next.attempts.length) return false
  for (let index = 0; index < previous.attempts.length; index += 1) {
    if (!sameAttempt(previous.attempts[index]!, next.attempts[index]!)) return false
  }
  return true
}

function sameFollowUp(
  previous: NonNullable<TaskSummary['followUps']>[number],
  next: NonNullable<TaskSummary['followUps']>[number]
): boolean {
  return (
    previous === next ||
    (previous.id === next.id &&
      previous.title === next.title &&
      previous.dueAt === next.dueAt &&
      previous.state === next.state &&
      previous.author === next.author &&
      previous.scheduledByUserId === next.scheduledByUserId &&
      previous.createdAt === next.createdAt &&
      previous.firedAt === next.firedAt &&
      previous.intentId === next.intentId)
  )
}

function sameFollowUps(
  previous: TaskSummary['followUps'],
  next: TaskSummary['followUps']
): boolean {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (!sameFollowUp(previous[index]!, next[index]!)) return false
  }
  return true
}

function sameJob(previous: TaskSummary['job'], next: TaskSummary['job']): boolean {
  return (
    previous === next ||
    (!!previous &&
      !!next &&
      previous.intentId === next.intentId &&
      previous.delegationId === next.delegationId &&
      previous.role === next.role &&
      previous.state === next.state)
  )
}

function sameConversation(
  previous: TaskSummary['conversation'],
  next: TaskSummary['conversation']
): boolean {
  return (
    previous === next ||
    (!!previous &&
      !!next &&
      previous.channelId === next.channelId &&
      previous.messageId === next.messageId &&
      previous.threadRootMessageId === next.threadRootMessageId)
  )
}

function sameCreator(previous: TaskSummary['creator'], next: TaskSummary['creator']): boolean {
  return (
    previous === next ||
    (!!previous && !!next && previous.kind === next.kind && previous.userId === next.userId)
  )
}

/**
 * Whether a refreshed TaskSummary is exactly what the board's row already
 * holds. A refetch returns fresh objects even when nothing changed; every field
 * is compared because the row's item is also what its actions hand on, and
 * optimistic lane changes arrive without a version bump.
 */
export function sameTaskSummary(previous: TaskSummary, next: TaskSummary): boolean {
  if (previous === next) return true
  return (
    previous.agentId === next.agentId &&
    sameStrings(previous.artifactRefs, next.artifactRefs) &&
    previous.controlPlaneExecutionRef === next.controlPlaneExecutionRef &&
    previous.controlPlaneWorkflowRef === next.controlPlaneWorkflowRef &&
    sameExecution(previous.execution, next.execution) &&
    sameConversation(previous.conversation, next.conversation) &&
    previous.createdAt === next.createdAt &&
    sameCreator(previous.creator, next.creator) &&
    sameStrings(previous.dependencyIds, next.dependencyIds) &&
    sameStrings(previous.archivedDependencyIds, next.archivedDependencyIds) &&
    sameFollowUps(previous.followUps, next.followUps) &&
    previous.id === next.id &&
    sameJob(previous.job, next.job) &&
    previous.kind === next.kind &&
    previous.lifecycleState === next.lifecycleState &&
    previous.objective === next.objective &&
    previous.objectiveContentRefId === next.objectiveContentRefId &&
    previous.priority === next.priority &&
    previous.projectId === next.projectId &&
    previous.readOnly === next.readOnly &&
    previous.title === next.title &&
    previous.unopened === next.unopened &&
    previous.updatedAt === next.updatedAt &&
    previous.version === next.version &&
    previous.workspaceId === next.workspaceId
  )
}

type ProjectionCache = { order?: Map<string, number> }
const projectionCaches = new WeakMap<TaskListProjection, ProjectionCache>()

function lazyProjection(
  source: readonly TaskSummary[],
  tasks: readonly TaskSummary[],
  cache: ProjectionCache = {}
): TaskListProjection {
  const projection: TaskListProjection = {
    source,
    tasks,
    get orderById() {
      if (!cache.order) {
        cache.order = new Map()
        for (let index = 0; index < tasks.length; index += 1) {
          cache.order.set(tasks[index]!.id, index)
        }
      }
      return cache.order
    },
  }
  projectionCaches.set(projection, cache)
  return projection
}

/**
 * Projects the board's tasks in one pass, keeping the previous projection when
 * an unchanged refresh has the same tasks in the same order. When a task
 * changed in place, unchanged rows keep their previous objects so only the
 * changed card and lane projection do work.
 */
export function projectTaskList(
  previous: TaskListProjection | undefined,
  next: readonly TaskSummary[]
): TaskListProjection {
  if (previous && previous.source === next) return previous
  if (!previous) {
    const active: TaskSummary[] = []
    for (let index = 0; index < next.length; index += 1) {
      const task = next[index]!
      if (task.lifecycleState !== 'archived') active.push(task)
    }
    return lazyProjection(next, active)
  }
  if (previous.source.length === next.length) {
    const cache = projectionCaches.get(previous)
    let positional = true
    let firstChanged = -1
    let active: TaskSummary[] | undefined
    let activeBefore = 0
    let priorActiveIndex = 0
    let sameActiveRefs = true
    let sameActiveOrder = true
    for (let index = 0; index < next.length; index += 1) {
      const before = previous.source[index]!
      const after = next[index]!
      if (before !== after && before.id !== after.id) {
        positional = false
        break
      }
      const unchanged = before === after || sameTaskSummary(before, after)
      if (firstChanged < 0 && unchanged) {
        if (before.lifecycleState !== 'archived') activeBefore += 1
        continue
      }
      if (firstChanged < 0) {
        firstChanged = index
        active = []
        for (let prior = 0; prior < activeBefore; prior += 1) {
          active.push(previous.tasks[prior]!)
        }
        priorActiveIndex = activeBefore
      }
      const beforeActive = before.lifecycleState !== 'archived'
      const priorActive = beforeActive ? previous.tasks[priorActiveIndex] : undefined
      if (beforeActive) priorActiveIndex += 1
      // A changed active task is new; an unchanged one keeps the row's object
      // even when an earlier refetch adopted fresh source objects.
      const kept = unchanged && priorActive ? priorActive : unchanged ? before : after
      if (kept.lifecycleState === 'archived') continue
      if (previous.tasks[active!.length] !== kept) sameActiveRefs = false
      if (cache?.order && previous.tasks[active!.length]?.id !== kept.id) sameActiveOrder = false
      active!.push(kept)
    }
    if (positional) {
      if (firstChanged < 0) {
        // Keep the rows and lane projection, but adopt the fresh source list so
        // the next change compares against the objects the parent now holds.
        return lazyProjection(next, previous.tasks, cache)
      }
      if (active!.length !== previous.tasks.length) {
        sameActiveRefs = false
        sameActiveOrder = false
      }
      return lazyProjection(
        next,
        sameActiveRefs ? previous.tasks : active!,
        cache && sameActiveOrder ? cache : undefined
      )
    }
  }
  const byId = new Map<string, TaskSummary>()
  for (let index = 0; index < previous.source.length; index += 1) {
    const task = previous.source[index]!
    byId.set(task.id, task)
  }
  const active: TaskSummary[] = []
  for (let index = 0; index < next.length; index += 1) {
    const task = next[index]!
    const prior = byId.get(task.id)
    const kept = prior && sameTaskSummary(prior, task) ? prior : task
    if (kept.lifecycleState !== 'archived') active.push(kept)
  }
  return lazyProjection(next, active)
}

export type LaneTask = Pick<TaskSummary, 'id' | 'lifecycleState'>

type LaneStat = {
  total: number
  shown: number
  limit: number
  lastId: string
}

export type LaneBase<T extends LaneTask> = Readonly<{
  window: TaskLaneWindow<T>
  visible: readonly T[]
  stats: ReadonlyMap<string, LaneStat>
}>

type LaneBaseCache<T extends LaneTask> = {
  shownIds?: Set<string>
  shownOrders?: number[]
} & LaneBase<T>

type LaneLookup<T extends LaneTask> = Readonly<{
  tasks: () => readonly T[]
  orderById: () => ReadonlyMap<string, number>
  isVisible: (task: T) => boolean
}>

const sameLaneWindow = <T extends LaneTask>(
  previous: TaskLaneWindow<T>,
  next: TaskLaneWindow<T>
): boolean => {
  if (previous === next) return true
  if (
    previous.tasks.length !== next.tasks.length ||
    previous.laneTotals.size !== next.laneTotals.size ||
    previous.laneEnds.size !== next.laneEnds.size
  )
    return false
  for (let index = 0; index < previous.tasks.length; index += 1) {
    if (previous.tasks[index] !== next.tasks[index]) return false
  }
  for (const [lane, total] of previous.laneTotals) {
    if (next.laneTotals.get(lane) !== total) return false
  }
  for (const id of previous.laneEnds) {
    if (!next.laneEnds.has(id)) return false
  }
  return true
}

const KEEP_SCAN_THRESHOLD = 128

/** The first page of each lane in one pass over the visible tasks. */
export function projectTaskLanes<T extends LaneTask>(
  visible: readonly T[],
  limit: (lane: string) => number
): LaneBase<T> {
  const laneTotals = new Map<string, number>()
  const stats = new Map<string, LaneStat>()
  const shown: T[] = []
  for (let index = 0; index < visible.length; index += 1) {
    const task = visible[index]!
    const lane = task.lifecycleState
    let stat = stats.get(lane)
    if (!stat) {
      stat = { total: 0, shown: 0, limit: limit(lane), lastId: '' }
      stats.set(lane, stat)
    }
    const count = stat.total
    stat.total = count + 1
    laneTotals.set(lane, count + 1)
    if (count < stat.limit) {
      shown.push(task)
      stat.shown += 1
      stat.lastId = task.id
    }
  }
  const laneEnds = new Set<string>()
  for (const stat of stats.values()) {
    if (stat.total > stat.shown) laneEnds.add(stat.lastId)
  }
  return {
    window: { tasks: shown, laneTotals, laneEnds },
    visible,
    stats,
  }
}

/**
 * Adds the opened and moved cards that fall past their lane's page to the base
 * projection, in their original board order, without rescanning the full task
 * list or building lookup indexes for ordinary selections. The lane end markers
 * follow the last card that is actually mounted.
 */
export function retainLaneCards<T extends LaneTask>(
  baseInput: LaneBase<T>,
  pinned: ReadonlySet<string>,
  selectedId: string | null,
  lookup: LaneLookup<T>,
  previous?: TaskLaneWindow<T>
): TaskLaneWindow<T> {
  if (pinned.size === 0 && !selectedId) return baseInput.window
  const base = baseInput as LaneBaseCache<T>
  if (!base.shownIds) {
    const ids = new Set<string>()
    for (const task of base.window.tasks) ids.add(task.id)
    base.shownIds = ids
  }
  const shownIds = base.shownIds
  const extras: { order: number; task: T }[] = []
  const considerTask = (task: T) => {
    if (shownIds.has(task.id)) return
    if (task.lifecycleState === 'archived' || !lookup.isVisible(task)) return
    const order = lookup.orderById().get(task.id)
    if (order === undefined) return
    extras.push({ order, task })
  }
  if (pinned.size > KEEP_SCAN_THRESHOLD) {
    for (const task of base.visible) {
      if (pinned.has(task.id) || task.id === selectedId) considerTask(task)
    }
  } else {
    let active: readonly T[] | undefined
    let orders: ReadonlyMap<string, number> | undefined
    const considerId = (id: string) => {
      if (shownIds.has(id)) return
      orders ??= lookup.orderById()
      const order = orders.get(id)
      if (order === undefined) return
      active ??= lookup.tasks()
      const task = active[order]
      if (!task || task.id !== id) return
      if (task.lifecycleState === 'archived' || !lookup.isVisible(task)) return
      extras.push({ order, task })
    }
    for (const id of pinned) considerId(id)
    if (selectedId && !pinned.has(selectedId)) considerId(selectedId)
  }
  if (extras.length === 0) return baseInput.window
  if (extras.length > 1) extras.sort((left, right) => left.order - right.order)

  let baseOrders = base.shownOrders
  if (!baseOrders) {
    const orders = lookup.orderById()
    baseOrders = base.window.tasks.map((task) => orders.get(task.id) ?? -1)
    base.shownOrders = baseOrders
  }
  const baseTasks = base.window.tasks
  const tasks: T[] = []
  let baseIndex = 0
  let extraIndex = 0
  while (baseIndex < baseTasks.length && extraIndex < extras.length) {
    if (baseOrders[baseIndex]! < extras[extraIndex]!.order) {
      tasks.push(baseTasks[baseIndex]!)
      baseIndex += 1
    } else {
      tasks.push(extras[extraIndex]!.task)
      extraIndex += 1
    }
  }
  while (baseIndex < baseTasks.length) {
    tasks.push(baseTasks[baseIndex]!)
    baseIndex += 1
  }
  while (extraIndex < extras.length) {
    tasks.push(extras[extraIndex]!.task)
    extraIndex += 1
  }

  const overlays = new Map<string, { shown: number; lastId: string }>()
  for (const extra of extras) {
    const lane = extra.task.lifecycleState
    const stat = base.stats.get(lane)
    if (!stat) continue
    const overlay = overlays.get(lane)
    if (overlay) {
      overlay.shown += 1
      overlay.lastId = extra.task.id
    } else {
      overlays.set(lane, { shown: stat.shown + 1, lastId: extra.task.id })
    }
  }
  const laneEnds = new Set<string>()
  for (const [lane, stat] of base.stats) {
    const overlay = overlays.get(lane)
    if (stat.total > (overlay?.shown ?? stat.shown)) laneEnds.add(overlay?.lastId ?? stat.lastId)
  }
  const next: TaskLaneWindow<T> = { tasks, laneTotals: base.window.laneTotals, laneEnds }
  return previous && sameLaneWindow(previous, next) ? previous : next
}

export function sameLaneTotals(
  previous: ReadonlyMap<string, number>,
  next: ReadonlyMap<string, number>
): boolean {
  if (previous === next) return true
  if (previous.size !== next.size) return false
  for (const [lane, total] of previous) {
    if (next.get(lane) !== total) return false
  }
  return true
}

export function sameTaskIdSet(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (previous === next) return true
  if (previous.size !== next.size) return false
  for (const id of previous) {
    if (!next.has(id)) return false
  }
  return true
}

export function sameTaskSequence<T>(previous: readonly T[], next: readonly T[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}
