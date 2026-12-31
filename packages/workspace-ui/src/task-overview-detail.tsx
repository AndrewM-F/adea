import type { JSX } from '@solidjs/web'
import type { ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { TaskFollowUp, TaskFollowUpCommand } from '@adea-ai/types'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { createNoticeToast, dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
} from '@adea-ai/ui/components/ui/input-group'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { cn } from '@adea-ai/ui/lib/utils'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Ellipsis,
} from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import { AgentSubtask } from './agent-subtask'
import { subagentProgress } from './agent-subtask-handoff'
import type { AgentTasksPort } from './agent-tasks-port'
import { useMachineNamedEvents } from './approval-machine-name'
import {
  LeadApprovalDecision,
  openLeadApprovals,
  pendingLeadApprovals,
  type PendingLeadApproval,
} from './lead-approval-decision'
import type { OctyRuleProposal } from './octy-rules-model'
import { keepFocus } from './keep-focus'
import {
  leadChildJobRows,
  leadChildStateLabel,
  type LeadChildJobRow,
} from './lead-child-jobs-state'
import { useLeadChildren } from './lead-children'
import { eventsBesideApprovals, typedQuestionAnswer, useLeadTurnEvents } from './lead-turn-events'
import { LEAD_TURN_UNREADABLE_COPY, LEAD_TURN_UNREADABLE_KEY } from './lead-turn-unreadable'
import { leadTurnCanCancel, leadTurnEnded } from './lead-turn-state'
import {
  answerLeadTurnQuestion,
  LeadTurnTranscript,
  type LeadQuestionAnswerInput,
} from './lead-turn-transcript'
import {
  followedTaskTurn,
  TASK_OVERVIEW_STATUS_LABELS,
  taskTurnSignal,
  updatedLabel,
  type TaskOverviewItem,
} from './task-overview-model'
import { scrollMotion } from './scroll-motion'
import { TaskDictationButton } from './task-dictation'
import { FOLLOW_UP_PRESETS, followUpPresetCommand, TaskFollowUps } from './task-follow-ups'
import { taskReopenTarget } from './task-reopen'
import { TASK_STATUS_TEXT, TaskStatusRing } from './task-status-ring'
import {
  earlierStepsLabel,
  foldTaskSteps,
  questionWaiting,
  taskSteps,
  type TaskStep,
  WAITING_ON_YOU_STEP,
} from './task-steps-model'
import { useViewActive } from './view-active'
import { visibleInterval } from './visible-interval'

const DISPATCH_ID = /^dispatch_[a-f0-9]{32}$/
const PROJECT_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

type SubtaskEntry = Readonly<{ row: LeadChildJobRow; child: ApiLeadTurnChild }>

type HandoffIndex = Readonly<{
  parents: ReadonlyMap<string, string>
  objectives: ReadonlyMap<string, string>
}>

/** Once per events list: the child handoffs it carries, scanned as one projection. */
const handoffIndexes = new WeakMap<readonly RuntimeEvent[], HandoffIndex>()

function handoffIndex(events: readonly RuntimeEvent[]): HandoffIndex {
  const known = handoffIndexes.get(events)
  if (known) return known
  const parents = new Map<string, string>()
  for (const event of events) {
    if (event.kind !== 'subagent.observed' || !isRecord(event.payload)) continue
    const { callId, parentCallId } = event.payload
    if (
      typeof callId === 'string' &&
      callId.startsWith('subagent:') &&
      typeof parentCallId === 'string'
    )
      parents.set(callId, parentCallId)
  }
  const needed = new Set<string>()
  for (const parentCallId of parents.values()) if (parentCallId) needed.add(parentCallId)
  const objectives = new Map<string, string>()
  if (needed.size > 0) {
    for (const event of events) {
      if (!event.kind.startsWith('tool.') || !isRecord(event.payload)) continue
      const callId = event.payload.callId
      if (typeof callId !== 'string' || !needed.has(callId) || objectives.has(callId)) continue
      const input = event.payload.input
      if (!isRecord(input) || input.type !== 'inline' || !isRecord(input.value)) continue
      const value = input.value
      const objective =
        value.objective !== undefined ? value.objective : (value.task ?? value.message)
      const trimmed = typeof objective === 'string' ? objective.trim() : ''
      if (trimmed) objectives.set(callId, trimmed)
    }
  }
  const index = { parents, objectives }
  handoffIndexes.set(events, index)
  return index
}

function handoffFrom(index: HandoffIndex, delegationId: string): string | undefined {
  const parentCallId = index.parents.get(`subagent:${delegationId}`)
  return parentCallId ? index.objectives.get(parentCallId) : undefined
}

function childHandoffFor(
  events: readonly RuntimeEvent[],
  delegationId: string
): string | undefined {
  return handoffFrom(handoffIndex(events), delegationId)
}

const sameCancel = (a: LeadChildJobRow['cancel'], b: LeadChildJobRow['cancel']): boolean => {
  if (a.available !== b.available) return false
  if (a.available || b.available) return true
  return a.reason === b.reason
}

const sameChildRow = (a: LeadChildJobRow, b: LeadChildJobRow): boolean =>
  a.delegationId === b.delegationId &&
  a.name === b.name &&
  a.state === b.state &&
  a.runtimeSessionId === b.runtimeSessionId &&
  sameCancel(a.cancel, b.cancel)

