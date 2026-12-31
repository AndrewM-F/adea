import { leadChildKnownJobs, readLeadChildren } from './lead-child-reads'
import type { ComponentProps, JSX } from '@solidjs/web'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import {
  ApiClientError,
  type ApiAwaitingLeadTurn,
  type ApiFollowedLeadTurnsResponse,
} from '@adea-ai/api-client'
import type { TaskFollowUpCommand, TaskSummary } from '@adea-ai/types'
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { PixelResizeHandle } from '@adea-ai/ui/components/layout/pixel-resize-handle'
import { Button } from '@adea-ai/ui/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import {
  ArrowUp,
  ChevronDown,
  FolderGit2,
  ListFilter,
  Maximize2,
  Minimize2,
  Pause,
  Search,
  X,
} from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Loading, onSettled, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { AGENT_TASKS_OVERLAY_QUERY } from './agent-tasks-layout'
import type { AgentTasksPort } from './agent-tasks-port'
import {
  AGENT_TASKS_MIN_WIDTH,
  agentTasksMaxWidth,
  clampAgentTasksWidth,
  persistAgentTasksWidth,
  readAgentTasksWidth,
} from './agent-tasks-width'
import {
  ApprovalPending,
  ApprovalRequests,
  SpendAlertBanner,
  type ApprovalRequest,
} from './approval-requests'
import type { CortanaProposalView } from './cortana-add-on'
import { CortanaMemoryProposals } from './cortana-memory-proposals'
import { focusDropped, keepFocus } from './keep-focus'
import { registerMessageThreadHost } from './message-thread-host'
import { backgroundWorkNext, backgroundWorkSources } from './background-work-inputs'
import type {
  Automation,
  AutomationsService,
  BackgroundWorkHold,
  SpendAlertNotice,
} from './platform'
import type { AutomationsAgent } from './agent-automations-agent'
import type { AgentResultsPort } from './agent-results'
import type { ResultsAgent } from './agent-results-model'
import type { RelayAccessState } from './relay-access'
import { createTaskAsks, sameAsks } from './task-asks'
import { TaskDictationButton } from './task-dictation'
import { RECENT_TURNS, TaskOverviewDetail } from './task-overview-detail'
import { TaskOverviewList } from './task-overview-list'
import {
  DEFAULT_TASK_OVERVIEW_QUERY,
  followedTaskTurn,
  groupTaskOverview,
  TASK_OVERVIEW_FILTERS,
  TASK_OVERVIEW_STATUS_LABELS,
  nextTaskFollowUp,
  taskOverviewItem,
  taskTurnSignal,
  type TaskOverviewGroups,
  type TaskOverviewItem,
  type TaskOverviewQuery,
  type TaskOverviewSort,
  type TaskOverviewStatus,
  type TaskTurnSignal,
} from './task-overview-model'
import { turnsOfOpenJobs } from './task-signals'
import { TaskStatusRing } from './task-status-ring'
import type { TaskRunNote } from './task-run-notes'
import { TaskSuggestions } from './task-suggestions'
import { taskAddTarget } from './task-write-access'
import { useViewActive } from './view-active'
import { visibleInterval } from './visible-interval'

export type { AgentTasksPort } from './agent-tasks-port'
export { leadDevSessionId } from './task-overview-detail'

// The Automations tab loads on first open, so Agent view pays nothing for it until then.
const AgentAutomations = lazy(() =>
  import('./agent-automations').then((module) => ({ default: module.AgentAutomations }))
)

// The lead's Background work card (adea#442), above its automations; loaded with the tab.
const BackgroundWorkCard = lazy(() =>
  import('./background-work-card').then((module) => ({ default: module.BackgroundWorkCard }))
)

/**
 * Agent view's Automations tab (adea#441): the shown agent's automations on this computer's agent
 * host. Desktop only; without it the sidebar is Tasks alone.
 */
export type AgentTasksAutomations = Readonly<{
  service: AutomationsService
  agent: AutomationsAgent | undefined
  /** Above the list; without it, the lead's Background work card (adea#442). */
  header?: JSX.Element
}>

/** A tab that may shrink below its label's width, so its label truncates instead of overflowing. */
const TAB_TRIGGER_FIT = 'min-w-0 shrink not-first:-ms-1'

// Results loads on first open too.
const AgentResults = lazy(() =>
  import('./agent-results').then((module) => ({ default: module.AgentResults }))
)

/**
 * Agent view's Results tab (adea#447): what the shown agent's Tasks and conversation produced,
 * read through the viewer's own client.
 */
export type AgentTasksResults = Readonly<{
  port: AgentResultsPort
  agent: ResultsAgent | undefined
  onOpenTask?: (taskId: string) => void
  onOpenConversation?: (channelId: string) => void
}>

/**
 * The tasks the lead proposed (adea#446), above the task groups: they wait in its own
 * conversation for Accept or Dismiss.
 */
export type AgentTasksSuggestions = Readonly<{
  client: ComponentProps<typeof TaskSuggestions>['client']
  agent: Readonly<{ id: string; name: string }>
  channelId: string
}>

/** The Tasks sidebar's tabs: the tasks themselves, and the shown agent's other work. */
type AgentTasksTab = 'tasks' | 'automations' | 'results'

/** The workspace's Tasks as the host reads them (the board's shared Task list). */
export type AgentTasksSource = Readonly<{
  state: () => 'loading' | 'ready' | 'unavailable'
  list: () => readonly TaskSummary[] | undefined
  /** What this machine's runner says about a task: what it is doing, or why it cannot start. */
  note?: (taskId: string) => TaskRunNote | undefined
  refresh: () => void
  /** The workspace's projects, for the project picker and a task's `#project`. */
  projects?: () => readonly Readonly<{ id: string; name: string; tasksReadOnly?: true }>[]
  /** The person changes tasks only in the projects they edit (`WorkspaceSummary.tasksReadOnly`). */
  tasksReadOnly?: () => boolean | undefined
  /** Adds a task the lead picks up (created, then queued for Octy). */
  create?: (input: Readonly<{ title: string; projectId?: string }>) => Promise<unknown>
  complete: (task: TaskSummary) => Promise<unknown>
  /** Cancels an open task; without it there is no Cancel task. */
  cancel?: (task: TaskSummary) => Promise<unknown>
  /** Reopens a resolved task, back to the state it left (adea#444); without it there is no Reopen. */
  reopen?: (task: TaskSummary) => Promise<unknown>
  /** Schedules or cancels one of the task's one-off follow-up checks. */
  followUp?: (task: TaskSummary, command: TaskFollowUpCommand) => Promise<unknown>
  /** Sends the person's reply into the task's conversation as the lead's next turn. */
  reply: (task: TaskSummary, text: string) => Promise<unknown>
}>

const overlaid = () => {
  try {
    return window.matchMedia(AGENT_TASKS_OVERLAY_QUERY).matches
  } catch {
    return false
  }
}

const EXPANDED_STORAGE_KEY = 'adea:agent-tasks-expanded:v1'
/** How often an open Tasks sidebar asks which conversations wait on the person. */
const AWAITING_POLL_MS = 15_000
/** How often the In progress tasks' latest turns are read, and how many are followed at once. */
const TURN_POLL_MS = 30_000
/** How often a turn that still waits is read on its machine, to notice that its time ran out. */
const AWAITING_SETTLE_MS = 60_000
const FOLLOWED_TASKS = 24
/** Timers run a little early or late; a tick this close to the period counts as on time. */
const TICK_SLACK_MS = 1_000
/** The most active turns one read lists; past it, one that waits may be missing from it. */
const ACTIVE_TURNS_MAX = 20

