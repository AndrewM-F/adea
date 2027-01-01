import type { AgentSummary, ProjectSummary, TaskSummary } from '@adea-ai/types'
import { slotContribution } from '@adea-ai/app-sdk/registry'
import { Play, Plus, Search } from '@lucide/solid'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { Dynamic } from '@solidjs/web'

import { createNoticeToast, notifyError } from '@adea-ai/app-ui/lib/notify'
import { Avatar, AvatarFallback, initialsFrom } from '@adea-ai/ui/components/ui/avatar'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import {
  Board,
  BoardCardBody,
  BoardCardTrigger,
  type BoardColumn,
  type BoardMove,
} from '@adea-ai/ui/components/ui/board'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { badgeIcon, KanbanCardTree } from './kanban-card-tree'
import { keyedRows, type KeyedRow } from './keyed-rows'
import { createLazyModule } from './lazy-module'
import { createLazyModuleRequest } from './lazy-module-request'
import type { PrivateContentResolver } from './platform'
import { TaskObjective } from './private-task-objective'
import { ProjectIcon } from './project-icon'
import { cancelTaskBackgroundLease } from './task-background-lease'
import type { TaskLaneWindow } from './task-board-window'
import { TASK_LANE_PAGE, taskSearchText } from './task-board-window'
import type { TaskRunNote } from './task-run-notes'
import type { TaskDraft, TaskPanel } from './task-detail'
import { taskDrafts } from './task-drafts'
import {
  kindOptions,
  laneFor,
  priorityOptions,
  taskLanes,
  validTransitions,
  type TaskState,
} from './task-presentation'
import {
  projectTaskLanes,
  projectTaskList,
  retainLaneCards,
  sameLaneTotals,
  sameTaskIdSet,
  sameTaskSequence,
  sameTaskSummary,
  type TaskListProjection,
} from './task-board-projection'
import { editableTaskProjects } from './task-write-access'
import { useViewActive } from './view-active'

type Props = Readonly<{
  agents: readonly AgentSummary[]
  busy: boolean
  onArchive: (task: TaskSummary) => Promise<void>
  onAssign: (task: TaskSummary, agentId: string | null) => Promise<void>
  onCancel: (task: TaskSummary) => Promise<void>
  onComplete: (task: TaskSummary) => Promise<void>
  onCreate: (
    input: Readonly<{
      kind?: TaskSummary['kind']
      objective: string
      priority: TaskSummary['priority']
      projectId?: string
      title: string
    }>,
    requestKey: string
  ) => Promise<void>
  onDependencies: (task: TaskSummary, dependencyIds: readonly string[]) => Promise<void>
  onMoveProject: (task: TaskSummary, projectId: string | null) => Promise<void>
  onOpenConversation: (task: TaskSummary) => void
  onQueue: (task: TaskSummary) => Promise<void>
  /** Reads one task by its id: the list is bounded, so one that left it may still be there. */
  onReadTask?: (taskId: string) => Promise<TaskSummary>
  onReview: (task: TaskSummary) => Promise<void>
  onSelect: (taskId: string | null) => void
  onStart: (task: TaskSummary) => Promise<void>
  onUpdate: (
    task: TaskSummary,
    update: Readonly<{
      kind?: TaskSummary['kind']
      objective?: string
      priority?: TaskSummary['priority']
      title?: string
    }>
  ) => Promise<void>
  privateContent?: PrivateContentResolver
  projects: readonly ProjectSummary[]
  /** What the lead is doing with a task, when the board runs beside it. */
  runNote?: (taskId: string) => TaskRunNote | undefined
  /**
   * Whether a task the lead finished waits in In review, and how to change it. Shown only when
   * the board runs beside the lead.
   */
  review?: Readonly<{ required: () => boolean; onChange: (required: boolean) => void }>
  selectedTaskId: string | null
  /** Whether another board shows in place of this one, so a task selected elsewhere is for it. */
  handsOver?: () => boolean
  tasks: readonly TaskSummary[]
  /** The person changes tasks only in the projects they edit (`WorkspaceSummary.tasksReadOnly`). */
  tasksReadOnly?: boolean
  /** Whose New task draft this is. */
  workspaceId?: string
}>