const sameChild = (a: ApiLeadTurnChild, b: ApiLeadTurnChild): boolean =>
  a === b ||
  (a.delegationId === b.delegationId &&
    a.runtimeSessionId === b.runtimeSessionId &&
    a.role === b.role &&
    a.title === b.title &&
    a.state === b.state)

/**
 * The session Dev opens for a lead turn. A turn this machine's Pi host runs reports its engine
 * session (`ses_…`) as its `runtimeSessionId`, but the host lists the turn as `pi-lead:<dispatchId>`
 * and never lists that engine session on its own, so Dev could not read it. A lead turn that runs
 * in a project's own session (a UUID) opens that session.
 */
export function leadDevSessionId(
  turn: Readonly<{ dispatchId?: string | null; runtimeSessionId?: string | null }>
): string | undefined {
  const session = turn.runtimeSessionId ?? undefined
  if (session && PROJECT_SESSION_ID.test(session)) return session
  if (turn.dispatchId && DISPATCH_ID.test(turn.dispatchId)) return `pi-lead:${turn.dispatchId}`
  return session
}

/** How many of the conversation's turns the detail reads: see `followedTaskTurn`. */
export const RECENT_TURNS = 5
/** How often an open task with no running turn re-reads its conversation's turns. */
const IDLE_POLL_MS = 30_000

// Toasted directly: an action may fail after the person has gone on to another task.
const setFailure = (message: string | null) => {
  if (message) notifyError(message, { key: 'task-detail-action' })
  else dismissNotice('task-detail-action')
}

type TurnsRead =
  | Readonly<{ state: 'loading' }>
  | Readonly<{ state: 'ready'; turns: readonly ApiLeadTurnStatus[] }>
  | Readonly<{ state: 'unavailable' }>

export type TaskDetailPosition = Readonly<{
  label: string
  /** Where the task is in its group as listed; -1 when the list leaves it out. */
  index: number
  total: number
  onPrevious?: () => void
  onNext?: () => void
}>

/**
 * One task, opened from the list: what it is and where it stands at the top, its steps as a
 * checklist (the finished ones folded behind "N earlier steps"), what the agent needs from the
 * person under the step that waits on them, its subtasks (the lead's child jobs), and a reply box.
 * A task the agent finished offers Mark as done. The lead's latest turn in the task's conversation
 * is read here: its live progress, its child jobs, its questions and approvals.
 */