/** The turns that wait on the person, from the active turns just read. */
async function awaitingOf(
  client: AgentTasksPort,
  workspaceId: string,
  active: ApiFollowedLeadTurnsResponse['leadTurns']
): Promise<readonly ApiAwaitingLeadTurn[]> {
  return active.length < ACTIVE_TURNS_MAX
    ? active.filter((turn) => turn.state === 'awaiting_input')
    : (await client.getAwaitingLeadTurns(workspaceId)).leadTurns
}

function observeWhileAttended(tick: () => void, period: number): () => void {
  tick()
  return visibleInterval(tick, period)
}

const sameChannels = (current: ReadonlySet<string>, next: ReadonlySet<string>) =>
  next.size === current.size && [...next].every((channel) => current.has(channel))

const sameOverviewItem = (a: TaskOverviewItem, b: TaskOverviewItem): boolean =>
  a === b ||
  (a.id === b.id &&
    a.title === b.title &&
    a.status === b.status &&
    a.update === b.update &&
    a.priority === b.priority &&
    a.updatedAt === b.updatedAt &&
    a.createdAt === b.createdAt &&
    a.projectId === b.projectId &&
    a.channelId === b.channelId &&
    a.note === b.note &&
    a.task === b.task)

type DrawnTask = {
  task: TaskSummary
  channel?: string
  jobDelegationId?: string
  jobAwaiting: boolean
  hasFollowUps: boolean
  turn: TaskTurnSignal
  ask?: string
  note?: TaskRunNote
  item: TaskOverviewItem
}

type TimedTask = {
  index: number
  task: TaskSummary
  turn: TaskTurnSignal
  ask?: string
  note?: TaskRunNote
  base: TaskOverviewItem
}

type DisplayedTimedTask = TimedTask & { now: number; item: TaskOverviewItem }

/** The workspace and the conversations of a follow key. */
const followed = (key: string) => {
  const [workspaceId, joined] = key.split('\u0001') as [string, string]
  return { workspaceId, channels: joined ? joined.split('\u0000') : [] }
}