// The panel and its form controls are off the board's static graph: they load
// when a task is created or opened, so showing the board downloads neither.
const taskPanelModule = createLazyModule(() =>
  import('./task-detail').then((module) => module.TaskPanel)
)

/** The lanes where Octy's runner holds a task, so its note on the card still says something true. */
const RUN_NOTE_STATES = new Set<TaskSummary['lifecycleState']>(['queued', 'in_progress'])

type PriorityOption = (typeof priorityOptions)[number]
type KindOption = (typeof kindOptions)[number]
const priorityOptionByValue = {} as Record<TaskSummary['priority'], PriorityOption>
for (const option of priorityOptions) priorityOptionByValue[option.value] = option
const kindOptionByValue = {} as Record<TaskSummary['kind'], KindOption>
for (const option of kindOptions) kindOptionByValue[option.value] = option
const taskPriorityOption = (priority: TaskSummary['priority']): PriorityOption =>
  priorityOptionByValue[priority] ?? priorityOptions[2]!
const taskKindOption = (kind: TaskSummary['kind'] | undefined): KindOption =>
  kindOptionByValue[kind ?? 'feature'] ?? kindOptions[0]!

type RunNoteSummary = Readonly<{ title: string; text: string }>
const EMPTY_RUN_NOTES: ReadonlyMap<string, RunNoteSummary> = new Map()
const sameRunNotes = (
  previous: ReadonlyMap<string, RunNoteSummary>,
  next: ReadonlyMap<string, RunNoteSummary>
) => {
  if (previous === next) return true
  if (previous.size !== next.size) return false
  for (const [id, note] of previous) {
    const other = next.get(id)
    if (!other || other.title !== note.title || other.text !== note.text) return false
  }
  return true
}

const cardTrigger = (card: HTMLElement | undefined) =>
  card?.querySelector<HTMLElement>('[data-slot="board-card-trigger"]') ?? undefined

const taskMatches = (
  task: TaskSummary,
  filter: string,
  agents: ReadonlyMap<string, string>,
  projects: ReadonlyMap<string, string>
) => {
  if (taskSearchText(task).includes(filter)) return true
  const agent = task.agentId ? agents.get(task.agentId) : undefined
  if (agent?.includes(filter)) return true
  const project = task.projectId ? projects.get(task.projectId) : undefined
  return project?.includes(filter) ?? false
}