export function TaskOverviewDetail(props: {
  client: AgentTasksPort
  workspaceId: string
  item: TaskOverviewItem
  projectName?: string
  now: number
  position: TaskDetailPosition
  isOwner?: boolean
  /**
   * Always allow on an approval (#448): makes the standing rule it proposes for the lead agent.
   * Left out where the rules cannot be reached; approvals then offer Allow once and Deny.
   */
  alwaysAllow?: (proposal: OctyRuleProposal, approvalId: string) => Promise<unknown>
  onBack: () => void
  onComplete: (item: TaskOverviewItem) => Promise<unknown>
  /** Reopens a resolved task (adea#444); without it a resolved task has no Reopen. */
  onReopen?: (item: TaskOverviewItem) => Promise<unknown>
  /** Cancels an open task, after the person confirms; without it there is no Cancel task. */
  onCancel?: (item: TaskOverviewItem) => Promise<unknown>
  /** Schedules or cancels one of the task's follow-ups; without it the task shows them read-only. */
  onFollowUp?: (item: TaskOverviewItem, command: TaskFollowUpCommand) => Promise<unknown>
  /** The reply being typed, and whether it is on its way; kept by the owner across tasks. */
  draft: string
  onDraft: (text: string) => void
  sending: boolean
  onReply: (item: TaskOverviewItem, text: string) => Promise<unknown>
  onOpenConversation?: (channelId: string) => void
  /** `deviceId` is the machine that ran it, as its relay device, when the turn names one. */
  onOpenSession?: (runtimeSessionId: string, deviceId?: string) => void
  renderAgentPane?: (runtimeSessionId: string) => JSX.Element
  /** What the task produced, under its subtasks (`TaskResults`). */
  results?: JSX.Element
  /** Finger-sized controls, for a phone or tablet. */
  touch?: boolean
  /** Dictation for the reply box; without it there is no microphone. */
  voice?: VoiceClient
}) {
  const [read, setRead] = createSignal<TurnsRead>({ state: 'loading' })
  let epoch = 0
  const channelId = () => props.item.channelId
  /** A job the lead spun off: its detail is the job itself, read through the turn that started it. */
  const job = () => props.item.task.job
  /** The turn whose state its machine has answered for (or could not be asked): it may ask. */
  const [askedIntent, setAskedIntent] = createSignal<string | undefined>(undefined)
  const observedTurn = async (recorded: ApiLeadTurnStatus): Promise<ApiLeadTurnStatus> => {
    try {
      const { leadTurn } = await props.client.getLeadTurnStatus(
        props.workspaceId,
        recorded.intentId
      )
      return leadTurn ?? recorded
    } catch {
      // The machine is out of reach: the record is what there is.
      return recorded
    }
  }
  const refresh = async () => {
    const current = ++epoch
    const channel = channelId()
    const parent = job()
    if (parent) {
      try {
        const response = await props.client.getLeadTurnStatus(props.workspaceId, parent.intentId)
        if (current !== epoch) return
        setRead({ state: 'ready', turns: response.leadTurn ? [response.leadTurn] : [] })
        setAskedIntent(response.leadTurn?.intentId)
      } catch {
        if (current === epoch && read().state !== 'ready') setRead({ state: 'unavailable' })
      }
      return
    }
    if (!channel) {
      setRead({ state: 'ready', turns: [] })
      return
    }
    try {
      const response = await props.client.getChannelLeadTurns(props.workspaceId, channel, {
        limit: RECENT_TURNS,
      })
      if (current !== epoch) return
      if (!Array.isArray(response.leadTurns)) {
        setRead({ state: 'unavailable' })
        return
      }
      const latest = followedTaskTurn(response.leadTurns)
      const rest = response.leadTurns.filter((entry) => entry !== latest)
      const turns = latest ? [latest, ...rest] : rest
      if (!latest?.dispatchId || !leadTurnCanCancel({ turn: latest, busy: false })) {
        setRead({ state: 'ready', turns })
        return
      }
      // The list is Adea's record. Only the turn's machine knows that a request ran out or that the
      // turn moved on, so a turn still under way is read there too, which records it. The record
      // shows meanwhile, but asks nothing (`askedIntent`): it may be long out of date.
      if (latestTurn()?.intentId !== latest.intentId) setRead({ state: 'ready', turns })
      const observed = await observedTurn(latest)
      if (current !== epoch) return
      setRead({ state: 'ready', turns: [observed, ...rest] })
      setAskedIntent(observed.intentId)
    } catch {
      // A failed read keeps what this task already showed.
      if (current === epoch && read().state !== 'ready') setRead({ state: 'unavailable' })
    }
  }
  // A memo, so a re-read list (a new row object for the same task) is not a new task to read.
  const readKey = createMemo(
    () => `${props.workspaceId}\u0000${props.item.id}\u0000${channelId() ?? ''}`
  )
  createEffect(readKey, () => {
    setRead({ state: 'loading' })
    void refresh()
  })
  const turns = () => {
    const value = read()
    return value.state === 'ready' ? value.turns : []
  }
  const latestTurn = () => turns()[0]
  /** The open subtask, with the turn that runs it. */
  const [subtask, setSubtask] = createSignal<
    Readonly<{ delegationId: string; turn: ApiLeadTurnStatus }> | undefined
  >(undefined)
  // An open subtask stays with the turn that started it: when the conversation starts another turn,
  // its job is still read, replied to and cancelled through its own.
  const turn = () => {
    const opened = subtask()?.turn
    return opened
      ? (turns().find((entry) => entry.intentId === opened.intentId) ?? opened)
      : (latestTurn() ?? null)
  }
  const live = createMemo(() => leadTurnCanCancel({ turn: turn(), busy: false }))
  const active = useViewActive()
  const pollMs = createMemo(() => (active() ? (live() ? 5_000 : IDLE_POLL_MS) : undefined))
  createEffect(pollMs, (ms) => {
    if (ms === undefined) return
    return visibleInterval(() => void refresh(), ms)
  })

  // Bound to the turn on show, so a decision goes to the turn it was made in even when the person
  // has opened another task before it is sent.
  const decideApproval = createMemo(() => {
    const dispatchId = turn()?.dispatchId
    const { client, workspaceId } = props
    return (approval: PendingLeadApproval, decision: 'approve' | 'deny') =>
      dispatchId
        ? client.answerLeadApproval(workspaceId, {
            dispatchId,
            approvalId: approval.approvalId,
            effectDigest: approval.effectDigest,
            decision,
          })
        : Promise.reject(new Error('The lead turn is not dispatched.'))
  })

  // The lead turn's live progress, read from the main machine once the turn is dispatched.
  const progressSource = () => {
    const current = turn()
    if (!current?.dispatchId || !current.messageId) return undefined
    return props.client.leadTurnEvents(props.workspaceId, {
      dispatchId: current.dispatchId,
      messageId: current.messageId,
    })
  }
  const progressDispatch = createMemo(() =>
    progressSource() ? (turn()?.dispatchId ?? undefined) : undefined
  )
  const progress = useLeadTurnEvents({ dispatchId: progressDispatch, source: progressSource })
  // A cancelled turn's feed never says it is over, but its record does: it is not still working.
  const workState = () =>
    progress.state() === 'live' && leadTurnEnded(turn()) ? 'complete' : progress.state()
  // The turn's events, with each machine change naming its machine.
  const events = useMachineNamedEvents({
    client: () => props.client,
    workspaceId: () => props.workspaceId,
    events: progress.events,
  })
  const childIntent = createMemo(() => (turn()?.dispatchId ? turn()!.intentId : undefined))
  const children = useLeadChildren({
    client: props.client,
    workspaceId: () => props.workspaceId,
    intentId: childIntent,
    live,
    observed: () => subagentProgress(progress.events()),
  })
  // What a job's cancel did, or that it did not go through.
  createNoticeToast(children.notice, { key: 'task-detail-cancel', tone: 'info' })
  // One projection per child read; a refresh of the same jobs keeps the rows it already had.
  const childRows = createMemo<readonly SubtaskEntry[]>((previous) => {
    const value = children.read()
    if (value?.availability !== 'available') return previous?.length === 0 ? previous : []
    const rows = leadChildJobRows(value.children, children.pending())
    const previousByKey = previous
      ? new Map(previous.map((entry) => [entry.row.delegationId, entry]))
      : undefined
    const next = rows.map((row, index) => {
      const child = value.children[index]!
      const prior = previousByKey?.get(row.delegationId)
      if (prior && sameChildRow(prior.row, row) && sameChild(prior.child, child)) return prior
      return { row, child }
    })
    return previous &&
      next.length === previous.length &&
      next.every((entry, index) => entry === previous[index])
      ? previous
      : next
  })
  const approvalTurnState = createMemo(() => {
    const current = turn()
    return current && current.intentId === askedIntent() ? current.state : undefined
  })
  const approvals = createMemo(() => {
    const state = approvalTurnState()
    return state === undefined ? [] : openLeadApprovals(state, events())
  })
  // The events arrive ahead of the turn's own state: a new request reads the state at once.
  createEffect(
    () => pendingLeadApprovals(progress.events()).at(-1)?.approvalId,
    (asked) => {
      if (asked && live() && turn()?.state !== 'awaiting_input') void refresh()
    }
  )
  const transcriptWaiting = createMemo(() => {
    const current = turn()
    return current?.intentId === askedIntent() && current?.state === 'awaiting_input'
  })
  const transcriptEvents = createMemo(() =>
    eventsBesideApprovals(events(), approvals(), transcriptWaiting())
  )
  createNoticeToast(() => live() && progress.unreadable() && LEAD_TURN_UNREADABLE_COPY, {
    key: LEAD_TURN_UNREADABLE_KEY,
  })
  // The turn says it, not the row, which is read less often: a turn that ended or moved on waits on
  // nobody, whatever it asked.
  const questionsWaiting = createMemo(() => questionWaiting(progress.events()))
  const waitingOnYou = createMemo(() => {
    const current = turn()
    if (!current) return props.item.status === 'needs_input'
    if (leadTurnEnded(current) || (live() && current.intentId !== askedIntent())) return false
    return taskTurnSignal(current.state) === 'awaiting_input' || questionsWaiting()
  })
  const canWaitOnTurn = createMemo(() => {
    const current = turn()
    return !current || Boolean(current.dispatchId)
  })
  const steps = createMemo(() => {
    const entries = childRows()
    const progressEvents = progress.events()
    const handoffs = entries.length > 0 ? handoffIndex(progressEvents) : undefined
    return taskSteps({
      events: progressEvents,
      children: entries.map(({ row }) => {
        const handoff = handoffs ? handoffFrom(handoffs, row.delegationId) : undefined
        return {
          delegationId: row.delegationId,
          name: row.name,
          state: row.state,
          ...(handoff ? { handoff } : {}),
        }
      }),
      // A message that has not started waits in its conversation: there is nothing to answer here.
      waitingOnYou: waitingOnYou() && canWaitOnTurn(),
    })
  })
  const notStarted = () => (
    <>
      Not started yet.{' '}
      <Show
        when={props.onOpenConversation && channelId()}
        fallback="Open its conversation to start it."
      >
        {(channel) => (
          <Button size="sm" variant="ghost" onClick={() => props.onOpenConversation?.(channel())}>
            Open conversation
          </Button>
        )}
      </Show>
    </>
  )
  const [showEarlier, setShowEarlier] = createSignal(false)
  const fold = createMemo(() => foldTaskSteps(steps()))
  const shownSteps = createMemo(() => {
    const window = fold()
    return showEarlier() ? [...window.earlier, ...window.shown] : window.shown
  })
  // The step the turn's work is drawn under: the one waiting on the person, else the one under way.
  const focusStepId = createMemo(() => {
    const list = steps()
    return (
      list.find((step) => step.status === 'waiting') ??
      list.find((step) => step.status === 'current')
    )?.id
  })

  const answerQuestion = (...input: LeadQuestionAnswerInput) =>
    answerLeadTurnQuestion(props.client, props.workspaceId, turn(), ...input)
  // A turn that ran out of time leaves its question open in the events; no machine takes an answer.
  const onAnswerQuestion = () => (leadTurnEnded(turn()) ? undefined : answerQuestion)

  // The open subtask keeps its last read while a poll re-reads the jobs, so its chat (and the
  // reply being typed there) stays put; it closes only when it is closed.
  const openSubtask = createMemo<SubtaskEntry | undefined>((previous) => {
    const id = subtask()?.delegationId ?? job()?.delegationId
    if (!id) return undefined
    return childRows().find(({ row }) => row.delegationId === id) ?? previous
  })

  const [completing, setCompleting] = createSignal(false)
  let closed = false
  onCleanup(() => {
    closed = true
  })
  let answering = false
  const send = async () => {
    const text = props.draft.trim()
    if (!text || props.sending) return
    setFailure(null)
    // A reply to a turn that waits on a question is its answer: as a message of its own it would
    // wait behind that turn.
    const typed = waitingOnYou() ? typedQuestionAnswer(progress.events(), text) : undefined
    if (typed) {
      if (answering) return
      answering = true
      try {
        await answerLeadTurnQuestion(
          props.client,
          props.workspaceId,
          turn(),
          typed.question.requestId,
          typed.answers,
          typed.question
        )
        props.onDraft('')
        if (!closed) void refresh()
      } catch (error) {
        setFailure(error instanceof Error ? error.message : 'Your answer could not be sent.')
      } finally {
        answering = false
      }
      return
    }
    try {
      await props.onReply(props.item, text)
      if (!closed) void refresh()
    } catch {
      setFailure('Your reply could not be sent. Try again.')
    }
  }
  const reopen = async () => {
    if (completing() || !props.onReopen) return
    setCompleting(true)
    setFailure(null)
    try {
      await props.onReopen(props.item)
    } catch {
      setFailure('This task could not be reopened. Try again.')
    } finally {
      setCompleting(false)
    }
  }
  const complete = async () => {
    if (completing()) return
    setCompleting(true)
    setFailure(null)
    try {
      await props.onComplete(props.item)
    } catch {
      setFailure('This task could not be marked done. Try again.')
    } finally {
      setCompleting(false)
    }
  }

  // A job the lead spun off is cancelled as a job, below its chat.
  const cancellable = () =>
    Boolean(props.onCancel) &&
    !job() &&
    !props.item.task.readOnly &&
    props.item.status !== 'resolved'
  const [confirmingCancel, setConfirmingCancel] = createSignal(false)
  const cancelTask = async () => {
    setConfirmingCancel(false)
    if (completing() || !props.onCancel) return
    setCompleting(true)
    setFailure(null)
    try {
      await props.onCancel(props.item)
      void refresh()
    } catch {
      setFailure('This task could not be cancelled. Try again.')
    } finally {
      setCompleting(false)
    }
  }

  const followUp = async (command: TaskFollowUpCommand) => {
    if (!props.onFollowUp) return
    setFailure(null)
    try {
      await props.onFollowUp(props.item, command)
    } catch {
      setFailure(
        command.op === 'schedule'
          ? 'The follow-up could not be scheduled. Try again.'
          : 'The follow-up could not be cancelled. Try again.'
      )
    }
  }
  const followUps = () => (
    <TaskFollowUps
      followUps={props.item.task.followUps}
      now={props.now}
      {...(props.item.note ? { note: props.item.note } : {})}
      {...(props.onFollowUp && !props.item.task.readOnly
        ? {
            onCancel: (entry: TaskFollowUp) =>
              void followUp({ op: 'cancel', followUpId: entry.id }),
          }
        : {})}
    />
  )

  const [away, setAway] = createSignal(false)
  let heading: HTMLHeadingElement | undefined
  onSettled(() => heading?.focus())
  // A subtask, or a job once it is read, takes the place of what had the keyboard's focus.
  let backToTask: HTMLButtonElement | undefined
  createEffect(
    () => Boolean(openSubtask()),
    (shown) => {
      setAway(false)
      if (!document.activeElement || document.activeElement === document.body)
        (shown && !job() ? backToTask : heading)?.focus()
    },
    { defer: true }
  )

  // Mark as done, a cancelled follow-up, an answered request and Retry all go with their action.
  let root: HTMLDivElement | undefined
  onSettled(() => (root ? keepFocus(root, () => heading) : undefined))

  // Far from the newest step, a button brings the person back down to it.
  let body: HTMLDivElement | undefined
  const measureAway = (element: HTMLElement) =>
    setAway(element.scrollHeight - element.scrollTop - element.clientHeight > 160)

  const meta = () =>
    [
      updatedLabel(props.item.updatedAt, props.now),
      props.projectName ? `#${props.projectName}` : undefined,
    ].filter(Boolean)

  // Someone who can only read the task may have nothing to choose.
  const hasOptions = () =>
    Boolean(props.onOpenConversation && channelId()) ||
    Boolean(props.onOpenSession && turn() && leadDevSessionId(turn()!)) ||
    (!props.item.task.readOnly &&
      (props.item.status !== 'resolved' ||
        Boolean(props.onReopen && taskReopenTarget(props.item.task))))

  /** What was asked for, unless it only repeats the title. */
  const details = () => {
    const { objective, title } = props.item.task
    return objective?.trim() === title.trim() ? undefined : objective
  }

  const touchTarget = () => (props.touch ? 'comfortable' : undefined)

  return (
    <div
      ref={(element) => (root = element)}
      class="flex min-h-0 flex-1 flex-col"
      data-task-detail={props.item.id}
    >
      <header class="flex items-center gap-1 px-2 py-2">
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          touchTarget={touchTarget()}
          tooltip="All tasks"
          aria-label="All tasks"
          onClick={() => props.onBack()}
        >
          <ChevronLeft aria-hidden="true" />
        </ActionButton>
        <span class="min-w-0 flex-1 truncate text-center text-sm text-muted-foreground">
          {props.position.label}
          <Show when={props.position.index >= 0}>
            {' '}
            · {props.position.index + 1} of {props.position.total}
          </Show>
        </span>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          touchTarget={touchTarget()}
          tooltip="Previous task"
          aria-label="Previous task"
          disabled={!props.position.onPrevious}
          onClick={() => props.position.onPrevious?.()}
        >
          <ChevronUp aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          touchTarget={touchTarget()}
          tooltip="Next task"
          aria-label="Next task"
          disabled={!props.position.onNext}
          onClick={() => props.position.onNext?.()}
        >
          <ChevronDown aria-hidden="true" />
        </ActionButton>
        <DropdownMenu>
          <DropdownMenuTrigger
            as={ActionButton}
            variant="ghost"
            size="icon-sm"
            disabled={!hasOptions()}
            touchTarget={touchTarget()}
            tooltip="Task options"
            aria-label="Task options"
          >
            <Ellipsis aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent hideArrow class="min-w-52">
            <Show when={props.onOpenConversation && channelId()}>
              {(channel) => (
                <DropdownMenuItem onSelect={() => props.onOpenConversation?.(channel())}>
                  Open conversation
                </DropdownMenuItem>
              )}
            </Show>
            <Show when={props.onOpenSession && turn() && leadDevSessionId(turn()!)}>
              {(sessionId) => (
                <DropdownMenuItem
                  onSelect={() => props.onOpenSession?.(sessionId(), turn()?.runtimeNodeRefId)}
                >
                  Open in Dev
                </DropdownMenuItem>
              )}
            </Show>
            <Show
              when={
                props.onFollowUp && props.item.status !== 'resolved' && !props.item.task.readOnly
              }
            >
              <For each={FOLLOW_UP_PRESETS}>
                {(preset) => (
                  <DropdownMenuItem
                    onSelect={() => void followUp(followUpPresetCommand(preset, new Date()))}
                  >
                    {preset.label}
                  </DropdownMenuItem>
                )}
              </For>
            </Show>
            <Show when={props.item.status !== 'resolved' && !props.item.task.readOnly}>
              <DropdownMenuItem onSelect={() => void complete()}>Mark as done</DropdownMenuItem>
            </Show>
            <Show
              when={
                props.onReopen && !props.item.task.readOnly && taskReopenTarget(props.item.task)
              }
            >
              <DropdownMenuItem onSelect={() => void reopen()}>Reopen</DropdownMenuItem>
            </Show>
            <Show when={cancellable()}>
              <DropdownMenuItem onSelect={() => setConfirmingCancel(true)}>
                Cancel task
              </DropdownMenuItem>
            </Show>
          </DropdownMenuContent>
        </DropdownMenu>
        <AlertDialog open={confirmingCancel()} onOpenChange={setConfirmingCancel}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel this task?</AlertDialogTitle>
              <AlertDialogDescription>
                The agent stops working on “{props.item.title}”. What it already did stays, and you
                can reopen the task later.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Keep task
              </AlertDialogCancel>
              <AlertDialogAction
                as={Button}
                type="button"
                variant="destructive"
                onClick={() => void cancelTask()}
              >
                Cancel task
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </header>

      <Show
        when={openSubtask()}
        fallback={
          job() ? (
            <div class="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4" data-task-body="">
              <h3
                ref={(element) => (heading = element)}
                tabindex={-1}
                class="m-0 truncate text-lg font-semibold outline-none"
                title={props.item.title}
              >
                {props.item.title}
              </h3>
              <Show
                when={
                  read().state === 'unavailable' || children.read()?.availability === 'unavailable'
                }
                fallback={
                  <div
                    class="flex flex-col gap-2"
                    role="status"
                    aria-busy="true"
                    aria-label="Loading task"
                  >
                    <For each={[0, 1, 2]}>
                      {() => <Skeleton class="h-6 w-full" aria-hidden="true" />}
                    </For>
                  </div>
                }
              >
                <EmptyDescription role="status">
                  This job could not be read right now.{' '}
                  <Button size="sm" variant="ghost" onClick={() => void refresh()}>
                    Retry
                  </Button>
                </EmptyDescription>
              </Show>
            </div>
          ) : (
            <div
              ref={(element) => (body = element)}
              class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4"
              data-task-body=""
              onScroll={(event) => measureAway(event.currentTarget)}
            >
              <div class="flex flex-col gap-2">
                <h3
                  ref={(element) => (heading = element)}
                  tabindex={-1}
                  class="m-0 truncate text-lg font-semibold outline-none"
                  title={props.item.title}
                >
                  {props.item.title}
                </h3>
                <Show when={details()}>
                  {(objective) => (
                    <p class="m-0 line-clamp-4 text-sm wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                      {objective()}
                    </p>
                  )}
                </Show>
                <p class="m-0 truncate text-xs text-muted-foreground">
                  <span class={TASK_STATUS_TEXT[props.item.status]}>
                    {TASK_OVERVIEW_STATUS_LABELS[props.item.status]}
                  </span>
                  <For each={meta()}>{(part) => <> · {part}</>}</For>
                </p>
              </div>

              <section
                aria-label="Steps"
                class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
                data-task-steps=""
              >
                <Show when={read().state === 'loading'}>
                  <div
                    class="flex flex-col gap-2"
                    role="status"
                    aria-busy="true"
                    aria-label="Loading steps"
                  >
                    <For each={[0, 1, 2]}>
                      {() => <Skeleton class="h-6 w-full" aria-hidden="true" />}
                    </For>
                  </div>
                </Show>
                <Show when={read().state === 'unavailable'}>
                  <EmptyDescription role="status">
                    Steps could not be read right now.{' '}
                    <Button size="sm" variant="ghost" onClick={() => void refresh()}>
                      Retry
                    </Button>
                  </EmptyDescription>
                </Show>
                <Show when={read().state === 'ready'}>
                  <Show when={fold().earlier.length > 0}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="self-start"
                      aria-expanded={showEarlier() ? 'true' : 'false'}
                      onClick={() => setShowEarlier((value) => !value)}
                    >
                      <Show when={showEarlier()} fallback={<ChevronRight aria-hidden="true" />}>
                        <ChevronDown aria-hidden="true" />
                      </Show>
                      <span class="text-muted-foreground">
                        {showEarlier() ? 'Hide steps' : earlierStepsLabel(fold().earlier.length)}
                      </span>
                    </Button>
                  </Show>
                  <Show
                    when={steps().length > 0}
                    fallback={
                      <EmptyDescription>
                        <Show
                          when={turn()?.dispatchId}
                          fallback={
                            (props.item.task.lifecycleState === 'queued' &&
                              props.item.note?.text) ||
                            (props.item.status === 'resolved'
                              ? 'This task ended without any steps.'
                              : turn()
                                ? notStarted()
                                : 'No steps yet. They appear once the agent starts.')
                          }
                        >
                          {/* The turn's own work follows below once there is some. */}
                          <Show when={transcriptEvents().length === 0}>
                            {leadTurnEnded(turn())
                              ? 'The agent stopped before it shared any steps.'
                              : 'The agent has not shared its steps yet.'}
                          </Show>
                        </Show>
                      </EmptyDescription>
                    }
                  >
                    <ol class="m-0 flex list-none flex-col p-0" data-task-step-list="">
                      <For each={shownSteps()} keyed={(step) => step.id}>
                        {(step) => (
                          <TaskStepRow step={step()}>
                            <Show when={step().id === focusStepId() && turn()?.dispatchId}>
                              <div class="flex flex-col gap-2 pt-2">
                                <LeadApprovalDecision
                                  approvals={approvals()}
                                  canDecide={props.isOwner === true}
                                  onClosed={() => void refresh()}
                                  {...(props.alwaysAllow
                                    ? {
                                        onAlwaysAllow: (
                                          approval: PendingLeadApproval,
                                          proposal: OctyRuleProposal
                                        ) => props.alwaysAllow!(proposal, approval.approvalId),
                                      }
                                    : {})}
                                  onDecide={decideApproval()}
                                />
                                <LeadTurnTranscript
                                  events={transcriptEvents()}
                                  state={workState()}
                                  onAnswerQuestion={onAnswerQuestion()}
                                  clampProse
                                />
                              </div>
                            </Show>
                          </TaskStepRow>
                        )}
                      </For>
                    </ol>
                  </Show>
                  {/* No step to hang the work under: the turn's work follows the checklist. */}
                  <Show
                    when={
                      !focusStepId() &&
                      turn()?.dispatchId &&
                      (!leadTurnEnded(turn()) || transcriptEvents().length > 0)
                    }
                  >
                    <LeadTurnTranscript
                      events={transcriptEvents()}
                      state={workState()}
                      onAnswerQuestion={onAnswerQuestion()}
                      clampProse
                    />
                  </Show>
                </Show>
              </section>

              {followUps()}

              <Show when={childRows().length > 0}>
                <section aria-label="Subtasks" class="flex flex-col gap-1" data-task-subtasks="">
                  <h4 class="m-0 px-1 text-sm text-muted-foreground">
                    Subtasks · {childRows().length}
                  </h4>
                  <ul class="m-0 flex list-none flex-col p-0">
                    <For each={childRows()} keyed={(entry) => entry.row.delegationId}>
                      {(entry) => (
                        <li>
                          <Button
                            type="button"
                            variant="ghost"
                            class="h-auto w-full min-w-0 justify-start"
                            onClick={() => {
                              const started = turn()
                              if (started)
                                setSubtask({
                                  delegationId: entry().row.delegationId,
                                  turn: started,
                                })
                            }}
                          >
                            <TaskStatusRing
                              kind={
                                entry().row.state === 'completed'
                                  ? 'done'
                                  : entry().row.state === 'failed' ||
                                      entry().row.state === 'cancelled'
                                    ? 'failed'
                                    : 'current'
                              }
                              size="sm"
                            />
                            <span class="min-w-0 flex-1 truncate text-left text-sm">
                              {childHandoffFor(progress.events(), entry().row.delegationId) ??
                                entry().row.name}
                            </span>
                            <span class="sr-only">{leadChildStateLabel(entry().row.state)}</span>
                            <span class="max-w-1/3 shrink-0 truncate text-xs text-muted-foreground">
                              {entry().row.name}
                            </span>
                          </Button>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              </Show>

              {props.results}
            </div>
          )
        }
      >
        {(entry) => (
          <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-4">
            <Show
              when={job()}
              fallback={
                <Button
                  size="sm"
                  variant="ghost"
                  class="self-start"
                  ref={(element: HTMLButtonElement) => (backToTask = element)}
                  onClick={() => setSubtask(undefined)}
                >
                  <ChevronLeft aria-hidden="true" />
                  Back to the task
                </Button>
              }
            >
              <div class="flex flex-col gap-1" data-task-job="">
                <h3
                  ref={(element) => (heading = element)}
                  tabindex={-1}
                  class="m-0 truncate text-lg font-semibold outline-none"
                  title={props.item.title}
                >
                  {props.item.title}
                </h3>
                <p class="m-0 truncate text-xs text-muted-foreground">
                  <span class={TASK_STATUS_TEXT[props.item.status]}>
                    {TASK_OVERVIEW_STATUS_LABELS[props.item.status]}
                  </span>
                  <For each={meta()}>{(part) => <> · {part}</>}</For>
                </p>
              </div>
              {followUps()}
            </Show>
            <AgentSubtask
              client={props.client}
              workspaceId={props.workspaceId}
              dispatchId={turn()?.dispatchId ?? ''}
              messageId={turn()?.messageId ?? ''}
              child={entry().child}
              handoff={childHandoffFor(progress.events(), entry().row.delegationId)}
              onOpenSession={props.onOpenSession}
              renderAgentPane={props.renderAgentPane}
              cancel={entry().row.cancel}
              onCancel={() => void children.cancel(entry().row.delegationId, entry().row.name)}
            />
          </div>
        )}
      </Show>

      <footer class="relative flex flex-col gap-2 px-3 pb-3" data-task-footer="">
        <Show when={away()}>
          <ActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            class="absolute -top-11 left-1/2 -translate-x-1/2"
            tooltip="Scroll to latest"
            aria-label="Scroll to latest"
            onClick={() => body?.scrollTo({ top: body.scrollHeight, behavior: scrollMotion() })}
          >
            <ArrowDown aria-hidden="true" />
          </ActionButton>
        </Show>
        <Show when={props.item.status === 'ready_for_review' && !props.item.task.readOnly}>
          <Button
            variant="secondary"
            class="self-start"
            touchTarget={touchTarget()}
            disabled={completing()}
            onClick={() => void complete()}
          >
            <Check aria-hidden="true" />
            Mark as done
          </Button>
        </Show>
        <Show when={!job()}>
          <form
            data-message-reply=""
            onSubmit={(event) => {
              event.preventDefault()
              void send()
            }}
          >
            <InputGroup>
              <InputGroupTextarea
                class="max-h-32 min-h-6"
                rows={1}
                placeholder={
                  channelId() || props.item.status === 'resolved'
                    ? 'Reply to task'
                    : 'Reply once the agent starts'
                }
                aria-label="Reply to task"
                value={props.draft}
                disabled={!channelId()}
                readonly={props.sending}
                onInput={(event) => props.onDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  // Safari marks the Enter that commits a candidate only by its key code.
                  const composing = event.isComposing || event.keyCode === 229
                  if (event.key === 'Enter' && !event.shiftKey && !composing) {
                    event.preventDefault()
                    void send()
                  }
                }}
              />
              <InputGroupAddon align="block-end">
                <Show when={props.voice}>
                  {(voice) => (
                    <TaskDictationButton
                      voice={voice()}
                      draft={props.draft}
                      onDraft={props.onDraft}
                      disabled={!channelId() || props.sending}
                    />
                  )}
                </Show>
                <ActionButton
                  type="submit"
                  variant="default"
                  size={props.touch ? 'icon-sm' : 'icon-xs'}
                  touchTarget={touchTarget()}
                  class="ms-auto"
                  tooltip="Send reply"
                  aria-label="Send reply"
                  disabled={!props.draft.trim() || props.sending || !channelId()}
                >
                  <ArrowUp aria-hidden="true" />
                </ActionButton>
              </InputGroupAddon>
            </InputGroup>
          </form>
        </Show>
      </footer>
    </div>
  )
}

const STEP_STATUS_LABELS: Readonly<Record<TaskStep['status'], string>> = {
  done: 'Done',
  current: 'In progress',
  waiting: 'Waiting on you',
  upcoming: 'Not started',
  failed: 'Failed',
}

/** One step: its ring on the rail, its title, its detail, and anything that hangs under it. */
function TaskStepRow(props: { step: TaskStep; children?: JSX.Element }) {
  const strong = () => props.step.status === 'current' || props.step.status === 'waiting'
  return (
    <li class="relative flex gap-3 pb-3 last:pb-0" data-task-step={props.step.status}>
      <span
        aria-hidden="true"
        class="absolute start-2.25 top-6 bottom-0 w-px bg-border [li:last-child>&]:hidden"
      />
      <span class="relative mt-0.5 flex rounded-full bg-card">
        <TaskStatusRing kind={props.step.status} />
      </span>
      <div class="flex min-w-0 flex-1 flex-col">
        <span
          class={cn(
            'truncate text-sm',
            strong() ? 'font-medium text-foreground' : 'text-muted-foreground',
            props.step.status === 'failed' && 'text-destructive'
          )}
          title={props.step.title}
        >
          {props.step.title}
        </span>
        {/* The ring says where a step stands by shape and colour alone. */}
        <Show when={props.step.status !== 'waiting'}>
          <span class="sr-only" data-task-step-status="">
            {STEP_STATUS_LABELS[props.step.status]}
          </span>
        </Show>
        <Show when={props.step.status === 'waiting' && props.step.id !== WAITING_ON_YOU_STEP}>
          <span class="text-sm text-warning">waiting on you</span>
        </Show>
        <Show when={props.step.detail}>{(detail) => <StepDetail text={detail()} />}</Show>
        {props.children}
      </div>
    </li>
  )
}

/** A step's detail: long ones fold to two lines behind "Show more". */
function StepDetail(props: { text: string }) {
  const [open, setOpen] = createSignal(false)
  const long = () => props.text.length > 160 || props.text.includes('\n')
  return (
    <span class="flex min-w-0 flex-col items-start">
      <span
        class={cn(
          'max-w-full text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground',
          long() && !open() && 'line-clamp-2'
        )}
      >
        {props.text}
      </span>
      <Show when={long()}>
        <Button
          type="button"
          variant="link"
          size="2xs"
          aria-expanded={open() ? 'true' : 'false'}
          onClick={() => setOpen((value) => !value)}
        >
          {open() ? 'Show less' : 'Show more'}
        </Button>
      </Show>
    </span>
  )
}