function readExpanded(): boolean {
  try {
    return window.localStorage.getItem(EXPANDED_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function writeExpanded(expanded: boolean): void {
  try {
    window.localStorage.setItem(EXPANDED_STORAGE_KEY, expanded ? '1' : '0')
  } catch {
    // Storage refused: the choice lasts for this window only.
  }
}

/**
 * Agent view's Tasks: every piece of work the agents do for the workspace, at a glance. The list
 * groups tasks into Important and Resolved, each row its status ring, title, status and age; it
 * sorts by priority or recency, filters by status and project, and searches. Opening a task shows
 * its detail in place: its steps, what the agent needs from the person, its subtasks, and a reply
 * box. The sidebar expands to the full view (list and detail side by side) with the button the
 * Dev utility panes use, and collapses back. A message's reply thread still opens in this
 * sidebar's slot, over the tasks.
 */
export function AgentTasks(props: {
  client: AgentTasksPort
  workspaceId: string | undefined
  /** The conversation Agent view shows; its task is marked in the list. */
  channelId: string | null
  tasks?: AgentTasksSource
  onOpenConversation?: (channelId: string) => void
  onOpenSession?: (runtimeSessionId: string) => void
  renderAgentPane?: (runtimeSessionId: string) => JSX.Element
  /** Device and member requests the main machine decides on; they sit above every task. */
  approvals?: Readonly<{
    requests: readonly ApprovalRequest[]
    onApprove: (requestId: string) => Promise<unknown>
    onDeny: (requestId: string) => Promise<unknown>
  }>
  /** Whether the viewer owns the workspace, so decides a lead's governed effects; others read them. */
  isOwner?: boolean
  /** Always allow on a lead's approval (#448); without it approvals offer Allow once and Deny. */
  alwaysAllow?: ComponentProps<typeof TaskOverviewDetail>['alwaysAllow']
  /** Memories agents proposed for Cortana; given only while the Cortana add-on is active. */
  memoryProposals?: Readonly<{
    proposals: readonly CortanaProposalView[]
    onDecide: (view: CortanaProposalView, decision: 'approved' | 'rejected') => Promise<unknown>
    onReconcile: (view: CortanaProposalView) => Promise<unknown>
  }>
  /** This machine's Pi host reporting spend at the alert line; desktop only. */
  spendAlert?: Readonly<{ notice: SpendAlertNotice | undefined; onDismiss: () => void }>
  /** This browser's access to the workspace's history, while the main machine has not approved it. */
  access?: Readonly<{ state: RelayAccessState | undefined; onReview?: () => void }>
  /** The shown agent's automations, a tab beside Tasks; desktop only. */
  automations?: AgentTasksAutomations
  /** What the shown agent produced, a tab after Automations. */
  results?: AgentTasksResults
  /** The lead's suggested tasks, above the task groups. */
  suggestions?: AgentTasksSuggestions
  onClose: () => void
  /** Whether Tasks shows at full size: the app frame then steps the view beside it aside. */
  onFullSizeChange?: (fullSize: boolean) => void
  /** Dictation for the composers; without it they have no microphone. */
  voice?: VoiceClient
}) {
  let panel: HTMLElement | undefined
  // ---- The sidebar's tabs: Tasks, then the shown agent's Automations and Results -------------
  const [panelTab, setPanelTab] = createSignal<AgentTasksTab>('tasks')
  const showsAutomations = () => panelTab() === 'automations' && props.automations !== undefined
  const showsResults = () => panelTab() === 'results' && props.results !== undefined
  const showsTasks = () => !showsAutomations() && !showsResults()
  const hasTabs = () => props.automations !== undefined || props.results !== undefined

  // ---- What each task's lead turn says ------------------------------------------------------
  // One workspace read answers everything an open sidebar follows, in one request a tick:
  // - the conversations whose latest turn waits on the person, so a task that asked something reads
  //   Needs input before its record moves;
  // - and, on every other tick, each In progress task's latest turn: one that finished makes the
  //   task Ready for review, and one that stopped makes it Needs input.
  const [awaiting, setAwaiting] = createSignal<ReadonlySet<string>>(new Set())
  // The list is Adea's record, and a request that ran out on its machine changes nothing there until
  // somebody reads the turn. Each waiting turn is read once as it appears, then now and then, which
  // records where it really stands: an old request nobody opened stops asking.
  const settledAt = new Map<string, number>()
  const settleAwaiting = async (workspaceId: string, intentIds: readonly string[]) => {
    const now = Date.now()
    for (const id of settledAt.keys()) if (!intentIds.includes(id)) settledAt.delete(id)
    const due = intentIds.filter((id) => now - (settledAt.get(id) ?? 0) >= AWAITING_SETTLE_MS)
    for (const id of due) settledAt.set(id, now)
    const states = await Promise.all(
      due.map(async (id) => {
        try {
          return (await props.client.getLeadTurnStatus(workspaceId, id)).leadTurn?.state
        } catch {
          // Its machine is out of reach: it may still wait.
          return 'awaiting_input'
        }
      })
    )
    return new Set(due.filter((_id, index) => states[index] !== 'awaiting_input'))
  }
  const [asks, setAsks] = createSignal<ReadonlyMap<string, string>>(new Map())
  const readAsks = createTaskAsks()
  const [jobAsks, setJobAsks] = createSignal<ReadonlyMap<string, string>>(new Map())
  const readJobAsks = createTaskAsks()
  let jobAskReads = 0
  let askReads = 0
  /** Marks the conversations that wait on the person, from the waiting turns just listed. */
  const showAwaiting = async (workspaceId: string, waiting: readonly ApiAwaitingLeadTurn[]) => {
    const over = await settleAwaiting(
      workspaceId,
      waiting.map((turn) => turn.intentId)
    )
    if (workspaceId !== props.workspaceId) return
    const open = waiting.filter((turn) => !over.has(turn.intentId))
    const channels = new Set(open.map((turn) => turn.channelId))
    setAwaiting((current) => (sameChannels(current, channels) ? current : channels))
    // The row says it waits at once; what is asked comes from the machine that runs the turn.
    const read = ++askReads
    const next = await readAsks(
      open.map(({ channelId, dispatchId, messageId }) => ({
        id: channelId,
        run: dispatchId,
        source: props.client.leadTurnEvents(workspaceId, { dispatchId, messageId }),
      }))
    )
    if (workspaceId === props.workspaceId && read === askReads)
      setAsks((current) => sameAsks(current, next))
  }
  const [turnSignals, setTurnSignals] = createSignal<ReadonlyMap<string, TaskTurnSignal>>(new Map())
  // A memo, so a re-read list with the same tasks keeps the poll it has.
  const followedChannels = createMemo(() =>
    (props.tasks?.list() ?? [])
      .filter(
        (task) => task.lifecycleState === 'in_progress' && !task.job && task.conversation.channelId
      )
      .map((task) => task.conversation.channelId!)
      .toSorted()
      .slice(0, FOLLOWED_TASKS)
      .join('\u0000')
  )
  const follow = (states: ReadonlyMap<string, string | undefined>) => {
    const current = turnSignals()
    const next = new Map(
      (followedChannels() ? followedChannels().split('\u0000') : []).map(
        // A conversation that could not be read keeps what it said last.
        (channel) =>
          [
            channel,
            states.has(channel) ? taskTurnSignal(states.get(channel)) : current.get(channel),
          ] as const
      )
    )
    if (next.size !== current.size || [...next].some(([key, value]) => current.get(key) !== value))
      setTurnSignals(next)
  }

  // Every job the lead spins off is a Task, recorded when Adea observes it. While Tasks shows, each
  // conversation whose latest turn is live has its jobs observed (the same single-flight read the
  // chat's job block makes), so a job appears here, and on the board, without opening its
  // conversation.
  // A job can outlive the turn that started it, so the turn of each one still under way is read too.
  const observeJobs = async (workspaceId: string, turns: readonly ApiAwaitingLeadTurn[]) => {
    const live = turns.map((turn) => turn.intentId)
    const intentIds = [...new Set([...live, ...turnsOfOpenJobs(props.tasks?.list() ?? [])])].slice(
      0,
      live.length + FOLLOWED_TASKS
    )
    await Promise.all(
      intentIds.map((intentId) => readLeadChildren(props.client, workspaceId, intentId))
    )
    // A local turn may finish between sweeps, leaving a task only the conversation observed.
    if (
      workspaceId === props.workspaceId &&
      (intentIds.length || props.client.hasLocalAgent?.(workspaceId))
    )
      props.tasks?.refresh()
    // A job that waits is asked for on its machine too, under the turn that started it.
    const read = ++jobAskReads
    const next = await readJobAsks(
      turns.flatMap(({ intentId, messageId }) =>
        (leadChildKnownJobs(workspaceId, intentId)?.children ?? [])
          .filter((child) => child.state === 'awaiting_input')
          .map(({ delegationId, runtimeSessionId }) => ({
            id: delegationId,
            run: runtimeSessionId ?? delegationId,
            source: runtimeSessionId
              ? props.client.leadSessionEvents(workspaceId, { runtimeSessionId, messageId })
              : undefined,
          }))
      )
    )
    if (workspaceId === props.workspaceId && read === jobAskReads)
      setJobAsks((current) => sameAsks(current, next))
  }

  // Adea before `getFollowedLeadTurns` refuses it (400): this window then asks the older way.
  let asksEach = false
  let turnReads = 0
  let jobsObserved = { workspaceId: '', at: 0 }
  const readTurns = async (workspaceId: string, channels: readonly string[], sweep: boolean) => {
    const now = Date.now()
    const observes =
      jobsObserved.workspaceId !== workspaceId ||
      now - jobsObserved.at >= TURN_POLL_MS - TICK_SLACK_MS
    if (observes) jobsObserved = { workspaceId, at: now }
    const current = () => workspaceId === props.workspaceId
    // A slower read never replaces what a later one said.
    const asked = sweep ? ++turnReads : turnReads
    const newest = () => current() && asked === turnReads
    if (!asksEach && props.client.getFollowedLeadTurns)
      try {
        const read = await props.client.getFollowedLeadTurns(workspaceId, sweep ? channels : [])
        const waiting = await awaitingOf(props.client, workspaceId, read.leadTurns)
        if (!current()) return
        if (sweep && newest())
          follow(new Map(read.latest.map(({ channelId, turn }) => [channelId, turn?.state])))
        await Promise.all([
          showAwaiting(workspaceId, waiting),
          observes && observeJobs(workspaceId, read.leadTurns),
        ])
        return
      } catch (error) {
        // Keep what was last read: a dropped poll is no news, and the next one asks the same.
        if (!(error instanceof ApiClientError && error.status === 400)) return
        asksEach = true
      }
    await Promise.all([
      (async () => {
        const { leadTurns } = await props.client.getAwaitingLeadTurns(workspaceId)
        if (current() && Array.isArray(leadTurns)) await showAwaiting(workspaceId, leadTurns)
      })().catch(() => undefined),
      (async () => {
        if (!sweep) return
        const states = new Map<string, string | undefined>()
        await Promise.all(
          channels.map(async (channel) => {
            try {
              let { leadTurns } = await props.client.getChannelLeadTurns(workspaceId, channel, {
                limit: 1,
              })
              // A message not yet on its machine may be queued behind a turn still under way.
              if (leadTurns?.[0]?.state === 'blocked' && !leadTurns[0].dispatchId)
                ({ leadTurns } = await props.client.getChannelLeadTurns(workspaceId, channel, {
                  limit: RECENT_TURNS,
                }))
              states.set(
                channel,
                Array.isArray(leadTurns) ? followedTaskTurn(leadTurns)?.state : undefined
              )
            } catch {
              // Not read: it keeps what it said last.
            }
          })
        )
        if (newest()) follow(states)
      })(),
      (async () => {
        if (!observes) return
        const { leadTurns } = await props.client.getActiveLeadTurns(workspaceId)
        if (current() && Array.isArray(leadTurns)) await observeJobs(workspaceId, leadTurns)
      })().catch(() => undefined),
    ])
  }
  /** Reads at once, while the sidebar follows a workspace: the connection is back. */
  let readTurnsNow: (() => void) | undefined
  const active = useViewActive()
  const followKey = createMemo(() =>
    active() && props.workspaceId ? `${props.workspaceId}\u0001${followedChannels()}` : undefined
  )
  createEffect(followKey, (key) => {
    if (!key) return
    const { workspaceId, channels } = followed(key)
    // Other tasks, or another workspace, are read at once.
    let sweptAt = -Infinity
    const tick = () => {
      const now = Date.now()
      const sweep = now - sweptAt >= TURN_POLL_MS - TICK_SLACK_MS
      if (sweep) sweptAt = now
      void readTurns(workspaceId, channels, sweep)
    }
    readTurnsNow = tick
    const stop = observeWhileAttended(tick, AWAITING_POLL_MS)
    return () => {
      stop()
      readTurnsNow = undefined
    }
  })
  /** Every followed conversation's latest turn, read now: a reply just started one. */
  const readFollowed = () => {
    const key = followKey()
    if (!key) return
    const { workspaceId, channels } = followed(key)
    void readTurns(workspaceId, channels, true)
  }

  // ---- The list ------------------------------------------------------------------------------
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => visibleInterval(() => setNow(Date.now()), 30_000))
  // A re-read list keeps the record of every task that did not change, so the row drawn from it is
  // kept too: one changed task redraws one row, not all of them. Only a task waiting on its
  // follow-up reads the clock, in its own memo, so a clock tick never scans the whole list or
  // re-sorts tasks whose displayed time did not change.
  const drawn = new Map<string, DrawnTask>()
  let drawnIds: string[] = []
  let drawnBaseList: readonly TaskOverviewItem[] = []
  let timedTasks: readonly TimedTask[] = []
  const baseItems = createMemo((): readonly TaskOverviewItem[] => {
    const tasks = props.tasks?.list() ?? []
    const awaitingChannels = awaiting()
    const turns = turnSignals()
    const asksByChannel = asks()
    const asksByJob = jobAsks()
    let shapeChanged = tasks.length !== drawnIds.length
    let nextList: TaskOverviewItem[] | undefined
    const nextTimed: TimedTask[] = []
    for (let index = 0; index < tasks.length; index += 1) {
      const task = tasks[index]!
      const id = task.id
      if (drawnIds[index] !== id) shapeChanged = true
      const previous = drawn.get(id)
      const sameTask = previous && previous.task === task ? previous : undefined
      const channel = sameTask
        ? sameTask.channel
        : task.job
          ? undefined
          : task.conversation.channelId
      const jobAwaiting = sameTask ? sameTask.jobAwaiting : task.job?.state === 'awaiting_input'
      const jobDelegationId = sameTask
        ? sameTask.jobDelegationId
        : jobAwaiting
          ? task.job!.delegationId
          : undefined
      const hasFollowUps = sameTask ? sameTask.hasFollowUps : Boolean(task.followUps?.length)
      const turn =
        channel && awaitingChannels.has(channel)
          ? ('awaiting_input' as const)
          : channel
            ? turns.get(channel)
            : undefined
      const ask = jobAwaiting
        ? asksByJob.get(jobDelegationId!)
        : channel && turn === 'awaiting_input'
          ? asksByChannel.get(channel)
          : undefined
      const note = props.tasks?.note?.(id)
      const item =
        sameTask && sameTask.turn === turn && sameTask.ask === ask && sameTask.note === note
          ? sameTask.item
          : taskOverviewItem(task, {
              turn,
              ...(ask ? { ask } : {}),
              ...(note ? { note } : {}),
            })
      if (hasFollowUps && (item.status === 'ready_for_review' || item.status === 'on_hold'))
        nextTimed.push({
          index,
          task,
          turn,
          ...(ask ? { ask } : {}),
          ...(note ? { note } : {}),
          base: item,
        })
      if (
        !previous ||
        !sameTask ||
        previous.channel !== channel ||
        previous.jobDelegationId !== jobDelegationId ||
        previous.jobAwaiting !== jobAwaiting ||
        previous.hasFollowUps !== hasFollowUps ||
        previous.turn !== turn ||
        previous.ask !== ask ||
        previous.note !== note ||
        previous.item !== item
      )
        drawn.set(id, {
          task,
          ...(channel ? { channel } : {}),
          ...(jobDelegationId ? { jobDelegationId } : {}),
          jobAwaiting,
          hasFollowUps,
          turn,
          ...(ask ? { ask } : {}),
          ...(note ? { note } : {}),
          item,
        })
      if (nextList) nextList.push(item)
      else if (drawnBaseList[index] !== item) {
        nextList = drawnBaseList.slice(0, index)
        nextList.push(item)
      }
    }
    if (shapeChanged) {
      const keep = new Set<string>()
      for (const task of tasks) keep.add(task.id)
      for (const id of drawn.keys()) if (!keep.has(id)) drawn.delete(id)
      drawnIds = tasks.map((task) => task.id)
    }
    timedTasks = nextTimed
    if (!nextList) {
      if (tasks.length === drawnBaseList.length) return drawnBaseList
      nextList = drawnBaseList.slice(0, tasks.length)
    }
    drawnBaseList = nextList
    return nextList
  })
  let displayedTimed = new Map<string, DisplayedTimedTask>()
  let lastBase: readonly TaskOverviewItem[] | undefined
  let drawnList: readonly TaskOverviewItem[] = []
  const items = createMemo((): readonly TaskOverviewItem[] => {
    const base = baseItems()
    const baseChanged = base !== lastBase
    if (!timedTasks.length) {
      if (baseChanged) {
        displayedTimed = new Map()
        lastBase = base
      }
      if (drawnList === base) return drawnList
      if (
        drawnList.length === base.length &&
        base.every((item, index) => item === drawnList[index])
      )
        return drawnList
      drawnList = base
      return base
    }
    const time = now()
    let nextList: TaskOverviewItem[] | undefined
    const seen = baseChanged ? new Set<string>() : undefined
    for (const entry of timedTasks) {
      seen?.add(entry.task.id)
      const previous = displayedTimed.get(entry.task.id)
      let chosen: TaskOverviewItem
      if (
        previous &&
        previous.task === entry.task &&
        previous.turn === entry.turn &&
        previous.ask === entry.ask &&
        previous.note === entry.note &&
        previous.now === time
      )
        chosen = previous.item
      else {
        const computed = taskOverviewItem(entry.task, {
          turn: entry.turn,
          ...(entry.ask ? { ask: entry.ask } : {}),
          ...(entry.note ? { note: entry.note } : {}),
          now: time,
        })
        chosen =
          previous && previous.task === entry.task && sameOverviewItem(previous.item, computed)
            ? previous.item
            : sameOverviewItem(entry.base, computed)
              ? entry.base
              : computed
        displayedTimed.set(entry.task.id, { ...entry, now: time, item: chosen })
      }
      if (baseChanged) {
        if (chosen !== entry.base) {
          nextList ??= base.slice()
          nextList[entry.index] = chosen
        }
      } else if (chosen !== drawnList[entry.index]) {
        nextList ??= drawnList.slice()
        nextList[entry.index] = chosen
      }
    }
    if (baseChanged) {
      if (displayedTimed.size > seen!.size)
        for (const id of displayedTimed.keys()) if (!seen!.has(id)) displayedTimed.delete(id)
      lastBase = base
      const result = nextList ?? base
      if (
        result !== drawnList &&
        result.length === drawnList.length &&
        result.every((item, index) => item === drawnList[index])
      )
        return drawnList
      drawnList = result
      return result
    }
    if (!nextList) return drawnList
    drawnList = nextList
    return nextList
  })
  const [query, setQuery] = createSignal<TaskOverviewQuery>(DEFAULT_TASK_OVERVIEW_QUERY)
  // Only the open conversation's tasks: its own, and the jobs its lead spun off.
  const [conversationOnly, setConversationOnly] = createSignal(false)
  const scopedChannel = () => (conversationOnly() ? props.channelId : null)
  const scopedItems = () => {
    const channel = scopedChannel()
    return channel ? items().filter((item) => item.channelId === channel) : items()
  }
  const projects = () => props.tasks?.projects?.() ?? []
  // The picker can only name (and clear) a project the workspace has: one that was archived, or
  // belongs to the workspace just left, filters nothing.
  const projectFilter = createMemo(() => {
    const id = query().projectId
    return projects().some((project) => project.id === id) ? id : undefined
  })
  const groups = createMemo(() => {
    const { projectId: _chosen, ...rest } = query()
    const projectId = projectFilter()
    return groupTaskOverview(scopedItems(), projectId ? { ...rest, projectId } : rest)
  })
  const [importantOpen, setImportantOpen] = createSignal(true)
  const [resolvedOpen, setResolvedOpen] = createSignal(false)
  const [searching, setSearching] = createSignal(false)
  let searchInput: HTMLInputElement | undefined
  let searchButton: HTMLButtonElement | undefined
  const setSort = (sort: TaskOverviewSort) => setQuery((current) => ({ ...current, sort }))
  const toggleStatus = (status: TaskOverviewStatus) =>
    setQuery((current) => {
      const statuses = new Set(current.statuses)
      if (statuses.has(status)) statuses.delete(status)
      else statuses.add(status)
      return { ...current, statuses }
    })
  const setProject = (projectId: string | undefined) =>
    setQuery((current) => {
      const { projectId: _previous, ...rest } = current
      return projectId ? { ...rest, projectId } : rest
    })
  const closeSearch = () => {
    setSearching(false)
    setQuery((current) => ({ ...current, search: '' }))
    queueMicrotask(() => searchButton?.focus())
  }
  const projectName = (projectId: string | undefined) =>
    projectId ? projects().find((project) => project.id === projectId)?.name : undefined

  // ---- The open task -------------------------------------------------------------------------
  const [openId, setOpenId] = createSignal<string | undefined>(undefined)
  const openItem = createMemo(() => {
    const id = openId()
    return id ? items().find((item) => item.id === id) : undefined
  })
  const rows = () => [
    ...(panel?.querySelectorAll<HTMLElement>('.workspace-tasks__list [data-task-row]') ?? []),
  ]
  const focusRow = (id: string | undefined) =>
    (rows().find((entry) => entry.dataset.taskRow === id) ?? panel)?.focus()
  /** Back to the list, with the keyboard on the row the task was opened from. */
  const closeTask = () => {
    const id = openId()
    setOpenId(undefined)
    queueMicrotask(() => focusRow(id))
  }
  /** The open task, for the detail, which is drawn only while there is one. */
  const openEntry = () => openItem() as TaskOverviewItem
  const position = createMemo(() => {
    const id = openId()
    if (!id) return { label: 'Important', index: -1, total: 0 }
    const item = openItem()
    const resolved = item?.status === 'resolved'
    const list = resolved ? groups().resolved : groups().important
    // -1 when the filters or the search leave the open task out: Next is then the first one shown.
    const index = list.findIndex((entry) => entry.id === id)
    const previous = list[index - 1]
    const next = list[index + 1]
    return {
      label: resolved ? 'Resolved' : 'Important',
      index,
      total: list.length,
      ...(previous ? { onPrevious: () => setOpenId(previous.id) } : {}),
      ...(next ? { onNext: () => setOpenId(next.id) } : {}),
    }
  })
  // A task that left the list (archived elsewhere) closes its detail.
  createEffect(
    () => Boolean(openId() && props.tasks?.state() === 'ready' && !openItem()),
    (gone) => {
      if (!gone) return
      setOpenId(undefined)
      if (focusDropped()) panel?.focus()
    }
  )
  const selectedChannelTask = createMemo(() =>
    props.channelId ? items().find((item) => item.channelId === props.channelId)?.id : undefined
  )

  // Replies by task: a draft outlives its detail, which closes with Back, Next and Escape, and a
  // reply still being sent is not offered again when its task is reopened.
  const [replyDrafts, setReplyDrafts] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [sendingReplies, setSendingReplies] = createSignal<ReadonlySet<string>>(new Set())
  const setReplyDraft = (taskId: string, text: string) =>
    setReplyDrafts((current) => {
      const next = new Map(current)
      if (text) next.set(taskId, text)
      else next.delete(taskId)
      return next
    })
  const sendReply = async (item: TaskOverviewItem, text: string) => {
    setSendingReplies((current) => new Set([...current, item.id]))
    try {
      await props.tasks!.reply(item.task, text)
      setReplyDraft(item.id, '')
      // The reply started a turn: a task that was Ready for review or stopped is Working again.
      readFollowed()
    } finally {
      setSendingReplies((current) => new Set([...current].filter((id) => id !== item.id)))
    }
  }

  // ---- Add a task ----------------------------------------------------------------------------
  const [draft, setDraft] = createSignal('')
  const [adding, setAdding] = createSignal(false)
  const [failure, setFailure] = createSignal<string | null>(null)
  createNoticeToast(failure, { key: 'agent-tasks-action' })
  const addTarget = () => taskAddTarget(props.tasks?.tasksReadOnly?.(), projects(), projectFilter())
  const add = async () => {
    const title = draft().trim()
    const create = props.tasks?.create
    const target = addTarget()
    if (!title || !create || adding() || target.state !== 'ready') return
    setAdding(true)
    setFailure(null)
    try {
      const { projectId } = target
      await create(projectId ? { title, projectId } : { title })
      setDraft('')
    } catch {
      setFailure('The task could not be added. Try again.')
    } finally {
      setAdding(false)
    }
  }

  // A row's menu (Mark as done, Reopen): its failure is a toast, like the composer's.
  const runRowAction = async (
    item: TaskOverviewItem,
    action: () => Promise<unknown>,
    kind: 'done' | 'reopen'
  ) => {
    setFailure(null)
    try {
      await action()
    } catch {
      setFailure(
        kind === 'reopen'
          ? 'This task could not be reopened. Try again.'
          : 'This task could not be marked done. Try again.'
      )
    }
  }

  // ---- Expand to the full view ---------------------------------------------------------------
  const [expanded, setExpanded] = createSignal(readExpanded())
  const toggleExpanded = () => {
    const next = !expanded()
    setExpanded(next)
    writeExpanded(next)
    // The sidebar shows the open task over the list, whose header had this button.
    if (!next && openId())
      queueMicrotask(() => panel?.querySelector<HTMLElement>('[data-task-detail] h3')?.focus())
  }
  // At full size Tasks covers the conversation: opening one steps back to the sidebar beside it.
  const openConversation = (channelId: string) => {
    if (expanded()) toggleExpanded()
    props.onOpenConversation?.(channelId)
  }
  const expandLabel = () =>
    expanded() ? 'Collapse tasks to the sidebar' : 'Expand tasks to full size'
  // Automations has its own full size (list and open automation side by side), kept across tab
  // switches: back on Automations it opens as it was left.
  const [automationsExpanded, setAutomationsExpanded] = createSignal(false)
  const fullSize = () => expanded() || (showsAutomations() && automationsExpanded())
  createEffect(fullSize, (full) => {
    if (!full) return
    const report = props.onFullSizeChange
    report?.(true)
    return () => report?.(false)
  })
  const automationsExpandLabel = () =>
    automationsExpanded()
      ? 'Collapse automations to the sidebar'
      : 'Expand automations to full size'

  // ---- The sidebar itself --------------------------------------------------------------------
  onSettled(() => {
    if (overlaid()) panel?.focus()
  })
  const [width, setWidth] = createSignal(readAgentTasksWidth())
  const [viewportWidth, setViewportWidth] = createSignal(
    typeof window === 'undefined' ? 1280 : window.innerWidth
  )
  const measure = () => setViewportWidth(window.innerWidth)
  onSettled(() => {
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  })
  // The width it is drawn at: a narrow window gives the view beside it room first
  // (conventional-workspace.css), so the edge is dragged from there, not from the kept width.
  const [drawnWidth, setDrawnWidth] = createSignal(0)
  onSettled(() => {
    if (!panel || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setDrawnWidth(panel?.offsetWidth ?? 0))
    observer.observe(panel)
    return () => observer.disconnect()
  })
  const shownWidth = () => {
    const kept = clampAgentTasksWidth(width(), viewportWidth())
    return drawnWidth() > 0 && !fullSize() ? Math.min(kept, drawnWidth()) : kept
  }
  createEffect(
    () => clampAgentTasksWidth(width(), viewportWidth()),
    (shown) => {
      panel?.style.setProperty('--workspace-tasks-width', `${shown}px`)
    }
  )
  // The slot a message's reply thread opens in, while this panel sits beside the conversation.
  // Over it (narrow windows) the conversation keeps the thread in its own column, as before.
  const [messageThreadSlot, setMessageThreadSlot] = createSignal<HTMLDivElement | undefined>(
    undefined,
    { ownedWrite: true }
  )
  createEffect(
    () => (overlaid() ? undefined : messageThreadSlot()),
    (slot) => (slot ? registerMessageThreadHost(slot) : undefined)
  )
  const reconnect = () => {
    props.tasks?.refresh()
    readTurnsNow?.()
  }
  onSettled(() => {
    window.addEventListener('online', reconnect)
    return () => window.removeEventListener('online', reconnect)
  })
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    // A message's thread open here covers the tasks: the workspace closes the thread.
    if (event.target instanceof Node && messageThreadSlot()?.contains(event.target)) return
    // In the sidebar an open task covers the list and its search: it closes first.
    if (openId() && !fullSize()) {
      event.preventDefault()
      closeTask()
      return
    }
    if (searching()) {
      event.preventDefault()
      closeSearch()
      return
    }
    if (!overlaid()) return
    event.preventDefault()
    props.onClose()
  }

  // The rows as they were before the last change, so a row that leaves names the one after it.
  let listedBefore: TaskOverviewGroups | undefined
  createEffect(
    () => groups(),
    (_groups, before) => {
      listedBefore = before
    }
  )
  const rowInPlaceOf = (id: string) => {
    const previous = listedBefore
    if (!previous) return undefined
    const shown = new Map(rows().map((entry) => [entry.dataset.taskRow, entry]))
    const { important, resolved } = previous
    const importantIndex = important.findIndex((item) => item.id === id)
    const resolvedIndex = importantIndex < 0 ? resolved.findIndex((item) => item.id === id) : -1
    const index =
      importantIndex >= 0
        ? importantIndex
        : resolvedIndex >= 0
          ? important.length + resolvedIndex
          : -1
    const length = important.length + resolved.length
    const at = (slot: number) =>
      slot < important.length ? important[slot]! : resolved[slot - important.length]!
    const nearAt = (slot: number) => {
      const item = at(slot)
      return item.id === id ? undefined : shown.get(item.id)
    }
    for (let slot = index + 1; slot < length; slot += 1) {
      const near = nearAt(slot)
      if (near) return near
    }
    for (let slot = Math.min(Math.max(index, 0), length) - 1; slot >= 0; slot -= 1) {
      const near = nearAt(slot)
      if (near) return near
    }
    return undefined
  }
  // A row leaves (done, reopened, archived elsewhere), and a request, suggestion or alert above the
  // list goes once it is decided. The keyboard goes to the row that took the place, or to where a
  // second press does no harm (never another decision).
  let tasksBody: HTMLDivElement | undefined
  onSettled(() =>
    tasksBody
      ? keepFocus(tasksBody, (lost) => {
          const next = lost.dataset.taskRow
            ? rowInPlaceOf(lost.dataset.taskRow)
            : lost.dataset.suggestionAction !== undefined &&
              tasksBody?.querySelector<HTMLElement>('[data-suggestions-toggle]')
          return next || rows()[0] || panel
        })
      : undefined
  )
  // What the search or the filters leave, for those who do not see the list change.
  const filterResult = () => {
    const { search, statuses } = query()
    if (!search.trim() && !statuses.size && !projectFilter() && !scopedChannel()) return ''
    const left = groups().important.length + groups().resolved.length
    return left ? `${left} of ${items().length} tasks` : 'No tasks match'
  }

  const filterChanged = () =>
    query().statuses.size > 0 || query().sort !== 'priority' || Boolean(scopedChannel())

  // The lead's Background work card: its automations here are the ones this computer runs. It is
  // given what Settings' card is (what a pause holds, the next start), and its hold marks the tab.
  const [automationList, setAutomationList] = createSignal<readonly Automation[]>()
  const [backgroundHold, setBackgroundHold] = createSignal<BackgroundWorkHold>()
  createEffect(
    () => props.automations?.agent?.id,
    () => {
      setAutomationList(undefined)
      setBackgroundHold(undefined)
    }
  )
  const backgroundPaused = () => {
    const hold = backgroundHold()
    return hold !== undefined && hold.state !== 'running'
  }
  const backgroundWorkCard = (automations: AgentTasksAutomations) => (
    <Show
      when={
        props.workspaceId && automations.agent?.ownsHostAutomations ? automations.agent : undefined
      }
    >
      {(agent) => (
        <BackgroundWorkCard
          service={automations.service}
          workspaceId={props.workspaceId!}
          agent={{ id: agent().id, name: agent().name, isWorkspaceLead: true }}
          sources={backgroundWorkSources(automationList() ?? [], {
            followUps: items().some((item) => nextTaskFollowUp(item.task) !== undefined),
          })}
          next={backgroundWorkNext(automationList() ?? [])}
          onHold={setBackgroundHold}
        />
      )}
    </Show>
  )

  // Another tab leaves the task list as it was, but closes its open task and full size.
  const choosePanelTab = (value: string) => {
    const next: AgentTasksTab = value === 'automations' || value === 'results' ? value : 'tasks'
    if (next === panelTab()) return
    setPanelTab(next)
    if (next === 'tasks') return
    setOpenId(undefined)
    if (expanded()) toggleExpanded()
  }

  // A result's or an automation run's task opens here, on the Tasks tab, when the list has it;
  // otherwise where the host opens tasks.
  const openResultTask = (taskId: string, elsewhere: ((taskId: string) => void) | undefined) => {
    if (!items().some((item) => item.id === taskId)) return elsewhere?.(taskId)
    choosePanelTab('tasks')
    setOpenId(taskId)
  }

  const header = () => (
    <header class="flex flex-wrap items-center gap-1 py-2 ps-3 pe-2">
      <Show
        when={hasTabs()}
        fallback={<h2 class="m-0 flex-1 truncate text-sm font-medium">Tasks</h2>}
      >
        {/* In a narrow sidebar the tools take a second row, so the tab labels stay whole; still too
            narrow, the labels truncate inside the strip. The tools never move under it. */}
        <Tabs class="min-w-0 flex-auto" value={panelTab()} onChange={choosePanelTab}>
          <TabsList
            aria-label="Agent work"
            class="min-w-0 max-w-full shrink"
            data-tasks-tab-strip=""
          >
            <TabsTrigger value="tasks" class={TAB_TRIGGER_FIT}>
              <span class="min-w-0 truncate">Tasks</span>
            </TabsTrigger>
            <Show when={props.automations}>
              <TabsTrigger
                value="automations"
                class={TAB_TRIGGER_FIT}
                data-tasks-automations-tab=""
                data-background-paused={backgroundPaused() ? '' : undefined}
              >
                <span class="min-w-0 truncate">Automations</span>
                <Show when={backgroundPaused()}>
                  <Pause aria-hidden="true" class="size-3 text-warning" />
                  <span class="sr-only">, background work paused</span>
                </Show>
              </TabsTrigger>
            </Show>
            <Show when={props.results}>
              <TabsTrigger value="results" class={TAB_TRIGGER_FIT} data-tasks-results-tab="">
                <span class="min-w-0 truncate">Results</span>
              </TabsTrigger>
            </Show>
          </TabsList>
        </Tabs>
      </Show>
      <Show when={showsTasks()}>
        <div class="ms-auto flex shrink-0 items-center gap-1" data-tasks-header-tools="">
          {taskTools()}
        </div>
      </Show>
      <Show when={showsAutomations()}>
        <ActionButton
          class="ms-auto shrink-0"
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip={automationsExpandLabel()}
          aria-label={automationsExpandLabel()}
          aria-pressed={automationsExpanded() ? 'true' : 'false'}
          data-automations-expand=""
          onClick={() => setAutomationsExpanded((open) => !open)}
        >
          <Show when={automationsExpanded()} fallback={<Maximize2 aria-hidden="true" />}>
            <Minimize2 aria-hidden="true" />
          </Show>
        </ActionButton>
      </Show>
    </header>
  )

  const taskTools = () => (
    <>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Search tasks"
        aria-label="Search tasks"
        ref={(element: HTMLButtonElement) => (searchButton = element)}
        onClick={() => {
          setSearching(true)
          queueMicrotask(() => searchInput?.focus())
        }}
      >
        <Search aria-hidden="true" />
      </ActionButton>
      <DropdownMenu>
        <DropdownMenuTrigger
          as={ActionButton}
          variant="ghost"
          size="icon-sm"
          class="relative"
          tooltip="Sort and filter"
          aria-label={filterChanged() ? 'Sort and filter, changed' : 'Sort and filter'}
          data-task-filter-menu=""
        >
          <ListFilter aria-hidden="true" />
          <Show when={filterChanged()}>
            <span
              class="absolute end-1 top-1 size-1.5 rounded-full bg-primary"
              aria-hidden="true"
            />
          </Show>
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow class="min-w-56">
          <Show when={props.channelId}>
            <DropdownMenuCheckboxItem
              checked={conversationOnly()}
              data-task-conversation-scope=""
              onSelect={(event) => event.preventDefault()}
              onChange={() => setConversationOnly((only) => !only)}
            >
              This conversation only
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
          </Show>
          <DropdownMenuGroup>
            <DropdownMenuLabel>Sort by</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={query().sort}
              onChange={(value: unknown) =>
                (value === 'priority' || value === 'recent') && setSort(value)
              }
            >
              <DropdownMenuRadioItem value="priority" closeOnSelect>
                Priority
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="recent" closeOnSelect>
                Recent
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Filter by</DropdownMenuLabel>
            <For each={TASK_OVERVIEW_FILTERS}>
              {(status) => (
                <DropdownMenuCheckboxItem
                  checked={query().statuses.has(status)}
                  onSelect={(event) => event.preventDefault()}
                  onChange={() => toggleStatus(status)}
                >
                  <span class="flex items-center gap-2">
                    <TaskStatusRing kind={status} size="sm" />
                    {TASK_OVERVIEW_STATUS_LABELS[status]}
                  </span>
                </DropdownMenuCheckboxItem>
              )}
            </For>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip={expandLabel()}
        aria-label={expandLabel()}
        aria-pressed={expanded() ? 'true' : 'false'}
        data-tasks-expand=""
        onClick={toggleExpanded}
      >
        <Show when={expanded()} fallback={<Maximize2 aria-hidden="true" />}>
          <Minimize2 aria-hidden="true" />
        </Show>
      </ActionButton>
    </>
  )

  const search = () => (
    <div class="flex flex-col gap-2 px-3 py-2" data-task-search="">
      <div class="flex items-center gap-2">
        <InputGroup class="min-w-0 flex-1">
          <InputGroupAddon>
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            ref={(element) => (searchInput = element)}
            type="search"
            placeholder={`Search ${projectName(projectFilter()) ?? 'tasks'}`}
            aria-label="Search tasks"
            value={query().search}
            onInput={(event) => {
              const value = event.currentTarget.value
              setQuery((current) => ({ ...current, search: value }))
            }}
          />
        </InputGroup>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Close search"
          aria-label="Close search"
          onClick={closeSearch}
        >
          <X aria-hidden="true" />
        </ActionButton>
      </div>
      <div class="flex flex-wrap gap-1.5" role="group" aria-label="Filter by status">
        <For each={TASK_OVERVIEW_FILTERS}>
          {(status) => (
            <Button
              type="button"
              variant={query().statuses.has(status) ? 'secondary' : 'outline'}
              size="xs"
              class="shrink-0"
              aria-pressed={query().statuses.has(status) ? 'true' : 'false'}
              onClick={() => toggleStatus(status)}
            >
              {TASK_OVERVIEW_STATUS_LABELS[status]}
            </Button>
          )}
        </For>
      </div>
    </div>
  )

  const projectPicker = () => (
    <DropdownMenu>
      <DropdownMenuTrigger
        as={Button}
        variant="ghost"
        size="sm"
        class="max-w-full min-w-0 self-start"
        data-task-project-picker=""
      >
        <FolderGit2 aria-hidden="true" />
        <span class="min-w-0 truncate">{projectName(projectFilter()) ?? 'All projects'}</span>
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow class="min-w-56">
        <MenuSearch
          items={[{ id: '', name: 'All projects' }, ...projects()]}
          text={(project) => project.name}
        >
          {(shown) => (
            <DropdownMenuRadioGroup
              value={projectFilter() ?? ''}
              onChange={(value: unknown) =>
                typeof value === 'string' && setProject(value || undefined)
              }
            >
              <For each={shown()} keyed={(project) => project.id}>
                {(project) => (
                  <DropdownMenuRadioItem value={project().id} closeOnSelect>
                    <span class="block max-w-64 truncate" title={project().name}>
                      {project().name}
                    </span>
                  </DropdownMenuRadioItem>
                )}
              </For>
            </DropdownMenuRadioGroup>
          )}
        </MenuSearch>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const list = () => (
    <div class="flex min-h-0 flex-1 flex-col" data-task-overview="">
      <Show when={searching()} fallback={header()}>
        {search()}
      </Show>
      <Show when={showsAutomations() ? props.automations : undefined}>
        {(automations) => (
          <Loading fallback={<LoadingSkeleton label="Loading automations" count={3} />}>
            <AgentAutomations
              service={automations().service}
              workspaceId={props.workspaceId}
              agent={automations().agent}
              header={automations().header ?? backgroundWorkCard(automations())}
              layout={automationsExpanded() && viewportWidth() > 768 ? 'split' : 'stack'}
              onAutomations={setAutomationList}
              onOpenTask={(taskId) => openResultTask(taskId, props.results?.onOpenTask)}
              onOpenSession={props.onOpenSession}
            />
          </Loading>
        )}
      </Show>
      <Show when={showsResults() ? props.results : undefined}>
        {(results) => (
          <Loading fallback={<LoadingSkeleton label="Loading results" count={3} />}>
            <AgentResults
              port={results().port}
              workspaceId={props.workspaceId}
              agent={results().agent}
              channelId={props.channelId}
              onOpenTask={(taskId) => openResultTask(taskId, results().onOpenTask)}
              onOpenConversation={results().onOpenConversation}
            />
          </Loading>
        )}
      </Show>
      <div
        class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pb-3"
        data-tasks-body=""
        hidden={!showsTasks()}
        ref={(element) => (tasksBody = element)}
      >
        <Show
          when={(() => {
            const state = props.access?.state
            return state && state !== 'approved' ? state : undefined
          })()}
        >
          {(state) => <ApprovalPending state={state()} onReview={props.access?.onReview} />}
        </Show>
        <Show when={props.spendAlert?.notice}>
          {(notice) => (
            <SpendAlertBanner notice={notice()} onDismiss={() => props.spendAlert?.onDismiss()} />
          )}
        </Show>
        <Show when={props.approvals}>
          {(approvals) => (
            <ApprovalRequests
              requests={approvals().requests}
              onApprove={approvals().onApprove}
              onDeny={approvals().onDeny}
            />
          )}
        </Show>
        <Show when={props.memoryProposals}>
          {(memory) => (
            <CortanaMemoryProposals
              proposals={memory().proposals}
              canDecide={props.isOwner === true}
              onDecide={memory().onDecide}
              onReconcile={memory().onReconcile}
            />
          )}
        </Show>
        <Show when={projects().length > 1 || projectFilter()}>{projectPicker()}</Show>
        <Show
          when={props.workspaceId && props.tasks}
          fallback={
            <EmptyDescription class="mx-1">Open a workspace to see its tasks.</EmptyDescription>
          }
        >
          <Show when={props.tasks?.state() === 'unavailable'}>
            <EmptyDescription role="status" class="mx-1">
              Tasks could not be read right now.{' '}
              <Button size="sm" variant="ghost" onClick={() => props.tasks?.refresh()}>
                Retry
              </Button>
            </EmptyDescription>
          </Show>
          <Show when={props.tasks?.state() === 'loading'}>
            <div
              class="flex flex-col gap-3 p-1"
              role="status"
              aria-busy="true"
              aria-label="Loading tasks"
              data-agent-tasks-loading=""
            >
              <For each={[0, 1, 2, 3]}>
                {() => (
                  <div class="flex gap-3" aria-hidden="true">
                    <Skeleton class="size-5" />
                    <div class="flex flex-1 flex-col gap-1.5">
                      <Skeleton class="h-4 w-3/4" />
                      <Skeleton class="h-3 w-1/2" />
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>
          <Show when={props.tasks?.state() === 'ready'}>
            <Show when={props.workspaceId ? props.suggestions : undefined}>
              {(suggestions) => (
                <TaskSuggestions
                  client={suggestions().client}
                  workspaceId={props.workspaceId!}
                  agent={suggestions().agent}
                  channelId={suggestions().channelId}
                  onAccepted={() => props.tasks?.refresh()}
                />
              )}
            </Show>
            <TaskOverviewList
              groups={groups()}
              now={now()}
              selectedId={openId() ?? selectedChannelTask()}
              importantOpen={importantOpen()}
              resolvedOpen={resolvedOpen()}
              onToggleImportant={() => setImportantOpen((open) => !open)}
              onToggleResolved={() => setResolvedOpen((open) => !open)}
              onOpen={(item) => setOpenId(item.id)}
              rowActions={{
                complete: (item) =>
                  runRowAction(item, () => props.tasks!.complete(item.task), 'done'),
                ...(props.tasks?.reopen
                  ? {
                      reopen: (item: TaskOverviewItem) =>
                        runRowAction(item, () => props.tasks!.reopen!(item.task), 'reopen'),
                    }
                  : {}),
              }}
              empty={
                <EmptyDescription class="mx-1">
                  {items().length > 0
                    ? 'No tasks match. Clear the search or filters to see them all.'
                    : 'No tasks yet. Add one below, or ask Octy in a conversation.'}
                </EmptyDescription>
              }
            />
          </Show>
        </Show>
        <span class="sr-only" role="status" data-task-filter-result="">
          {filterResult()}
        </span>
      </div>
      <Show when={showsTasks() && props.tasks?.create && addTarget().state !== 'none'}>
        <form
          class="mx-3 mb-3"
          data-task-add=""
          onSubmit={(event) => {
            event.preventDefault()
            void add()
          }}
        >
          <InputGroup>
            <InputGroupInput
              placeholder={
                addTarget().state === 'pick' ? 'Pick a project you can edit' : 'Add a task…'
              }
              aria-label="Add a task"
              value={draft()}
              // Not disabled while adding: that drops the keyboard's focus from the next task.
              readonly={adding()}
              disabled={addTarget().state === 'pick'}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
            <InputGroupAddon align="inline-end">
              <Show when={props.voice}>
                {(voice) => (
                  <TaskDictationButton
                    voice={voice()}
                    draft={draft()}
                    onDraft={setDraft}
                    disabled={adding() || addTarget().state === 'pick'}
                  />
                )}
              </Show>
              <ActionButton
                type="submit"
                variant="default"
                size="icon-xs"
                tooltip="Add task"
                aria-label="Add task"
                disabled={!draft().trim() || adding()}
              >
                <ArrowUp aria-hidden="true" />
              </ActionButton>
            </InputGroupAddon>
          </InputGroup>
        </form>
      </Show>
    </div>
  )

  const detail = (id: string) => (
    <TaskOverviewDetail
      client={props.client}
      workspaceId={props.workspaceId ?? ''}
      item={openEntry()}
      projectName={projectName(openItem()?.projectId)}
      now={now()}
      position={position()}
      isOwner={props.isOwner}
      alwaysAllow={props.alwaysAllow}
      onBack={closeTask}
      onComplete={(open) => props.tasks!.complete(open.task)}
      {...(props.tasks?.reopen
        ? { onReopen: (open: TaskOverviewItem) => props.tasks!.reopen!(open.task) }
        : {})}
      {...(props.tasks?.cancel
        ? { onCancel: (open: TaskOverviewItem) => props.tasks!.cancel!(open.task) }
        : {})}
      {...(props.tasks?.followUp
        ? {
            onFollowUp: (open: TaskOverviewItem, command: TaskFollowUpCommand) =>
              props.tasks!.followUp!(open.task, command),
          }
        : {})}
      draft={replyDrafts().get(id) ?? ''}
      onDraft={(text) => setReplyDraft(id, text)}
      sending={sendingReplies().has(id)}
      onReply={sendReply}
      voice={props.voice}
      onOpenConversation={props.onOpenConversation && openConversation}
      onOpenSession={props.onOpenSession}
      renderAgentPane={props.renderAgentPane}
    />
  )

  return (
    <aside
      ref={(element) => (panel = element)}
      class="workspace-tasks"
      data-expanded={fullSize() ? '' : undefined}
      data-expanded-view={fullSize() ? (showsAutomations() ? 'automations' : 'tasks') : undefined}
      aria-label="Tasks"
      tabindex={-1}
      onKeyDown={onKeyDown}
    >
      <Show when={!fullSize()}>
        <div class="workspace-tasks__splitter">
          <PixelResizeHandle
            side="right"
            grip="rung"
            value={shownWidth()}
            minimum={AGENT_TASKS_MIN_WIDTH}
            maximum={agentTasksMaxWidth(viewportWidth())}
            step={16}
            label="Resize Tasks"
            onChange={(next) => setWidth(clampAgentTasksWidth(next, viewportWidth()))}
            onCommit={persistAgentTasksWidth}
          />
        </div>
      </Show>
      {/* A message's reply thread opens here, at the panel's full width, in place of the tasks
          below (conventional-workspace.css hides them while it is open). */}
      <div
        class="workspace-tasks__message-thread"
        data-message-thread-host=""
        ref={setMessageThreadSlot}
      />
      {/* Sidebar: the list, or the open task in its place. Full size: both, side by side. */}
      <div class="workspace-tasks__body">
        <div
          class="workspace-tasks__list"
          data-hidden={!expanded() && openItem() ? '' : undefined}
          data-task-open={openItem() ? '' : undefined}
        >
          {list()}
        </div>
        {/* Keyed by the task's id, not its row: a re-read of the list keeps the open detail (its
            stream, draft and folded steps) instead of rebuilding it. */}
        <Show
          when={openItem() ? openId() : undefined}
          keyed
          fallback={
            <Show when={expanded()}>
              <div class="workspace-tasks__detail workspace-tasks__detail--empty">
                <EmptyDescription>Pick a task to see its steps.</EmptyDescription>
              </div>
            </Show>
          }
        >
          {(id) => (
            <div class="workspace-tasks__detail" data-task-id={id}>
              {detail(id)}
            </div>
          )}
        </Show>
      </div>
    </aside>
  )
}