export function TaskBoard(props: Props) {
  // The board releases any post-close background repair when it unmounts.
  // Solid disposes parent cleanups before child ones, so a lease created by a
  // panel closing during this same unmount is created after this cancel runs;
  // that lease is bounded by the frame's own lifetime (it ends when the frame
  // is replaced), which is what keeps it from outliving the surface.
  onCleanup(() => cancelTaskBackgroundLease())
  // A board kept mounted behind another view has left as surely as an unmounted one: its repair
  // ends with it, so a later view's own modal state is never undone by an observer it cannot see.
  const viewActive = useViewActive()
  // Follows `viewActive` from the effect below: the lease ends before the panel closes, whose own
  // cleanup then restores the page behind it.
  const [showing, setShowing] = createSignal(untrack(viewActive))
  // The task this board's own card opened.
  let openedTaskId: string | undefined
  createEffect(
    viewActive,
    (active) => {
      setShowing(active)
      if (active) return
      cancelTaskBackgroundLease()
      // The panel is modal over the whole window, so it does not outlast the board's turn there.
      setCreating(false)
      const selectedId = props.selectedTaskId
      if (selectedId && (selectedId === openedTaskId || !props.handsOver?.())) props.onSelect(null)
      openedTaskId = undefined
    },
    { defer: true }
  )
  const [creating, setCreating] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [boardError, setBoardError] = createSignal<string | null>(null)
  // A failed load, start or move is a toast; the board keeps its place.
  createNoticeToast(boardError, { key: 'task-board-error' })
  // One pass over the task list keeps active rows, id lookup and active order; an
  // unchanged refresh keeps the previous projection and all its derived work.
  const taskProjection = createMemo<TaskListProjection>((previous) =>
    projectTaskList(previous, props.tasks)
  )
  const taskOrder = createMemo(() => taskProjection().orderById)
  const boardTasks = createMemo(() => taskProjection().tasks)
  const selected = createMemo(() => {
    if (!showing()) return undefined
    const taskId = props.selectedTaskId
    if (!taskId) return undefined
    const order = taskOrder().get(taskId)
    if (order !== undefined) return boardTasks()[order]
    return taskProjection().source.find((task) => task.id === taskId)
  })
  // The task a failed save brings back, which may have left the list since.
  const [returning, setReturning] = createSignal<TaskSummary>()
  // A task can leave the list under an open panel, which then finds out why.
  const openedTask = createMemo<TaskSummary | undefined>((last) => {
    if (!showing()) return undefined
    return (
      selected() ?? [last, returning()].find((task) => task && task.id === props.selectedTaskId)
    )
  })
  // They outlast the board, since the answer to a write can come after the person left it.
  const drafts = taskDrafts()
  const newTaskKey = untrack(() => `new:${props.workspaceId ?? ''}`)
  let unmounted = false
  onCleanup(() => {
    unmounted = true
  })
  // A board that was left shows nothing itself.
  const reportFailure = (message: string) =>
    unmounted ? notifyError(message, { key: 'task-board-error' }) : setBoardError(message)
  const restoreEdit = (message: string, task: TaskSummary) => {
    if (unmounted || !showing() || creating() || props.selectedTaskId)
      return void reportFailure(`${message} Reopen “${task.title}” to get your edits back.`)
    setBoardError(message)
    setReturning(task)
    openedTaskId = task.id
    props.onSelect(task.id)
  }
  // A function argument is a compute, so the component is returned from one.
  const [panel, setPanel] = createSignal<typeof TaskPanel | undefined>(() =>
    taskPanelModule.current()
  )
  // The element focused when the person asked for a panel. The panel loads
  // asynchronously and focus can move meanwhile, so the request records it and
  // the next panel to mount takes it; a panel opened without a request (a
  // deep link) restores to whatever was focused when it mounted.
  let opener: HTMLElement | undefined
  const requestPanel = () => {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  }
  const takeOpener = () => {
    const element = opener
    opener = undefined
    return element
  }
  // Track the actual request, not just whether any panel is wanted: switching
  // tasks while the shared import is pending must invalidate the old handler.
  const panelRequest = createMemo(() =>
    creating() ? 'create' : selected() ? `edit:${selected()!.id}` : undefined
  )
  createLazyModuleRequest({
    request: panelRequest,
    current: panel,
    load: taskPanelModule.load,
    onLoad: (component) => setPanel(() => component),
    onError: () => {
      opener = undefined
      setCreating(false)
      props.onSelect(null)
      setBoardError('Couldn’t load task details. Reload.')
    },
  })
  const dropActions: Partial<Record<TaskState, (task: TaskSummary) => Promise<void>>> = {
    cancelled: props.onCancel,
    completed: props.onComplete,
    in_progress: props.onStart,
    in_review: props.onReview,
    queued: props.onQueue,
  }

  // Lookup and lower-cased search maps are separate so a board with no filter never formats names.
  const agentById = createMemo(() => {
    const byId = new Map<string, AgentSummary>()
    for (const agent of props.agents) byId.set(agent.id, agent)
    return byId
  })
  const projectById = createMemo(() => {
    const byId = new Map<string, ProjectSummary>()
    for (const project of props.projects) byId.set(project.id, project)
    return byId
  })
  // Search names are only lower-cased when a filter is active, and once per list change.
  let agentSearch:
    | Readonly<{ list: readonly AgentSummary[]; names: ReadonlyMap<string, string> }>
    | undefined
  const agentNames = () => {
    if (agentSearch?.list !== props.agents) {
      const names = new Map<string, string>()
      for (const agent of props.agents) names.set(agent.id, agent.name.toLowerCase())
      agentSearch = { list: props.agents, names }
    }
    return agentSearch.names
  }
  let projectSearch:
    | Readonly<{ list: readonly ProjectSummary[]; names: ReadonlyMap<string, string> }>
    | undefined
  const projectNames = () => {
    if (projectSearch?.list !== props.projects) {
      const names = new Map<string, string>()
      for (const project of props.projects) names.set(project.id, project.name.toLowerCase())
      projectSearch = { list: props.projects, names }
    }
    return projectSearch.names
  }
  const needle = createMemo(() => query().trim().toLowerCase())
  const visibleTasks = createMemo(() => {
    const filter = needle()
    if (!filter) return boardTasks()
    const agents = agentNames()
    const projects = projectNames()
    return boardTasks().filter((task) => taskMatches(task, filter, agents, projects))
  })
  // A filter that would hide the task just made is cleared, so the person sees it land.
  const createTask: Props['onCreate'] = async (input, requestKey) => {
    const before = new Set(props.tasks.map(({ id }) => id))
    await props.onCreate(input, requestKey)
    const filter = needle()
    const created = props.tasks.find(({ id, title }) => !before.has(id) && title === input.title)
    if (filter && created && !taskMatches(created, filter, agentNames(), projectNames()))
      setQuery('')
  }
  // Each lane mounts a page of cards and the next page when its last card nears view. A card the
  // person is acting on (the open task, one just moved) stays mounted wherever it lands.
  const [laneLimits, setLaneLimits] = createSignal<Readonly<Record<string, number>>>({})
  const [pinned, setPinned] = createSignal<ReadonlySet<string>>(new Set())
  const pin = (taskId: string) =>
    setPinned((current) => (current.has(taskId) ? current : new Set(current).add(taskId)))
  // An opened card stays when its panel closes, wherever the panel moved it.
  createEffect(
    () => props.selectedTaskId,
    (taskId) => {
      if (taskId) pin(taskId)
    }
  )
  const baseLanes = createMemo(() => {
    const limits = laneLimits()
    return projectTaskLanes(visibleTasks(), (lane) => limits[lane] ?? TASK_LANE_PAGE)
  })
  const isTaskVisible = (task: TaskSummary) => {
    const filter = needle()
    if (!filter) return task.lifecycleState !== 'archived'
    return taskMatches(task, filter, agentNames(), projectNames())
  }
  const lanes = createMemo<TaskLaneWindow<TaskSummary>>((previous) =>
    retainLaneCards(
      baseLanes(),
      pinned(),
      props.selectedTaskId,
      {
        tasks: () => boardTasks(),
        orderById: () => taskOrder(),
        isVisible: isTaskVisible,
      },
      previous
    )
  )
  const laneTotals = createMemo(() => lanes().laneTotals, { equals: sameLaneTotals })
  const laneEnds = createMemo(() => lanes().laneEnds, { equals: sameTaskIdSet })
  const shownTasks = createMemo(() => lanes().tasks, { equals: sameTaskSequence })
  const showMore = (lane: string) =>
    setLaneLimits((current) => ({
      ...current,
      [lane]: (current[lane] ?? TASK_LANE_PAGE) + TASK_LANE_PAGE,
    }))
  // Board's <For> sees stable wrappers even when the server returns fresh task
  // objects, so card DOM and focus survive a refetch. A field-level comparison
  // still pushes every real change through, including an optimistic lane move
  // that carries no version bump, while an equal refetch updates no card.
  const taskRows = keyedRows(
    () => shownTasks(),
    (task) => task.id,
    (previous, next) => sameTaskSummary(previous, next)
  )
  // The app (most recently installed) that redraws the cards, if any.
  const cardTree = createMemo(() => slotContribution('kanban.card'))
  const boardColumns = createMemo<BoardColumn[]>((previous) => {
    const totals = laneTotals()
    if (previous && previous.length === taskLanes.length) {
      let changed = false
      for (let index = 0; index < taskLanes.length; index += 1) {
        const lane = taskLanes[index]!
        if (previous[index]!.count !== (totals.get(lane.id) ?? 0)) {
          changed = true
          break
        }
      }
      if (!changed) return previous
      const next: BoardColumn[] = []
      for (let index = 0; index < taskLanes.length; index += 1) {
        const lane = taskLanes[index]!
        const count = totals.get(lane.id) ?? 0
        const before = previous[index]!
        next.push(before.count === count ? before : { ...lane, count })
      }
      return next
    }
    return taskLanes.map((lane) => ({ ...lane, count: totals.get(lane.id) ?? 0 }))
  })

  let frame: HTMLElement | undefined
  const cardElement = (taskId: string) =>
    frame?.querySelector(`[data-task-card="${taskId}"]`)?.closest<HTMLElement>('article') ??
    undefined

  // A card that changes lane is drawn anew there. The Board carries focus along for its own moves;
  // for any other (Start, a refused move, someone else's) it follows here instead of dropping to
  // the page. It never scrolls: the card may land in a lane the person is not looking at.
  let focused: Readonly<{ taskId: string; card: HTMLElement; trigger: boolean }> | undefined
  const trackFocus = (event: FocusEvent) => {
    const target = event.target as HTMLElement
    const card = target.closest<HTMLElement>('article') ?? undefined
    const taskId = card?.querySelector<HTMLElement>('[data-task-card]')?.dataset.taskCard
    focused = card && taskId ? { taskId, card, trigger: target === cardTrigger(card) } : undefined
  }
  const releaseFocus = () => {
    const left = focused
    // A card taken out of the page also reports focus leaving; its focus is still to follow.
    queueMicrotask(() => {
      if (focused === left && left?.card.isConnected && !left.card.matches(':focus-within'))
        focused = undefined
    })
  }
  createEffect(
    () => shownTasks(),
    () => {
      if (!focused || focused.card.isConnected || document.activeElement !== document.body) return
      const card = cardElement(focused.taskId)
      // Gone from the board: a card that comes back later has no claim on focus.
      if (!card) {
        focused = undefined
        return
      }
      const target = focused.trigger ? cardTrigger(card) : card
      target?.focus({ preventScroll: true })
    }
  )

  // A card's own note names no task and arrives with its text, so the board says each new one here.
  const runNotes = createMemo<ReadonlyMap<string, RunNoteSummary>>((previous) => {
    const noteFor = props.runNote
    if (!noteFor) return EMPTY_RUN_NOTES
    let said: Map<string, RunNoteSummary> | undefined
    for (const { id, lifecycleState, title } of boardTasks()) {
      if (!RUN_NOTE_STATES.has(lifecycleState)) continue
      const note = noteFor(id)
      if (!note) continue
      const prior = previous?.get(id)
      const entry =
        prior && prior.title === title && prior.text === note.text
          ? prior
          : { title, text: note.text }
      said ??= new Map()
      said.set(id, entry)
    }
    const next = said ?? EMPTY_RUN_NOTES
    return previous && sameRunNotes(previous, next) ? previous : next
  })
  const [runNews, setRunNews] = createSignal('')
  createEffect(runNotes, (now, before) => {
    if (!before) return
    const news: string[] = []
    for (const [id, note] of now) {
      if (before.get(id)?.text !== note.text) news.push(`${note.title}: ${note.text}`)
    }
    if (news.length > 0) setRunNews(news.join(' '))
    else if (now.size === 0) setRunNews('')
  })

  // Moves of one task are sent in order, and each names its own lane. So only the last one made
  // says whether the card got where the person put it.
  const lastMove = new Map<string, symbol>()
  const trackMove = async (task: TaskSummary, action: () => Promise<void>, failure: string) => {
    const move = Symbol()
    lastMove.set(task.id, move)
    setBoardError(null)
    pin(task.id)
    try {
      await action()
    } catch {
      if (lastMove.get(task.id) === move) setBoardError(failure)
    } finally {
      if (lastMove.get(task.id) === move) lastMove.delete(task.id)
    }
  }

  // Cards whose Start is on its way. Another card's write never holds one back.
  const starting = new Set<string>()
  const queueFromCard = async (task: TaskSummary, event: MouseEvent) => {
    // The second click of a double-click lands on the next card, which moved up into its place.
    if (event.detail > 1 || starting.has(task.id)) return
    starting.add(task.id)
    await trackMove(task, () => props.onQueue(task), 'Couldn’t start this task. Try again.')
    starting.delete(task.id)
  }

  const canCreate = createMemo(
    () => editableTaskProjects(props.tasksReadOnly, props.projects)?.length !== 0
  )

  const canMoveTask = (entry: KeyedRow<TaskSummary>, from: string, to: string) => {
    const task = entry.item()
    return (
      !task.readOnly &&
      task.lifecycleState === from &&
      Boolean(dropActions[to as TaskState]) &&
      validTransitions[task.lifecycleState].includes(to as TaskState)
    )
  }

  const moveTask = async ({ itemId, from, to }: BoardMove) => {
    const order = taskOrder().get(itemId)
    const task = order === undefined ? undefined : boardTasks()[order]
    if (!task) return
    const action = dropActions[to as TaskState]
    // The server owns transition validity; this check prevents stale board
    // state from sending an action that no longer matches the rendered lane.
    if (
      task.readOnly ||
      task.lifecycleState !== from ||
      !action ||
      !validTransitions[task.lifecycleState].includes(to as TaskState)
    )
      return
    await trackMove(task, () => action(task), 'Couldn’t move this task. Try again.')
  }

  const openTask = (taskId: string) => {
    requestPanel()
    setCreating(false)
    setBoardError(null)
    openedTaskId = taskId
    props.onSelect(taskId)
  }

  return (
    // The page around the board is already the landmark named Kanban.
    <div
      ref={(element) => (frame = element)}
      class="conventional-kanban"
      onFocusIn={trackFocus}
      onFocusOut={releaseFocus}
    >
      <header class="conventional-kanban__toolbar">
        <div class="conventional-kanban__heading">
          <Heading as="h1" size="card">
            Kanban
          </Heading>
          <span class="text-xs text-muted-foreground tabular-nums" aria-label={taskCountLabel()}>
            {boardTasks().length}
          </span>
        </div>
        <InputGroup class="w-full max-w-72">
          <InputGroupAddon>
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            placeholder="Filter tasks"
            aria-label="Filter tasks"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        </InputGroup>
        <Show when={query()}>
          <span class="conventional-kanban__filter-result" aria-hidden="true">
            {visibleTasks().length} of {boardTasks().length}
          </span>
        </Show>
        {/* Always here: a status that arrives with its text is often not announced. */}
        <span class="sr-only" role="status" data-board-filter-result="">
          {query() ? `${visibleTasks().length} of ${taskCountLabel()}` : ''}
        </span>
        <span class="sr-only" role="status" data-board-run-news="">
          {runNews()}
        </span>
        <Show when={props.review}>
          {(review) => (
            <div class="conventional-kanban__review ms-auto">
              <Switch
                checked={review().required()}
                onChange={(checked: boolean) => review().onChange(checked)}
                aria-label="Review first: Octy’s work waits for you before it is completed"
                children={false}
              />
              <span aria-hidden="true">Review first</span>
            </div>
          )}
        </Show>
        <Show when={canCreate()}>
          <Button
            type="button"
            class={props.review ? undefined : 'ms-auto'}
            onClick={() => {
              requestPanel()
              setBoardError(null)
              props.onSelect(null)
              setCreating(true)
            }}
          >
            <Plus aria-hidden="true" />
            New task
          </Button>
        </Show>
      </header>
      <Board
        columns={boardColumns()}
        items={taskRows()}
        // The row's key, not `entry.item().id`: the board reads the id where it tracks a card's drag
        // state, so reading the task there re-rendered the card (and dropped its focus) on every
        // new task object, a save or a refetch.
        itemId={(entry) => entry.key}
        itemColumn={(entry) => entry.item().lifecycleState}
        canDrop={canMoveTask}
        onMove={(move) => void moveTask(move)}
        label="Task board"
        itemLabel={(entry) => entry.item().title}
        collapseEmpty
        class="h-full flex-1"
        emptyColumn={(column) =>
          query()
            ? 'No matching tasks'
            : column.id === 'created'
              ? 'New tasks start here'
              : 'No tasks'
        }
      >
        {(entry) => {
          const task = entry.item
          const priority = () => taskPriorityOption(task().priority)
          const kind = () => taskKindOption(task().kind)
          const project = () =>
            task().projectId ? projectById().get(task().projectId!) : undefined
          const agentName = () =>
            task().agentId ? (agentById().get(task().agentId!)?.name ?? 'Unavailable agent') : null
          // An app's `kanban.card` tree, when one is installed, draws the card instead (its data
          // and the board's own actions only: kanban-card-tree.tsx).
          const customCard = (custom: () => NonNullable<ReturnType<typeof cardTree>>) => (
            <BoardCardBody class="grid-cols-1">
              <Show when={laneEnds().has(entry.key)}>
                <LaneEnd onVisible={() => showMore(task().lifecycleState)} />
              </Show>
              <KanbanCardTree
                app={custom().app.id}
                taskId={entry.key}
                tree={custom().tree}
                card={{
                  field: (name) => {
                    switch (name) {
                      case 'title':
                        return task().title
                      case 'objective':
                        return task().objective || (task().objectiveContentRefId ? '…' : '')
                      case 'priority':
                        return priority().label
                      case 'kind':
                        return kind().label
                      case 'project':
                        return project()?.name ?? ''
                      case 'assignee':
                        return agentName() ?? ''
                      case 'state':
                        return laneFor(task().lifecycleState)?.label ?? ''
                    }
                  },
                  objective: () => (
                    <TaskObjective privateContent={props.privateContent} task={task()} />
                  ),
                  badge: (name) => {
                    const option = name === 'priority' ? priority() : kind()
                    return { variant: option.badge, icon: badgeIcon(option.Icon) }
                  },
                  canStart: () => task().lifecycleState === 'created' && !task().readOnly,
                  open: () => openTask(task().id),
                  start: (event) => void queueFromCard(task(), event),
                }}
              />
            </BoardCardBody>
          )
          // One `minmax(0, 1fr)` track (`grid-cols-1`): an `auto` track grew to the card's widest
          // line and pushed the priority badge and Start past the card's edge.
          const ownCard = () => (
            <BoardCardBody class="grid-cols-1">
              <Show when={laneEnds().has(entry.key)}>
                <LaneEnd onVisible={() => showMore(task().lifecycleState)} />
              </Show>
              {/* The title has the line to itself, on one line; its priority leads the tags. */}
              <BoardCardTrigger
                aria-haspopup="dialog"
                title={task().title}
                onClick={() => openTask(task().id)}
              >
                {task().title}
              </BoardCardTrigger>
              <Show when={task().objective || task().objectiveContentRefId}>
                <p class="conventional-kanban-card__objective">
                  <TaskObjective privateContent={props.privateContent} task={task()} />
                </p>
              </Show>
              <div class="conventional-kanban-card__tags" data-task-card={entry.key}>
                <Badge variant={priority().badge} aria-label={`Priority: ${priority().label}`}>
                  <Dynamic component={priority().Icon} aria-hidden="true" />
                  {priority().label}
                </Badge>
                <Badge variant={kind().badge} aria-label={`Type: ${kind().label}`}>
                  <Dynamic component={kind().Icon} aria-hidden="true" />
                  {kind().label}
                </Badge>
                <Show when={project()}>
                  {(value) => (
                    <Badge variant="subtle" class="max-w-full" title={value().name}>
                      <ProjectIcon iconKey={value().iconKey} />
                      <span class="min-w-0 truncate">{value().name}</span>
                    </Badge>
                  )}
                </Show>
              </div>
              {/* The runner's note is about a task it holds: one moved back to Planned, or on to
                  review, completed or cancelled, keeps no stale "couldn't start". */}
              <Show when={RUN_NOTE_STATES.has(task().lifecycleState) && props.runNote?.(task().id)}>
                {(run) => (
                  <p class="conventional-kanban-card__run" data-tone={run().tone}>
                    <Show when={run().tone === 'progress'}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    <span class="min-w-0">{run().text}</span>
                  </p>
                )}
              </Show>
              <footer class="conventional-kanban-card__footer">
                <span class="conventional-kanban-card__assignee">
                  <Show when={agentName()} fallback={<span>Unassigned</span>}>
                    {(name) => (
                      <>
                        <Avatar size="xs">
                          <AvatarFallback content={initialsFrom(name())} />
                        </Avatar>
                        <span title={name()}>{name()}</span>
                      </>
                    )}
                  </Show>
                </span>
                <Show when={task().lifecycleState === 'created' && !task().readOnly}>
                  <Button
                    type="button"
                    variant="default"
                    size="xs"
                    class="relative ms-auto"
                    aria-label={`Start ${task().title}`}
                    onClick={(event) => void queueFromCard(task(), event)}
                  >
                    <Play aria-hidden="true" />
                    Start
                  </Button>
                </Show>
              </footer>
            </BoardCardBody>
          )
          return (
            <Show when={cardTree()} fallback={ownCard()}>
              {customCard}
            </Show>
          )
        }}
      </Board>
      <Show when={panel()}>
        {(Panel) => (
          <>
            <Show when={creating()}>
              <Dynamic
                component={Panel()}
                {...props}
                mode="create"
                opener={takeOpener()}
                onClose={() => {
                  drafts.hold(newTaskKey, undefined)
                  setCreating(false)
                }}
                onError={setBoardError}
                onCreate={createTask}
                draft={drafts.get(newTaskKey)}
                onDraft={(draft?: TaskDraft) => drafts.hold(newTaskKey, draft)}
                onSend={(draft: TaskDraft) => drafts.send(newTaskKey, draft)}
                onCreateFailed={(message: string) =>
                  reportFailure(`${message} Open New task to get it back.`)
                }
              />
            </Show>
            {/* Keyed on the task's id, not the task object. The panel's draft is
                initialised once at setup, so a different task must remount it — but
                every write hands back a fresh object for the *same* task, and keying
                on the object remounted the open panel on each one: it flickered shut
                and open on Save. */}
            <Show when={openedTask()?.id} keyed>
              {(taskId) => (
                <Dynamic
                  component={Panel()}
                  {...props}
                  mode="edit"
                  opener={takeOpener()}
                  returnFocus={() => cardTrigger(cardElement(taskId))}
                  task={openedTask()!}
                  unlisted={!selected()}
                  onRead={props.onReadTask}
                  draft={drafts.get(taskId)}
                  onDraft={(draft?: TaskDraft) => drafts.hold(taskId, draft)}
                  onSend={(draft: TaskDraft) => drafts.send(taskId, draft)}
                  onSaveFailed={restoreEdit}
                  onClose={() => {
                    drafts.hold(taskId, undefined)
                    openedTaskId = undefined
                    props.onSelect(null)
                  }}
                  onError={setBoardError}
                />
              )}
            </Show>
          </>
        )}
      </Show>
    </div>
  )

  function taskCountLabel() {
    const count = boardTasks().length
    return `${count} ${count === 1 ? 'task' : 'tasks'}`
  }
}

/**
 * Sits in a lane's last mounted card and asks for the lane's next page once it scrolls within a
 * few cards of view. It watches the lane's own scroller, which is the card's parent.
 */
function LaneEnd(props: { onVisible: () => void }) {
  let marker: HTMLSpanElement | undefined
  onSettled(() => {
    if (!marker || typeof IntersectionObserver === 'undefined') return
    const lane = marker.closest('article')?.parentElement ?? null
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) props.onVisible()
      },
      { root: lane, rootMargin: '0px 0px 600px 0px' }
    )
    observer.observe(marker)
    return () => observer.disconnect()
  })
  return (
    <span
      ref={(element) => (marker = element)}
      aria-hidden="true"
      data-lane-end=""
      class="pointer-events-none absolute bottom-0 h-px w-px"
    />
  )
}
