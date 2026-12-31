import {
  ApiClientError,
  MachineNotConnectedError,
  type AgentHqApiClient,
} from '@adea-ai/api-client'
import type { ApiLeadTurnStatus, ApiRequestedRoleModelSelections } from '@adea-ai/api-client'
import type {
  ApiModelFundingSource,
  ApiModelFundingView,
} from '@adea-ai/api-client/model-connections'
import {
  TASK_FOLLOW_UP_MESSAGE_KEY,
  type AgentSummary,
  type TaskFollowUp,
  type TaskLeadJobState,
  type TaskSummary,
} from '@adea-ai/types'
import { pageIdle } from '@adea-ai/state/visible-interval'
import { createEffect, createSignal, onCleanup } from 'solid-js'

import {
  backgroundAdmission,
  backgroundErrorCode,
  HOST_DOWN,
  readBackgroundHold,
  type BackgroundAdmission,
  type BackgroundSource,
} from './background-admission'
import type { BackgroundWorkHold } from './platform'
import { leadTurnMachineRefusalCopy } from './lead-turn-presentation'
import { leadFundingBinding, leadTurnRefusalState } from './lead-turn-state'
import { shortTitle } from './new-conversation-model'
import { createClientRequestId } from './request-id'
import type { TaskRunNote } from './task-run-notes'

/**
 * The board and Octy, in step (#kanban-agents): a queued task the lead may take is picked up by this
 * machine's lead, moved to In progress, run as a lead turn in its own conversation, and
 * moved to In review when the lead finishes (or straight to Completed, when the person turned review
 * off). One task runs at a time per workspace, in priority order. Everything goes through the routes the board and the Agent view already use, so it works
 * the same with no account (the machine's own store) and signed in (Adea, relayed to the machine).
 *
 * Queueing a task is the person's go-ahead for the lead to take it, not for spending: before the
 * runner starts a turn it passes the same payer gate a chat turn does. The prepared model's funding
 * must be ready and the person must confirm the payer (`confirmPayer`, the shell's Confirm payer
 * dialog). Until then the task stays queued with the reason on its card, and the turn waits
 * undispatched in the task's conversation, where its own Confirm payer and Start also start it.
 *
 * A task's follow-ups are fired here too: once one is due and its task is waiting for review, the
 * runner asks the lead to do the check in the task's conversation, marks it fired (which puts the
 * task back to In progress; the version check lets only one machine fire it), and follows the turn
 * back to review like any other run. The fire records the turn, so when the machine that fired it
 * stops before starting that turn, another machine finishes the same one instead of leaving the task
 * In progress. A follow-up the agent proposed waits while background work is paused; one the person
 * set still fires (adea#442).
 */

const PRIORITY_ORDER: Readonly<Record<TaskSummary['priority'], number>> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
}
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out'])
const POLL_MS = 3_000
/** After this many reads a run is a long one, and is read every {@link LONG_RUN_POLL_MS}. */
const LONG_RUN_AFTER = 20
const LONG_RUN_POLL_MS = 10_000
/**
 * How far apart a long run's reads are once nobody has touched the window for a while, as the turn's
 * own controls do: a run left overnight must not spend the hosted database's daily quota. One that
 * waits for the person's answer has nothing to record, and is read less still.
 */
const IDLE_RUN_POLL_MS = 30_000
const IDLE_ANSWER_POLL_MS = 60_000
const RETRY_MS = 30_000
/**
 * The longest a task that keeps not starting waits between attempts. Each attempt is about five
 * requests to Adea, and one that can never succeed (its turn's intent expired) used to repeat every
 * minute for as long as a window stayed open. A day of that is more database queries than
 * octy.ink's daily quota.
 */
export const TASK_RETRY_MAX_MS = 600_000
/**
 * A card held by paused background work is looked at again this soon, to start soon on resume: just
 * under {@link RETRY_MS}, so the next look does not miss it by a moment and leave it for another.
 */
const HELD_RETRY_MS = 25_000
/**
 * A fired follow-up whose task has not moved since is another machine's to finish for this long
 * (it starts the turn right after firing); then any machine may.
 */
const UNFINISHED_CHECK_MS = 60_000
/**
 * How long one start or read of a turn may take. The runner does one task at a time, so a machine
 * that never answers (seen Dec 25, adea#438) would otherwise hold every other task and follow-up
 * until the window reloads. A start is the same command each time, so trying again starts nothing
 * twice.
 */
export const TASK_TURN_CALL_MS = 60_000
/** Adea and a machine stamp a fire and its task write together, a few milliseconds apart at most. */
const SAME_WRITE_MS = 1_000
/**
 * A turn that was not prepared within this long of its message never can be: Adea hands its intent
 * out for 15 minutes, a signed-out machine for 30. Each new message for the same work waits twice
 * as long as the last, up to a limit, so a task that cannot start does not fill its conversation.
 */
const INTENT_MS = 30 * 60_000
/** The longest wait before work whose turn ran out unanswered is asked for again. */
const LAPSED_WAIT_MS = 60 * 60_000
/** The same for work nothing here could prepare, which a new message seldom changes. */
const UNPREPARED_WAIT_MS = 4 * 60 * 60_000
/** How many of a work's keys one pass tries before it leaves the task for the next. */
const MAX_POSTS = 8
const roundKey = (key: string, round: number) => (round === 1 ? key : `${key}:${round}`)
/** The runs this machine started, so a reload resumes them and never adopts a person's task. */
const RUNS_KEY = 'adea.task-runs.v1'

type TaskCommand = ReturnType<typeof command>
type Run = Readonly<{
  taskId: string
  channelId: string
  intentId: string
  /**
   * The exact start this runner sent, kept before it is sent. Replaying it is the receipt that the
   * runner's start landed: a task a person started answers it with a conflict, and is never run.
   */
  start?: TaskCommand
  /**
   * The follow-up this run does. Firing it is the runner's claim on the task, so a reload resumes
   * the turn on it the way a recorded start does.
   */
  followUpId?: string
  /** The turn ended without an answer: kept so a reload still says so, and never followed again. */
  stopped?: true
}>

/** What a task says once its run ended without an answer. */
const STOPPED_NOTE: TaskRunNote = {
  tone: 'blocked',
  text: 'Octy stopped. Open its conversation.',
  stopped: true,
}

/** Whether a run's task is still the lead's; a check may also be on a task nobody holds. */
const leadHolds = (run: Run, task: TaskSummary, leadId: string | undefined) =>
  task.agentId === leadId || (run.followUpId !== undefined && !task.agentId)

/** What is kept under a key, by workspace; damaged, it starts over, so the next save is kept. */
function storedByWorkspace<Kept>(key: string): Record<string, Kept> {
  const text = globalThis.localStorage?.getItem(key)
  try {
    const all: unknown = JSON.parse(text ?? '{}')
    return all && typeof all === 'object' ? (all as Record<string, Kept>) : {}
  } catch {
    return {}
  }
}

function storedRuns(workspaceId: string): Run[] {
  try {
    const all = storedByWorkspace<Run[]>(RUNS_KEY)
    return Array.isArray(all[workspaceId]) ? all[workspaceId]! : []
  } catch {
    return []
  }
}

/** The turn this device's runner has on a task, while it runs. */
export const taskRunIntent = (workspaceId: string, taskId: string): string | undefined =>
  storedRuns(workspaceId).find((run) => run.taskId === taskId && !run.stopped)?.intentId

function saveRuns(workspaceId: string, runs: readonly Run[]) {
  try {
    const all = storedByWorkspace<readonly Run[]>(RUNS_KEY)
    all[workspaceId] = runs
    globalThis.localStorage?.setItem(RUNS_KEY, JSON.stringify(all))
  } catch {
    // Without storage a reload starts over; idempotency keys keep the rerun on the same turn.
  }
}

/**
 * The model each runner message asked for, by its idempotency key: a retry (or a reload) sends the
 * very same selection, since Adea refuses a replayed message whose model changed.
 */
const MODELS_KEY = 'adea.task-run-models.v1'

function storedModels(workspaceId: string): Record<string, ApiRequestedRoleModelSelections | null> {
  try {
    const all =
      storedByWorkspace<Record<string, ApiRequestedRoleModelSelections | null>>(MODELS_KEY)
    const kept = all[workspaceId]
    return kept && typeof kept === 'object' ? kept : {}
  } catch {
    return {}
  }
}

function saveModels(
  workspaceId: string,
  models: Record<string, ApiRequestedRoleModelSelections | null>
) {
  try {
    const all = storedByWorkspace<unknown>(MODELS_KEY)
    // Bounded: the newest keys only, so an old workspace never grows without end.
    all[workspaceId] = Object.fromEntries(Object.entries(models).slice(-64))
    globalThis.localStorage?.setItem(MODELS_KEY, JSON.stringify(all))
  } catch {
    // Without storage a reload resolves again; a refused replay reads the turn already there.
  }
}

/** The last message the runner asked the lead with for one piece of work, and the turn it opened. */
type Asked = Readonly<{
  /** Which of the work's keys it went under, from 1. */
  round: number
  channelId: string
  /** Absent when that key holds other words: only the round is known. */
  turn?: Readonly<{ intentId: string; sentAt: number }>
  /** What it said, as a {@link wordsKey}: the text itself is sealed everywhere else. */
  words: string
  /** A reopened app has asked again before the wait was over, which it does once. */
  early?: true
  /** The turn was read from the conversation: another machine may have claimed the task with it. */
  found?: true
  /** The turns the task was claimed with: queued again, it asks for another. */
  ran?: readonly string[]
}>
/**
 * Kept by the work's key, so a retry or a reload reads the same turn and posts nothing: Adea answers
 * a repeated message with a conflict, which does not say which turn it had.
 */
const ASKED_KEY = 'adea.task-run-messages.v1'

function storedAsked(workspaceId: string, key: string): Asked | undefined {
  try {
    const all = storedByWorkspace<Record<string, Asked>>(ASKED_KEY)
    return all[workspaceId]?.[key]
  } catch {
    return undefined
  }
}

function saveAsked(workspaceId: string, key: string, asked: Asked) {
  try {
    const all = storedByWorkspace<Record<string, Asked>>(ASKED_KEY)
    const { [key]: _before, ...rest } = all[workspaceId] ?? {}
    all[workspaceId] = Object.fromEntries([...Object.entries(rest), [key, asked]].slice(-64))
    globalThis.localStorage?.setItem(ASKED_KEY, JSON.stringify(all))
  } catch {
    // Without storage a reload finds its message in the conversation again.
  }
}

/** Notes that a task was claimed with a run's turn, so queueing it again is a new request. */
function noteRan(workspaceId: string, { taskId, intentId, followUpId }: Run) {
  if (followUpId) return
  const key = taskRunKey(taskId)
  const asked = storedAsked(workspaceId, key)
  if (!asked || asked.ran?.includes(intentId)) return
  saveAsked(workspaceId, key, { ...asked, ran: [...(asked.ran ?? []), intentId].slice(-16) })
}

/** Turns recorded for other work: two tasks may share a conversation and the same words. */
function turnsOfOthers(workspaceId: string, key: string): ReadonlySet<string> {
  try {
    const all = storedByWorkspace<Record<string, Asked>>(ASKED_KEY)
    const kept = Object.entries(all[workspaceId] ?? {}) as [string, Asked][]
    return new Set(
      kept
        .filter(([other]) => other !== key)
        .flatMap(([, { turn, ran }]) => [...(turn ? [turn.intentId] : []), ...(ran ?? [])])
    )
  } catch {
    return new Set()
  }
}

/** Tells a task's words from its later ones (FNV-1a, with their length). */
function wordsKey(words: string): string {
  let hash = 0x811c9dc5
  for (const character of words) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${words.length}:${hash.toString(16)}`
}

/**
 * Records a task's run in place of any other; answers how to put back the one it replaced, unless
 * another window has recorded its own since.
 */
function recordRun(workspaceId: string, run: Run): () => void {
  const before = storedRuns(workspaceId).find((stored) => stored.taskId === run.taskId)
  const put = (kept: Run | undefined) =>
    saveRuns(workspaceId, [
      ...storedRuns(workspaceId).filter((stored) => stored.taskId !== run.taskId),
      ...(kept ? [kept] : []),
    ])
  put(run)
  return () => {
    const kept = storedRuns(workspaceId).find((stored) => stored.taskId === run.taskId)
    if (JSON.stringify(kept) === JSON.stringify(run)) put(before)
  }
}

/** Whether a run is on disk. With no storage at all nothing can be kept, and nothing is claimed. */
const runKept = (workspaceId: string, run: Run) =>
  !globalThis.localStorage ||
  storedRuns(workspaceId).some((stored) => stored.intentId === run.intentId)

/** Drops a task's run once it has nothing left to resume. */
const forget = (workspaceId: string, taskId: string) =>
  saveRuns(
    workspaceId,
    storedRuns(workspaceId).filter((stored) => stored.taskId !== taskId)
  )

/** A job the lead spun off that has not ended: its own turn runs it, never this runner. */
const JOB_ENDED = new Set<TaskLeadJobState>([
  'completed',
  'failed',
  'cancelled',
  'manual_intervention',
])
const runsAsJob = (task: TaskSummary) => Boolean(task.job && !JOB_ENDED.has(task.job.state))

/** Whether a queued task is the lead's to start, whatever it depends on. */
const takeable = (task: TaskSummary, leadId: string, skip: ReadonlySet<string>) =>
  task.lifecycleState === 'queued' &&
  !runsAsJob(task) &&
  // Its words did not open here: the placeholder shown for them is not work to do.
  !task.unopened &&
  !skip.has(task.id) &&
  (!task.agentId || task.agentId === leadId)

/**
 * The next task the lead should take: queued, its own or nobody's, every dependency done. `settled`
 * names the dependencies that `tasks` does not list and that hold nothing back.
 */
export function nextRunnableTask(
  tasks: readonly TaskSummary[],
  leadId: string,
  skip: ReadonlySet<string> = new Set(),
  settled: ReadonlySet<string> = new Set()
): TaskSummary | undefined {
  let byId: Map<string, TaskSummary> | undefined
  let best: TaskSummary | undefined
  for (const task of tasks) {
    if (!takeable(task, leadId, skip)) continue
    if (task.dependencyIds.length) {
      const dependencies = (byId ??= new Map(tasks.map((entry) => [entry.id, entry])))
      const ready = task.dependencyIds.every((id) => {
        const dependency = dependencies.get(id)
        return dependency ? dependency.lifecycleState === 'completed' : settled.has(id)
      })
      if (!ready) continue
    }
    if (!best) {
      best = task
      continue
    }
    // Keep the first on a tie, as the stable sort did.
    const order =
      PRIORITY_ORDER[task.priority] - PRIORITY_ORDER[best.priority] ||
      task.createdAt.localeCompare(best.createdAt)
    if (order < 0) best = task
  }
  return best
}

/**
 * The follow-up the lead should do next: due, scheduled on a task waiting for review that is the
 * lead's or nobody's. A task the agent is still working holds its follow-ups until it is done.
 * `held` names follow-ups that wait (background work is paused): the task's next one goes ahead.
 */
export function nextDueFollowUp(
  tasks: readonly TaskSummary[],
  leadId: string,
  at: number,
  skip: ReadonlySet<string> = new Set(),
  held: ReadonlySet<string> = new Set()
): Readonly<{ task: TaskSummary; followUp: TaskFollowUp }> | undefined {
  let found: Readonly<{ task: TaskSummary; followUp: TaskFollowUp }> | undefined
  for (const task of tasks) {
    if (task.lifecycleState !== 'in_review' || task.unopened || skip.has(task.id)) continue
    if (task.agentId && task.agentId !== leadId) continue
    let followUp: TaskFollowUp | undefined
    for (const entry of task.followUps ?? []) {
      if (entry.state !== 'scheduled' || held.has(entry.id)) continue
      if (!followUp || entry.dueAt.localeCompare(followUp.dueAt) < 0) followUp = entry
    }
    if (!followUp || Date.parse(followUp.dueAt) > at) continue
    if (!found || followUp.dueAt < found.followUp.dueAt) found = { task, followUp }
  }
  return found
}

/**
 * A follow-up some machine fired and has not finished: its task went back to In progress with the
 * fire and nothing has written to it since, for longer than a start takes. The fire names its turn.
 * A task anyone moved, edited or cancelled after the fire is left alone, and so is a check in
 * `stopped`, whose turn ended without an answer: that is the person's to decide.
 */
export function unfinishedFollowUp(
  tasks: readonly TaskSummary[],
  leadId: string,
  at: number,
  skip: ReadonlySet<string> = new Set(),
  stopped: ReadonlySet<string> = new Set()
): Readonly<{ task: TaskSummary; followUp: TaskFollowUp; intentId: string }> | undefined {
  for (const task of tasks) {
    if (task.lifecycleState !== 'in_progress' || task.unopened || skip.has(task.id)) continue
    if (task.agentId && task.agentId !== leadId) continue
    let last: TaskFollowUp | undefined
    for (const entry of task.followUps ?? []) {
      if (entry.state !== 'fired' || !entry.firedAt) continue
      if (!last?.firedAt || entry.firedAt.localeCompare(last.firedAt) > 0) last = entry
    }
    if (!last?.intentId || stopped.has(last.id)) continue
    const firedAt = Date.parse(last.firedAt!)
    if (Math.abs(Date.parse(task.updatedAt) - firedAt) > SAME_WRITE_MS) continue
    if (at - firedAt < UNFINISHED_CHECK_MS) continue
    return { task, followUp: last, intentId: last.intentId }
  }
  return undefined
}

/** The lead's prompt for a follow-up: the check it scheduled, now due. */
export function followUpPrompt(task: TaskSummary, followUp: TaskFollowUp): string {
  return [
    `Follow-up on the task "${task.title}": ${followUp.title}`,
    '',
    'This check was scheduled for now. Do it, then say what you found and whether the task needs anything else.',
  ].join('\n')
}

/** The lead's prompt for a task: what to do, and how the person will know it is done. */
export function taskPrompt(task: TaskSummary): string {
  const objective = task.objective?.trim()
  return [
    `Task: ${task.title}`,
    ...(objective && objective !== task.title ? ['', objective] : []),
    '',
    'Work on this task. When you are done, say what you changed and how to check it.',
  ].join('\n')
}

const taskRunKey = (taskId: string) => `task-run:${taskId}`
/** A turn to start, and whether this pass posted its message. */
type OpenedTurn = Readonly<{ intentId: string; turn: ApiLeadTurnStatus; posted?: boolean }>
type Work = Readonly<{ key: string; body: string; followUp?: TaskFollowUp }>
/** What the runner asks the lead for, and the key it asks under. */
const taskWork = (task: TaskSummary): Work => ({
  key: taskRunKey(task.id),
  body: taskPrompt(task),
})
const followUpWork = (task: TaskSummary, followUp: TaskFollowUp): Work => ({
  key: `${TASK_FOLLOW_UP_MESSAGE_KEY}${followUp.id}`,
  body: followUpPrompt(task, followUp),
  followUp,
})

/** A start held back; `hostDown` when its hold is unknown because the host that keeps it is not up. */
type HeldAdmission = Extract<BackgroundAdmission, { admitted: false }> &
  Readonly<{ hostDown?: boolean }>

/** Why paused or unconfirmed background work holds a queued card, in words for the card. */
export function taskRunHeldCopy(admission: HeldAdmission): string {
  if (admission.reason === 'background_paused')
    return 'Background work is paused. Resume to let Octy start it.'
  return admission.hostDown
    ? 'Waiting for the Pi host to start.'
    : 'Waiting to confirm background work is on.'
}

/** A ready funding view: the model and the payer a start would spend with. */
export type TaskRunFunding = Extract<ApiModelFundingView, { state: 'ready' }>

/** What the person confirms before a task's turn starts: the task, its turn, the model and payer. */
export type TaskPayerRequest = Readonly<{
  workspaceId: string
  task: TaskSummary
  intentId: string
  funding: TaskRunFunding
  /** Set when the start is a due follow-up check rather than the task's first run. */
  followUp?: TaskFollowUp
}>

/** A task's card while its start waits on the person's payer confirmation. */
export const TASK_RUN_PAYER_COPY = 'Confirm the payer to start. Open its conversation.'

/** Why the lead could not take a task, in words for its card. */
export function taskRunBlockedCopy(error: unknown): string {
  if (error instanceof MachineNotConnectedError) return 'Waiting for your machine to connect.'
  if (error instanceof ApiClientError) {
    if (error.status === 503 || error.code === 'local_agent_unavailable')
      return 'Waiting for Pi Roam to start.'
    if (error.status === 401 || error.status === 403) return 'Sign in again so Octy can start.'
  }
  if (leadTurnRefusalState(error)) return 'Octy can’t start this here. Open its conversation.'
  return 'Octy couldn’t start. Retrying shortly.'
}

const command = (prefix: string, expectedVersion?: number) => {
  const id = createClientRequestId()
  return {
    correlationId: `runner:${prefix}:${id}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    idempotencyKey: `${prefix}:${id}`,
    requestId: id,
  }
}

export function createTaskAgentRunner(options: {
  client: AgentHqApiClient
  enabled: () => boolean
  workspaceId: () => string | undefined
  tasks: () => readonly TaskSummary[] | undefined
  lead: () => AgentSummary | undefined
  /**
   * Whether a finished run waits in In review for the person (the default) or goes straight to
   * Completed.
   */
  review?: () => boolean
  /**
   * Whether a conversation is one the lead takes turns in: a project's own chat is not, though a
   * task opened before it ran is linked to it. Undefined when it is not known.
   */
  takesLeadTurns?: (channelId: string) => boolean | undefined
  /**
   * How far a conversation has got, as the window already knows it. A task the person starts there
   * is looked at as soon as this moves, not at the end of its wait.
   */
  conversationSequence?: (channelId: string) => number | undefined
  /** The person this runner works for. */
  userId?: () => string | undefined
  /** Re-reads the board after the runner moved a task. */
  refresh: () => void
  /**
   * Puts a task the runner just wrote into the shared cache, so its row moves straight to the
   * new state (Working, then Ready for review) instead of showing the stale one until a re-read.
   */
  settle?: (workspaceId: string, task: TaskSummary) => void
  /** A task's conversation was made: signed out, no event tells the channel list about it. */
  onConversation?: () => void
  /**
   * The payer gate (the chat's Confirm payer): resolves true only once the person confirmed the
   * model and payer for this start. Absent, nothing the runner takes is ever started by it; the
   * person starts the turn from the task's conversation.
   */
  confirmPayer?: (request: TaskPayerRequest) => Promise<boolean>
  /**
   * Reads the lead's background-work hold now (adea#442). A card queued for Octy is unattended
   * work: it starts only while the hold says on. Absent where the host keeps no holds.
   */
  /**
   * The model the lead's turn asks for (lead-model-request.ts): the workspace's configured lead
   * model at a level it runs at, exactly as a chat turn on "Default". Absent, the machine picks,
   * which the Dec 21 walk saw refused at prepare ("Setup blocked", Model "Default").
   */
  modelSelections?: (
    workspaceId: string,
    key: string
  ) => Promise<ApiRequestedRoleModelSelections | undefined>
  /** Who pays, as set in Settings › Octy (the chat's default payer); sent with the turn. */
  payer?: (workspaceId: string) => ApiModelFundingSource | undefined
  backgroundHold?: () =>
    | ((workspaceId: string, lead: AgentSummary) => Promise<BackgroundWorkHold>)
    | undefined
  /** Shares what the runner says about each task with the rest of the window. */
  onNotes?: (notes: ReadonlyMap<string, TaskRunNote>) => void
  /** Whether nobody has touched the window for a while; the page's own by default. */
  idle?: () => boolean
  sleep?: (ms: number) => Promise<void>
  /** How long one start or read of a turn may take ({@link TASK_TURN_CALL_MS}). */
  turnCallMs?: number
  now?: () => number
}) {
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
  const now = options.now ?? (() => Date.now())
  const idle = options.idle ?? pageIdle
  const [notes, setNotes] = createSignal<ReadonlyMap<string, TaskRunNote>>(new Map())
  // Kept beside the signal: several notes may be written before the signal settles.
  let said: ReadonlyMap<string, TaskRunNote> = new Map()
  const say = (next: ReadonlyMap<string, TaskRunNote>) => {
    said = next
    setNotes(next)
    options.onNotes?.(next)
  }
  // Where the task sat on the board when its note was said.
  const saidIn = new Map<string, TaskSummary['lifecycleState'] | undefined>()
  const note = (
    taskId: string,
    value: TaskRunNote | undefined,
    // A run's note is about a task In progress, which the board may not have re-read yet.
    place = options.tasks()?.find((task) => task.id === taskId)?.lifecycleState
  ) => {
    const next = new Map(said)
    if (value) next.set(taskId, value)
    else next.delete(taskId)
    saidIn.set(taskId, place)
    say(next)
  }
  /** Why a task waits is no longer true once a person moved it or gave it to another agent. */
  const dropStaleNotes = (tasks: readonly TaskSummary[], leadId: string | undefined) => {
    const stale = tasks.filter(
      (task) =>
        said.get(task.id)?.tone === 'blocked' &&
        (saidIn.get(task.id) !== task.lifecycleState || (task.agentId && task.agentId !== leadId))
    )
    if (!stale.length) return
    const next = new Map(said)
    for (const { id } of stale) next.delete(id)
    say(next)
  }
  let busy = false
  // Set when the board changed during a pass, or a due check was held: other work may be due.
  let lookAgain = false
  let disposed = false
  let generation = 0
  // A task that could not start waits before the next attempt, so a stopped host is not hammered.
  const retryAt = new Map<string, number>()
  // How many attempts in a row did not start each task; every further one waits twice as long.
  const attempts = new Map<string, number>()
  const retryLater = (taskId: string) => {
    const before = attempts.get(taskId) ?? 0
    attempts.set(taskId, before + 1)
    retryAt.set(taskId, now() + Math.min(TASK_RETRY_MAX_MS, RETRY_MS * 2 ** before))
  }
  // Tasks whose start found no machine: they go on the moment it connects, not at the next look.
  const withoutMachine = new Set<string>()
  // A machine that is not connected is known here, without asking Adea, and starts soon after it is
  // back; every other failure costs requests each time.
  const retryAfter = (taskId: string, error: unknown) => {
    if (error instanceof MachineNotConnectedError) {
      retryAt.set(taskId, now() + RETRY_MS)
      withoutMachine.add(taskId)
    } else retryLater(taskId)
  }
  // Work whose last turn had run out when this window first looked at it.
  const looked = new Set<string>()
  // Starts the person declined (or could not be asked about), by task and turn: never asked again.
  // The person starts those from the task's conversation; a new turn asks again.
  const declined = new Set<string>()
  // Follow-ups the agent proposed that wait on paused background work, by when to look again. Kept
  // apart from the task's own wait, so a check the person set on the same task still fires.
  const heldFollowUps = new Map<string, number>()
  // Tasks that show they wait on paused background work.
  const heldTasks = new Set<string>()
  /** Background work is on again: everything it held goes on now, and none still says it is paused. */
  function releaseHeld() {
    if (!heldTasks.size) return
    const next = new Map(said)
    for (const taskId of heldTasks) {
      retryAt.delete(taskId)
      next.delete(taskId)
    }
    heldTasks.clear()
    heldFollowUps.clear()
    lookAgain = true
    say(next)
  }
  // Fired follow-ups whose turn failed or was cancelled: their task waits for the person.
  const stoppedFollowUps = new Set<string>()
  const settle = (workspaceId: string, task: TaskSummary) => {
    options.settle?.(workspaceId, task)
    return task
  }
  onCleanup(() => {
    disposed = true
    generation += 1
    options.onNotes?.(new Map())
  })

  /** One start or read of a turn, given up on when it takes too long. */
  async function answeredInTime<Answer>(call: Promise<Answer>): Promise<Answer> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_answer, reject) => {
      timer = setTimeout(
        () => reject(new Error('The lead turn did not answer in time.')),
        options.turnCallMs ?? TASK_TURN_CALL_MS
      )
    })
    try {
      return await Promise.race([call, late])
    } finally {
      clearTimeout(timer)
    }
  }
  const readTurn = async (workspaceId: string, intentId: string) =>
    (await answeredInTime(options.client.getLeadTurnStatus(workspaceId, intentId))).leadTurn
  const startTurn = async (workspaceId: string, intentId: string) =>
    (await answeredInTime(options.client.dispatchLeadTurn(workspaceId, intentId))).leadTurn

  const live = (run: number) => !disposed && run === generation && options.enabled()

  /**
   * Whether the lead may start a queued card now, from a hold read for this decision. Checked
   * before any write and again just before the claim: a pause that lands first holds the card; a
   * claim that lands first started it, and the task keeps its own Stop.
   */
  async function admission(
    workspaceId: string,
    lead: AgentSummary,
    source: BackgroundSource = { kind: 'kanban_card' }
  ): Promise<Extract<BackgroundAdmission, { admitted: true }> | HeldAdmission> {
    const read = options.backgroundHold?.()
    let hostDown = false
    const current = await readBackgroundHold(
      read &&
        (() =>
          read(workspaceId, lead).catch((error: unknown) => {
            hostDown = HOST_DOWN.has(backgroundErrorCode(error))
            throw error
          }))
    )
    if (current !== 'unknown' && (current === 'none' || current.state === 'running')) releaseHeld()
    const answer = backgroundAdmission(current, source)
    return answer.admitted ? answer : { ...answer, hostDown }
  }

  /** The same for a due follow-up: the person's own always goes ahead, the agent's asks the hold. */
  const followUpAdmission = (workspaceId: string, lead: AgentSummary, followUp: TaskFollowUp) =>
    followUp.author === 'person' &&
    (!followUp.scheduledByUserId || followUp.scheduledByUserId === options.userId?.())
      ? Promise.resolve<BackgroundAdmission>({ admitted: true })
      : admission(workspaceId, lead, { kind: 'task_follow_up', scheduledBy: 'agent' })

  /** Leaves a held follow-up scheduled, with why, and looks again shortly. */
  function holdFollowUp(taskId: string, followUpId: string, held: HeldAdmission) {
    note(taskId, { tone: 'blocked', text: taskRunHeldCopy(held) })
    heldTasks.add(taskId)
    heldFollowUps.set(followUpId, now() + HELD_RETRY_MS)
    lookAgain = true
  }

  /** Leaves a held card queued, with why, and looks again shortly. */
  function holdCard(taskId: string, held: HeldAdmission) {
    note(taskId, { tone: 'blocked', text: taskRunHeldCopy(held) })
    heldTasks.add(taskId)
    retryAt.set(taskId, now() + HELD_RETRY_MS)
  }

  /** Replays the runner's recorded start: answered only if that very start was applied. */
  async function startLanded(workspaceId: string, run: Run): Promise<boolean> {
    if (!run.start) return false
    try {
      await options.client.startTask(workspaceId, run.taskId, run.start)
      return true
    } catch (error) {
      // A refused replay (another start, a newer version) is not this runner's; anything else is
      // retried on the next pass, with the run kept.
      if (error instanceof ApiClientError && error.status === 409) return false
      throw error
    }
  }

  async function latest(workspaceId: string, taskId: string) {
    const { task } = await options.client.getTask(workspaceId, taskId)
    // Its words are placeholders here, so nothing may be asked with them. A later pass reads again.
    if (task.unopened) throw new Error('TASK_NOT_OPENED')
    return task
  }

  /**
   * Posts the lead's message for a task (or a follow-up) once, under `key`, and answers its turn.
   * The turn names its model and payer as a chat turn does. Adea refuses a key it already holds
   * (sent from here with its answer lost, or from another machine): the turn is then the one in the
   * conversation whose message says exactly this, past the `spent` ones and those of other tasks.
   * Undefined when the key holds other words.
   */
  async function leadMessage(
    workspaceId: string,
    channelId: string,
    { key, body }: Work,
    round: number,
    spent: ReadonlySet<string>
  ): Promise<Readonly<{ intentId: string; sentAt: number; found?: true }> | undefined> {
    const sentKey = roundKey(key, round)
    let models = storedModels(workspaceId)[sentKey]
    if (models === undefined) {
      models =
        (await options.modelSelections?.(workspaceId, sentKey).catch(() => undefined)) ?? null
      saveModels(workspaceId, { ...storedModels(workspaceId), [sentKey]: models })
    }
    const payer = options.payer?.(workspaceId)
    try {
      const { message, leadTurn } = await options.client.createMessage(workspaceId, channelId, {
        bodyText: body,
        idempotencyKey: sentKey,
        leadTurn: true,
        mentions: [],
        ...(models ? { requestedModelSelections: models } : {}),
        ...(payer ? { requestedPayer: { fundingSource: payer } } : {}),
      })
      if (message.bodyText !== undefined && message.bodyText !== body) return undefined
      const sentAt = Date.parse(message.createdAt)
      return {
        intentId: leadTurn?.intentId ?? message.id,
        sentAt: Number.isNaN(sentAt) ? now() : sentAt,
      }
    } catch (error) {
      if (!(error instanceof ApiClientError && error.code === 'conversation_conflict')) throw error
      const { leadTurns } = await options.client.getChannelLeadTurns(workspaceId, channelId)
      const others = turnsOfOthers(workspaceId, key)
      const same = await turnsSaying(
        workspaceId,
        channelId,
        body,
        leadTurns.filter(({ intentId }) => !spent.has(intentId) && !others.has(intentId))
      )
      const turn = same.find((entry) => entry.dispatched) ?? same[0]
      return turn && { intentId: turn.intentId, sentAt: turn.sentAt, found: true }
    }
  }

  /** Those of a conversation's turns whose message says exactly `body`, in the same order. */
  async function turnsSaying(
    workspaceId: string,
    channelId: string,
    body: string,
    leadTurns: readonly ApiLeadTurnStatus[]
  ) {
    if (!leadTurns.length) return []
    const { messages } = await options.client.listMessages(workspaceId, channelId, {
      tail: true,
      limit: 100,
    })
    const sent = new Map(
      messages
        .filter((entry) => entry.bodyText === body)
        .map((entry) => [entry.id, Date.parse(entry.createdAt)])
    )
    return leadTurns.flatMap(({ intentId, messageId, dispatchId }) => {
      const sentAt = sent.get(messageId)
      return sentAt === undefined ? [] : [{ intentId, sentAt, dispatched: Boolean(dispatchId) }]
    })
  }

  /** A turn that waits on a start it can no longer get: its preparation ran out. */
  const lapsed = (turn: ApiLeadTurnStatus) =>
    !turn.dispatchId &&
    turn.state === 'prepared' &&
    Date.parse(turn.preparationExpiresAt ?? '') <= now()

  /** The recorded turn as it stands; undefined once it can no longer be read. */
  async function askedTurn(workspaceId: string, intentId: string) {
    try {
      return await readTurn(workspaceId, intentId)
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 404) return undefined
      throw error
    }
  }

  /**
   * Whether the task was queued again after `turn` ended: claimed with it before. Only where this
   * machine did not ask for the turn, and so may not know of a claim, does a later write tell.
   */
  async function queuedSince(
    workspaceId: string,
    taskId: string,
    key: string,
    { intentId, observedAt }: ApiLeadTurnStatus
  ) {
    const task = await latest(workspaceId, taskId)
    if (task.lifecycleState !== 'queued') return false
    const asked = storedAsked(workspaceId, key)
    if (asked?.ran?.includes(intentId)) return true
    if (asked && !asked.found) return false
    return Date.parse(task.updatedAt) > Date.parse(observedAt ?? '')
  }

  /**
   * The turn the person started with the same words ("Send again") since `after` was asked for. The
   * messages are read only when the conversation has a newer started turn.
   */
  async function sentAgain(
    workspaceId: string,
    taskId: string,
    channelId: string,
    { key, body }: Work,
    after: Readonly<{ intentId: string; sentAt?: number }>,
    listed?: readonly ApiLeadTurnStatus[]
  ) {
    const leadTurns =
      listed ?? (await options.client.getChannelLeadTurns(workspaceId, channelId)).leadTurns
    const at = leadTurns.findIndex(({ intentId }) => intentId === after.intentId)
    if (at < 0 && after.sentAt === undefined) return undefined
    const others = turnsOfOthers(workspaceId, key)
    const newer = leadTurns
      .slice(0, at < 0 ? undefined : at)
      .filter(({ dispatchId, intentId }) => dispatchId && !others.has(intentId))
    const started = (await turnsSaying(workspaceId, channelId, body, newer)).find(
      ({ sentAt }) => sentAt >= (after.sentAt ?? 0)
    )
    const turn = started && (await askedTurn(workspaceId, started.intentId))
    if (!started || !turn) return undefined
    if (TERMINAL.has(turn.state) && (await queuedSince(workspaceId, taskId, key, turn)))
      return undefined
    return { intentId: started.intentId, sentAt: started.sentAt, turn }
  }

  /**
   * The turn for one piece of work, asked for once: a message under the work's key. A turn starts
   * within minutes of its message or never, so work is asked for again, under the next key, when
   * the person confirmed a turn that had run out (`spent`), when the task's words changed since or
   * it was queued again after its turn ended, and otherwise only after a wait, since nobody may be there. A turn the person started with the
   * same words ("Send again") is taken before any of that. Undefined while it waits, with why on
   * the task's card.
   */
  async function openTurn(
    workspaceId: string,
    taskId: string,
    channelId: string,
    work: Work,
    epoch: number,
    spent?: string
  ): Promise<OpenedTurn | undefined> {
    const { key } = work
    const words = wordsKey(work.body)
    const before = storedAsked(workspaceId, key)
    let asked = before?.channelId === channelId ? before : undefined
    let round = asked?.round ?? 0
    let early = asked?.early
    const ran = before?.ran
    const over = new Set(spent ? [spent] : [])
    const keep = (next: Asked) => {
      asked = next
      saveAsked(workspaceId, key, next)
    }
    for (let posts = 0; live(epoch);) {
      if (asked?.turn) {
        const { intentId, sentAt } = asked.turn
        const refused = declined.has(`${taskId}\u0000${intentId}`)
        // A declined turn is looked at for as long as nobody starts it: one read says it all.
        const listed = refused
          ? await options.client.getChannelLeadTurns(workspaceId, channelId).then(
              ({ leadTurns }) => leadTurns,
              () => undefined
            )
          : undefined
        const turn = over.has(intentId)
          ? undefined
          : (listed?.find((entry) => entry.intentId === intentId) ??
            (await askedTurn(workspaceId, intentId)))
        const answered =
          turn &&
          TERMINAL.has(turn.state) &&
          (asked.words !== words || (await queuedSince(workspaceId, taskId, key, turn)))
        const waits =
          turn && !turn.dispatchId && (turn.state === 'prepared' || turn.state === 'blocked')
        const posted = posts > 0
        // One that ran the task's earlier words, or before it was queued again, is no answer now.
        if (turn && !waits && !answered) return { intentId, turn, posted }
        if (asked.words === words) {
          const age = now() - sentAt
          const late =
            !turn || answered || lapsed(turn) || (turn.state === 'blocked' && age >= INTENT_MS)
          if (turn && !late && !refused) return { intentId, turn, posted }
          if (posts === 0) {
            const resent = sentAgain(workspaceId, taskId, channelId, work, asked.turn, listed)
            // A declined start stays with the person whether or not that could be read.
            const started = await (refused ? resent.catch(() => undefined) : resent)
            if (started) {
              keep({ ...asked, turn: { intentId: started.intentId, sentAt: started.sentAt } })
              return { intentId: started.intentId, turn: started.turn }
            }
          }
          // Nothing new is asked after a refusal until the person starts it.
          if (turn && refused && !answered) return { intentId, turn }
          if (answered) early = undefined
          else if (turn) {
            const reopened = lapsed(turn) && !early && !looked.has(key)
            looked.add(key)
            const wait = Math.min(
              INTENT_MS * 2 ** (asked.round - 1),
              lapsed(turn) ? LAPSED_WAIT_MS : UNPREPARED_WAIT_MS
            )
            const due = age >= wait || (await modelSince(workspaceId, key, asked.round, age))
            // One message a pass, whatever the clocks say.
            if (posts > 0 || !(due || reopened)) {
              note(taskId, {
                tone: 'blocked',
                text: 'Octy is waiting to start. Open its conversation.',
              })
              retryLater(taskId)
              return undefined
            }
            if (!due) early = true
          }
        }
        over.add(intentId)
      }
      if (posts === MAX_POSTS) throw new Error('Lead message keys taken')
      posts += 1
      round += 1
      const sent = await leadMessage(workspaceId, channelId, work, round, over)
      // Kept even when the key held other words, so the next pass goes on from here.
      keep({
        round,
        channelId,
        words,
        ...(sent ? { turn: { intentId: sent.intentId, sentAt: sent.sentAt } } : {}),
        ...(sent?.found ? { found: true as const } : {}),
        ...(early ? { early } : {}),
        ...(ran ? { ran } : {}),
      })
    }
    return undefined
  }

  /** Whether the workspace has a lead model now and had none when the work was last asked for. */
  const modelSince = async (workspaceId: string, key: string, round: number, age: number) =>
    age >= INTENT_MS &&
    storedModels(workspaceId)[roundKey(key, round)] === null &&
    Boolean(
      await options.modelSelections?.(workspaceId, roundKey(key, round + 1)).catch(() => undefined)
    )

  /**
   * The turn for one piece of work once the runner may start it: opened, prepared, funded and
   * confirmed. The dialog may stay open past the preparation; the work is then asked for again, and
   * so is the person. Undefined while it waits, with why on the task's card.
   */
  async function readyTurn(
    workspaceId: string,
    task: TaskSummary,
    channelId: string,
    work: Work,
    epoch: number,
    known?: OpenedTurn
  ): Promise<Readonly<{ intentId: string; turn: ApiLeadTurnStatus }> | undefined> {
    if (known && declined.has(`${task.id}\u0000${known.intentId}`)) {
      const { intentId } = known
      const again = await sentAgain(workspaceId, task.id, channelId, work, { intentId }).catch(
        () => undefined
      )
      return again ?? declinedHold(task.id, intentId)
    }
    let spent = known && lapsed(known.turn) ? known.intentId : undefined
    let opened = spent ? undefined : known
    while (live(epoch)) {
      opened ??= await openTurn(workspaceId, task.id, channelId, work, epoch, spent)
      if (!opened || !live(epoch)) return undefined
      const { intentId } = opened
      const ready = await admitted(workspaceId, task, channelId, opened, work, epoch)
      if (!ready) return undefined
      if (ready !== 'other_words' && !lapsed(ready.turn)) return ready
      spent = intentId
      opened = undefined
    }
    return undefined
  }

  /**
   * Follows a run to its end, then moves the task to review, after `begin` (its first dispatch). A
   * failure keeps the run, with why on its card, to be taken up again by the next pass.
   */
  async function follow(
    workspaceId: string,
    run: Run,
    epoch: number,
    begin?: () => Promise<unknown>
  ) {
    noteRan(workspaceId, run)
    try {
      await begin?.()
      await followTurn(workspaceId, run, epoch)
    } catch (error) {
      if (!live(epoch)) return
      note(run.taskId, { tone: 'blocked', text: taskRunBlockedCopy(error) }, 'in_progress')
      retryAfter(run.taskId, error)
    }
  }

  /** The first dispatch of a claimed turn; one already started or ended has none. */
  const begin = async (
    workspaceId: string,
    turn: ApiLeadTurnStatus,
    intentId: string,
    epoch: number
  ) => {
    if (!turn.dispatchId && !TERMINAL.has(turn.state) && live(epoch))
      await startTurn(workspaceId, intentId)
  }

  /** Moves a finished run's task on; another window or a person's edit may have written first. */
  async function settleRun(workspaceId: string, run: Run, epoch: number): Promise<'done' | 'wait'> {
    for (let attempt = 0; ; attempt += 1) {
      const task = await latest(workspaceId, run.taskId)
      if (!live(epoch)) return 'wait'
      if (task.lifecycleState !== 'in_progress') return 'done'
      const lead = options.lead()
      // Missing lead data can be temporary during a refresh. Keep the marker until
      // we can confirm ownership or the task has left In progress.
      if (!lead) return 'wait'
      if (!leadHolds(run, task, lead.id)) return 'done'
      try {
        // The finished run goes straight to its next state in the cache, so the row reads Working,
        // then Ready for review, with no stale state flashing between them.
        const moved =
          (options.review?.() ?? true)
            ? await options.client.reviewTask(workspaceId, task.id, command('review', task.version))
            : await options.client.completeTask(
                workspaceId,
                task.id,
                command('complete', task.version)
              )
        if (moved?.task) settle(workspaceId, moved.task)
        return 'done'
      } catch (error) {
        if (attempt >= 2 || !(error instanceof ApiClientError && error.status === 409)) throw error
      }
    }
  }

  /** Turns asked to stop because their task was cancelled; one that could not be asked is not here. */
  const stopping = new Set<string>()
  /**
   * A cancelled task's turn is stopped by the machine that runs it as well: whoever cancelled it
   * may not have reached this machine, and the turn would go on, holding every task behind it.
   * Answers whether nothing is left to stop; throws when it could not be asked.
   */
  async function stopIfCancelled(workspaceId: string, run: Run): Promise<boolean> {
    const state = options.tasks()?.find((task) => task.id === run.taskId)?.lifecycleState
    if (state !== 'cancelled' || run.stopped || stopping.has(run.intentId)) return false
    stopping.add(run.intentId)
    try {
      const turn = await readTurn(workspaceId, run.intentId)
      if (!TERMINAL.has(turn.state) && turn.state !== 'cancelling')
        await options.client.cancelLeadTurn(workspaceId, run.intentId)
      return true
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 404) return true
      stopping.delete(run.intentId)
      throw error
    }
  }

  async function followTurn(workspaceId: string, run: Run, epoch: number) {
    let turn: ApiLeadTurnStatus | undefined
    let reads = 0
    while (live(epoch)) {
      turn = await readTurn(workspaceId, run.intentId)
      if (turn.dispatchId) attempts.delete(run.taskId)
      if (TERMINAL.has(turn.state)) break
      // Asked again at the next read when that failed.
      if (turn.dispatchId) await stopIfCancelled(workspaceId, run).catch(() => false)
      // Claimed, but the dispatch did not land (a reload or a failed call): start it now, only if
      // the runner's own start landed and the task is still the lead's and In progress.
      if (!turn.dispatchId && turn.state === 'prepared') {
        if (!run.followUpId && !(await startLanded(workspaceId, run))) {
          forget(workspaceId, run.taskId)
          note(run.taskId, undefined)
          return
        }
        const owned = await latest(workspaceId, run.taskId)
        if (owned.lifecycleState !== 'in_progress' || !leadHolds(run, owned, options.lead()?.id)) {
          // Not the lead's to run any more: the turn stays undispatched and the run is dropped.
          forget(workspaceId, run.taskId)
          note(run.taskId, undefined)
          return
        }
        if (!live(epoch)) return
        if (lapsed(turn)) {
          const followUp = owned.followUps?.find((entry) => entry.id === run.followUpId)
          const lead = options.lead()
          if (!lead) return
          // A new turn is a new start: paused background work holds it, before and after the gate.
          const allowed = async () => {
            const read = await (followUp
              ? followUpAdmission(workspaceId, lead, followUp)
              : admission(workspaceId, lead))
            if (!read.admitted && live(epoch)) holdCard(run.taskId, read)
            return read.admitted && live(epoch)
          }
          if (!(await allowed())) return
          const again = await readyTurn(
            workspaceId,
            owned,
            run.channelId,
            followUp ? followUpWork(owned, followUp) : taskWork(owned),
            epoch,
            { intentId: run.intentId, turn }
          )
          // Waiting on the person or a model: the run is kept, and tried again after its wait.
          if (!again) return
          // Held now, the run stays on its lapsed turn, so the resume passes the gate again.
          if (!again.turn.dispatchId && !TERMINAL.has(again.turn.state) && !(await allowed()))
            return
          run = { ...run, intentId: again.intentId }
          recordRun(workspaceId, run)
          noteRan(workspaceId, run)
          continue
        }
        turn = await startTurn(workspaceId, run.intentId)
        // A refused start is answered, not thrown, and leaves the turn as it was.
        if (!turn.dispatchId && turn.state === 'prepared') throw new Error('Lead turn not started')
        continue
      }
      note(run.taskId, {
        tone: 'progress',
        text: turn.state === 'awaiting_input' ? 'Octy needs your answer.' : 'Octy is working.',
      })
      reads += 1
      if (reads <= LONG_RUN_AFTER) {
        await sleep(POLL_MS)
        continue
      }
      // Slept in short parts, so a person who is back sees the run move at its usual pace.
      const idleMs = turn.state === 'awaiting_input' ? IDLE_ANSWER_POLL_MS : IDLE_RUN_POLL_MS
      let slept = 0
      do {
        await sleep(LONG_RUN_POLL_MS)
        slept += LONG_RUN_POLL_MS
      } while (live(epoch) && idle() && slept < idleMs)
    }
    if (!live(epoch) || !turn) return
    if (turn.state === 'completed') {
      if ((await settleRun(workspaceId, run, epoch)) === 'wait') return
      if (!live(epoch)) return
      note(run.taskId, undefined)
    } else note(run.taskId, STOPPED_NOTE, 'in_progress')
    // A failed review write must leave this run available after reload or retry.
    forget(workspaceId, run.taskId)
    // One that stopped stays on record while its task is In progress, so a reload says so too.
    if (turn.state !== 'completed') recordRun(workspaceId, { ...run, stopped: true })
    options.refresh()
  }

  /**
   * Asks the lead to do a due follow-up: the message in the task's conversation, a funded turn, the
   * follow-up fired (the claim), then the turn dispatched and followed back to review.
   */
  async function check(
    workspaceId: string,
    task: TaskSummary,
    followUp: TaskFollowUp,
    lead: AgentSummary,
    epoch: number
  ) {
    const first = await followUpAdmission(workspaceId, lead, followUp)
    if (!first.admitted) return holdFollowUp(task.id, followUp.id, first)
    if (!live(epoch)) return
    note(task.id, { tone: 'progress', text: 'Octy is checking back.' })
    const channelId = await conversationOf(workspaceId, task, lead, epoch)
    if (!channelId || !live(epoch)) return
    const ready = await readyTurn(workspaceId, task, channelId, followUpWork(task, followUp), epoch)
    if (!ready || !live(epoch)) return
    const { intentId, turn } = ready
    const current = await latest(workspaceId, task.id)
    const still = current.followUps?.find((entry) => entry.id === followUp.id)
    if (current.lifecycleState !== 'in_review' || still?.state !== 'scheduled') {
      note(task.id, undefined)
      return
    }
    // Renamed while the gate was open: the person is asked about the new words.
    if (!turn.dispatchId && followUpPrompt(current, still) !== followUpPrompt(task, followUp))
      return check(workspaceId, current, still, lead, epoch)
    // The admission boundary, as for a card: the hold is read again right before the fire claims
    // the check. Held, it stays scheduled and its turn undispatched, for the resume to pick up.
    const claim = await followUpAdmission(workspaceId, lead, followUp)
    if (!claim.admitted) return holdFollowUp(task.id, followUp.id, claim)
    if (!live(epoch)) return
    const run: Run = { taskId: task.id, channelId, intentId, followUpId: followUp.id }
    const undo = recordRun(workspaceId, run)
    try {
      const fired = await options.client.setTaskFollowUp(
        workspaceId,
        task.id,
        { op: 'fire', followUpId: followUp.id, intentId },
        command('follow-up', current.version)
      )
      if (fired?.task) settle(workspaceId, fired.task)
    } catch (error) {
      // Another machine fired it, or the task moved meanwhile: not this runner's to do.
      if (error instanceof ApiClientError && error.status === 409) {
        undo()
        note(task.id, undefined)
        options.refresh()
        return
      }
      throw error
    }
    attempts.delete(task.id)
    options.refresh()
    await follow(workspaceId, run, epoch, () => begin(workspaceId, turn, intentId, epoch))
  }

  /**
   * Finishes a follow-up another machine fired and left: the turn its receipt names, or the one
   * that takes its place once it can no longer start. One that never started passes the payer gate
   * here and is started; one that ended is taken to review; one that is running is its machine's to
   * follow. Answers whether there was anything to do.
   */
  async function finish(
    workspaceId: string,
    task: TaskSummary,
    followUp: TaskFollowUp,
    fired: string,
    lead: AgentSummary,
    epoch: number
  ): Promise<boolean> {
    const read = await readTurn(workspaceId, fired)
    const channelId = task.conversation.channelId
    if (!live(epoch)) return true
    if (!channelId || (read.dispatchId && !TERMINAL.has(read.state))) {
      retryAt.set(task.id, now() + RETRY_MS)
      return false
    }
    if (TERMINAL.has(read.state) && read.state !== 'completed') {
      stoppedFollowUps.add(followUp.id)
      note(task.id, STOPPED_NOTE)
      return false
    }
    // Never started, it is still held by paused background work, before and after the gate.
    const held = async (turn: ApiLeadTurnStatus) => {
      if (turn.dispatchId || TERMINAL.has(turn.state)) return false
      const admitting = await followUpAdmission(workspaceId, lead, followUp)
      if (!admitting.admitted && live(epoch)) holdCard(task.id, admitting)
      return !admitting.admitted
    }
    const waits = await held(read)
    if (!live(epoch)) return true
    if (waits) return false
    const ready = await readyTurn(
      workspaceId,
      task,
      channelId,
      followUpWork(task, followUp),
      epoch,
      { intentId: fired, turn: read }
    )
    if (!ready || !live(epoch)) return true
    const { intentId, turn } = ready
    if ((await held(turn)) || !live(epoch)) return true
    // The person may have moved the task, or the first machine come back, while the gate was open.
    const current = await latest(workspaceId, task.id)
    if (current.version !== task.version) {
      note(task.id, undefined)
      options.refresh()
      return true
    }
    const run: Run = { taskId: task.id, channelId, intentId, followUpId: followUp.id }
    recordRun(workspaceId, run)
    await follow(workspaceId, run, epoch, () => begin(workspaceId, turn, intentId, epoch))
    return true
  }

  /**
   * The turn's ready funding when its model can run now; otherwise the task's card says why, and
   * it waits.
   */
  async function funded(
    workspaceId: string,
    task: TaskSummary,
    prepared: ApiLeadTurnStatus
  ): Promise<TaskRunFunding | undefined> {
    let turn = prepared
    let refusal: string | undefined
    if (turn.state !== 'prepared') {
      const answer = await options.client.prepareLeadTurn(workspaceId, turn.intentId)
      turn = answer.leadTurn
      refusal = answer.machineRefusal
    }
    const binding = leadFundingBinding(turn)
    if (turn.state !== 'prepared' || !binding) {
      // The machine's own reason, in plain words, when it gave one (never its code).
      note(task.id, {
        tone: 'blocked',
        text:
          (refusal && leadTurnMachineRefusalCopy(refusal)) ??
          'Octy is waiting to start. Open its conversation.',
      })
      retryLater(task.id)
      options.refresh()
      return undefined
    }
    const funding = (await options.client.getModelSelectionFunding(workspaceId, binding)).funding
    if (funding.state !== 'ready') {
      note(task.id, {
        tone: 'blocked',
        text: 'Set up a model for Octy in Settings › Machines › Providers.',
      })
      retryLater(task.id)
      options.refresh()
      return undefined
    }
    return funding
  }

  /** Leaves a start to the person: declined once, it is not asked about again. */
  const declinedHold = (taskId: string, intentId: string) => {
    declined.add(`${taskId}\u0000${intentId}`)
    note(taskId, { tone: 'blocked', text: TASK_RUN_PAYER_COPY })
    retryLater(taskId)
    return undefined
  }

  /**
   * The payer gate, as a chat turn passes it: the person confirms the model and payer before the
   * turn starts. A start the person declined is not asked about again; it waits for them in the
   * task's conversation, and the runner takes the task once that turn has started.
   */
  async function payerConfirmed(
    request: TaskPayerRequest,
    epoch: number
  ): Promise<'confirmed' | 'held'> {
    const { task, intentId } = request
    const hold = () => {
      declinedHold(task.id, intentId)
      return 'held' as const
    }
    const ask = options.confirmPayer
    if (!ask) return hold()
    note(task.id, { tone: 'blocked', text: TASK_RUN_PAYER_COPY })
    const confirmed = await ask(request).catch(() => false)
    // The shell closes the dialog as the workspace changes: that is not the person's answer.
    if (!live(epoch)) return 'held'
    if (!confirmed) return hold()
    return 'confirmed'
  }

  /**
   * Whether the runner may dispatch the turn: it was already started (by the person, from the
   * conversation), or its funding is ready and the person confirmed the payer for it now.
   */
  async function admitted(
    workspaceId: string,
    task: TaskSummary,
    channelId: string,
    { intentId, turn, posted }: OpenedTurn,
    work: Work,
    epoch: number
  ): Promise<Readonly<{ intentId: string; turn: ApiLeadTurnStatus }> | 'other_words' | undefined> {
    const { followUp } = work
    if (turn.dispatchId || TERMINAL.has(turn.state)) return { intentId, turn }
    // Declined already: it waits as it is, without asking the machine or Adea again.
    if (declined.has(`${task.id}\u0000${intentId}`)) return declinedHold(task.id, intentId)
    const funding = await funded(workspaceId, task, turn)
    if (!funding || !live(epoch)) return undefined
    // The person is shown the work as it reads now, so that is what a yes may start.
    if (!posted && !(await turnsSaying(workspaceId, channelId, work.body, [turn])).length)
      return 'other_words'
    if (!live(epoch)) return undefined
    const answer = await payerConfirmed(
      { workspaceId, task, intentId, funding, ...(followUp ? { followUp } : {}) },
      epoch
    )
    if (answer !== 'confirmed') {
      options.refresh()
      return undefined
    }
    // The person may have started it from the conversation while the dialog was open: read the
    // turn again, so a started turn is followed rather than started twice. A preparation that
    // lapsed meanwhile is refused at dispatch, and the task is tried again later.
    const confirmed = await readTurn(workspaceId, intentId)
    if (confirmed.dispatchId || TERMINAL.has(confirmed.state)) return { intentId, turn: confirmed }
    // Or sent it again there, which is the one run they asked for.
    const asked = storedAsked(workspaceId, work.key)
    const sentAt = asked?.turn?.intentId === intentId ? asked.turn.sentAt : undefined
    const again = await sentAgain(workspaceId, task.id, channelId, work, { intentId, sentAt })
    if (!again) return { intentId, turn: confirmed }
    if (asked)
      saveAsked(workspaceId, work.key, {
        ...asked,
        turn: { intentId: again.intentId, sentAt: again.sentAt },
      })
    return { intentId: again.intentId, turn: again.turn }
  }

  const ownConversation = ({ conversation: { channelId } }: TaskSummary) =>
    channelId && options.takesLeadTurns?.(channelId) !== false ? channelId : undefined

  /**
   * Whether a conversation missing from the channel list was deleted. Deleting is for good, but the
   * task stays linked to it. One that cannot be read may be someone else's, so it is left alone.
   */
  const deleted = async (workspaceId: string, channelId: string) =>
    options.takesLeadTurns !== undefined &&
    options.takesLeadTurns(channelId) === undefined &&
    (await options.client.getChannel(workspaceId, channelId).then(
      ({ channel }) => channel.lifecycleState === 'archived',
      () => false
    ))

  /** The task's own conversation with the lead, made when it has none yet or that was deleted. */
  async function conversationOf(
    workspaceId: string,
    task: TaskSummary,
    lead: AgentSummary,
    epoch: number
  ): Promise<string | undefined> {
    let channelId = ownConversation(task)
    let current = task
    if (!channelId) {
      // A retry may hold the row from before the last attempt wrote its conversation (the board
      // has not re-read since), so read the task again before writing to it: writing with the
      // old version is refused and the task would never get past this step.
      current = await latest(workspaceId, task.id)
      channelId = ownConversation(current)
    }
    const gone = channelId && (await deleted(workspaceId, channelId)) ? channelId : undefined
    if (gone) {
      current = await latest(workspaceId, task.id)
      channelId = current.conversation.channelId === gone ? undefined : ownConversation(current)
    }
    if (!live(epoch)) return undefined
    if (!channelId) {
      channelId = (
        await options.client.createDirectAgentTopic(workspaceId, {
          agentId: lead.id,
          // The task's first key still answers with the conversation that was deleted.
          idempotencyKey: gone ? `${taskRunKey(task.id)}:${gone}` : taskRunKey(task.id),
          // Outside any project: the machine's own Home keeps topics there, and so does Adea.
          // A task's title may be longer than a conversation's, which would refuse it every time.
          title: shortTitle(task.title),
        })
      ).channel.id
      await options.client.setTaskConversationReferences(
        workspaceId,
        task.id,
        { channelId },
        command('conversation', current.version)
      )
      options.onConversation?.()
    }
    return channelId
  }

  /** Picks up one queued task: its conversation, the lead's turn, then In progress. */
  async function take(workspaceId: string, task: TaskSummary, lead: AgentSummary, epoch: number) {
    const first = await admission(workspaceId, lead)
    if (!first.admitted) return holdCard(task.id, first)
    if (!live(epoch)) return
    // A start waiting on the person keeps saying so while the runner looks again.
    if (notes().get(task.id)?.text !== TASK_RUN_PAYER_COPY)
      note(task.id, { tone: 'progress', text: 'Octy is picking this up.' })
    const channelId = await conversationOf(workspaceId, task, lead, epoch)
    if (!channelId) return
    let current = task
    let ready: Awaited<ReturnType<typeof readyTurn>>
    let asked: string
    do {
      const work = taskWork(current)
      asked = work.body
      ready = await readyTurn(workspaceId, current, channelId, work, epoch)
      if (!ready || !live(epoch)) return
      // Claim the task before Octy starts: it must still be queued and the lead's or nobody's, and
      // each write names the version it read, so a task cancelled, reassigned or edited meanwhile is
      // never run. A refused claim leaves the turn undispatched; new words are asked for anew.
      current = await latest(workspaceId, task.id)
      if (!live(epoch)) return
    } while (
      !ready.turn.dispatchId &&
      current.lifecycleState === 'queued' &&
      taskPrompt(current) !== asked
    )
    const { intentId, turn } = ready
    if (current.lifecycleState !== 'queued' || (current.agentId && current.agentId !== lead.id)) {
      options.refresh()
      // Started already: by this runner, whose answer was lost, or by one in another window.
      const started = storedRuns(workspaceId).find((stored) => stored.taskId === task.id)
      if (current.lifecycleState === 'in_progress' && started)
        return follow(workspaceId, started, epoch)
      forget(workspaceId, task.id)
      note(task.id, undefined)
      return
    }
    // The admission boundary: the hold is read once more right before the claim. The turn stays
    // undispatched and the task queued, so a resume picks it up on the same conversation.
    const claim = await admission(workspaceId, lead)
    if (!claim.admitted) {
      holdCard(task.id, claim)
      options.refresh()
      return
    }
    if (!live(epoch)) return
    if (!current.agentId)
      current = settle(
        workspaceId,
        (
          await options.client.assignTask(
            workspaceId,
            current.id,
            lead.id,
            command('assign', current.version)
          )
        ).task
      )
    // The start is recorded before it is sent, so one whose response is lost (the write landed,
    // the caller never saw it) is resumed on the same turn once its replay confirms it.
    const claimed: Run = {
      taskId: task.id,
      channelId,
      intentId,
      start: command('start', current.version),
    }
    const undo = recordRun(workspaceId, claimed)
    // Started without a record, the task would stay In progress for good after a reload.
    if (!runKept(workspaceId, claimed)) {
      note(task.id, {
        tone: 'blocked',
        text: 'This app’s storage is full, so Octy can’t start this task.',
      })
      retryLater(task.id)
      return
    }
    try {
      current = settle(
        workspaceId,
        (await options.client.startTask(workspaceId, current.id, claimed.start!)).task
      )
    } catch (error) {
      if (!(error instanceof ApiClientError && error.status === 409)) throw error
      // Written meanwhile, by a person or another window: read again before anything else.
      undo()
      note(task.id, undefined)
      options.refresh()
      return
    }
    attempts.delete(task.id)
    options.refresh()
    await follow(workspaceId, claimed, epoch, () => begin(workspaceId, turn, intentId, epoch))
  }

  // Dependencies the board does not list, as last read; without a title they could not be.
  const unlisted = new Map<string, Readonly<{ done: boolean; title?: string; until: number }>>()
  // Tasks whose card says what they wait on.
  const waitingOn = new Set<string>()

  /**
   * The board lists neither archived tasks nor, past its page, the oldest ones. An archived
   * dependency holds nothing back; any other one missing from the board is read on its own, and
   * while it is open, or the person cannot see it, the task waits and its card says on what.
   */
  async function settledDependencies(
    workspaceId: string,
    tasks: readonly TaskSummary[],
    leadId: string,
    skip: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    const listed = new Set(tasks.map((task) => task.id))
    const settled = new Set<string>()
    const waits = new Set<string>()
    for (const task of tasks.filter((entry) => takeable(entry, leadId, skip))) {
      for (const id of task.archivedDependencyIds ?? []) settled.add(id)
      for (const id of task.dependencyIds) {
        if (listed.has(id) || settled.has(id)) continue
        let read = unlisted.get(id)
        if (!read || read.until <= now()) {
          const until = now() + TASK_RETRY_MAX_MS
          try {
            const { lifecycleState, title } = await latest(workspaceId, id)
            const done = lifecycleState === 'completed' || lifecycleState === 'archived'
            read = { done, title, until }
          } catch (error) {
            // Not read at all: it waits, and is read again at the next look.
            if (!(error instanceof ApiClientError && error.status === 404)) continue
            read = { done: false, until }
          }
          unlisted.set(id, read)
        }
        if (read.done) {
          settled.add(id)
          continue
        }
        waits.add(task.id)
        const text = read.title
          ? `Waiting on “${read.title}”.`
          : 'Waiting on a task you can’t see. Check its dependencies.'
        if (said.get(task.id)?.text !== text) note(task.id, { tone: 'blocked', text })
      }
    }
    for (const id of waitingOn) if (!waits.has(id) && !skip.has(id)) note(id, undefined)
    waitingOn.clear()
    for (const id of waits) waitingOn.add(id)
    return settled
  }

  async function step(epoch: number) {
    const workspaceId = options.workspaceId()
    const tasks = options.tasks()
    const lead = options.lead()
    if (busy || !workspaceId || !tasks || !lead || !live(epoch)) return
    busy = true
    let target: TaskSummary | undefined
    try {
      // A run this machine started and has not seen finish comes first, after a reload too.
      const byId = new Map(tasks.map((task) => [task.id, task]))
      // A run whose task has moved on (reviewed, cancelled, done) is finished; a queued one is
      // a claim that never landed and is taken again below, on the same turn.
      const runs = storedRuns(workspaceId)
      const open = runs.filter((run) => {
        const state = byId.get(run.taskId)?.lifecycleState
        return !state || state === 'queued' || state === 'in_progress'
      })
      const waits = (taskId: string) => (retryAt.get(taskId) ?? 0) > now()
      if (open.length !== runs.length) {
        // A cancelled task's run is kept until its turn was asked to stop, over a reload too.
        const stops = runs.filter(
          (run) => !run.stopped && byId.get(run.taskId)?.lifecycleState === 'cancelled'
        )
        for (const run of runs) if (!open.includes(run)) noteRan(workspaceId, run)
        saveRuns(
          workspaceId,
          runs.filter((run) => open.includes(run) || stops.includes(run))
        )
        for (const run of stops)
          if (!waits(run.taskId))
            void stopIfCancelled(workspaceId, run).then(
              (done) => {
                if (!done) return
                attempts.delete(run.taskId)
                saveRuns(
                  workspaceId,
                  storedRuns(workspaceId).filter((stored) => stored.intentId !== run.intentId)
                )
              },
              (error: unknown) => retryAfter(run.taskId, error)
            )
      }
      for (const run of open) {
        if (byId.get(run.taskId)?.lifecycleState !== 'in_progress') continue
        if (run.stopped && !said.has(run.taskId)) note(run.taskId, STOPPED_NOTE)
        if (run.stopped || waits(run.taskId)) continue
        await follow(workspaceId, run, epoch)
        // One that failed, or is the person's to confirm, waits and holds nothing else back.
        if (!waits(run.taskId) || !live(epoch)) return
      }
      const waiting = new Set([...retryAt.keys()].filter(waits))
      const left = unfinishedFollowUp(tasks, lead.id, now(), waiting, stoppedFollowUps)
      if (left) {
        target = left.task
        if (await finish(workspaceId, left.task, left.followUp, left.intentId, lead, epoch)) return
      }
      const held = new Set([...heldFollowUps].filter(([, at]) => at > now()).map(([id]) => id))
      // A follow-up that is due comes before new work: it was promised for this time.
      const due = nextDueFollowUp(tasks, lead.id, now(), waiting, held)
      if (due) {
        target = due.task
        await check(workspaceId, due.task, due.followUp, lead, epoch)
        return
      }
      const settled = await settledDependencies(workspaceId, tasks, lead.id, waiting)
      if (!live(epoch)) return
      target = nextRunnableTask(tasks, lead.id, waiting, settled)
      if (target) await take(workspaceId, target, lead, epoch)
    } catch (error) {
      if (target && live(epoch)) {
        note(target.id, { tone: 'blocked', text: taskRunBlockedCopy(error) })
        retryAfter(target.id, error)
      }
    } finally {
      // A pass left over from another workspace does not free the one running now.
      if (epoch === generation) busy = false
      if (lookAgain) {
        lookAgain = false
        void step(generation)
      }
    }
  }

  // A check starts when it is due, not at the next look at the board, which may be 30 s later.
  let wake: ReturnType<typeof setTimeout> | undefined
  const wakeForNext = () => {
    clearTimeout(wake)
    const at = now()
    let next = Infinity
    for (const task of options.tasks() ?? []) {
      if (task.lifecycleState !== 'in_review') continue
      for (const entry of task.followUps ?? []) {
        if (entry.state !== 'scheduled') continue
        const due = Date.parse(entry.dueAt)
        if (due > at && due < next) next = due
      }
    }
    // Further off than the next look: that look arms it. Timers set far ahead drift over a sleep.
    if (next - at > RETRY_MS) return
    wake = setTimeout(
      () => {
        void step(generation)
        // The check after this one may be due before the next look too.
        wakeForNext()
      },
      next - at + 1
    )
  }
  onCleanup(() => clearTimeout(wake))

  let runningFor: string | undefined
  createEffect(
    () => [options.enabled(), options.workspaceId(), options.tasks(), options.lead()] as const,
    ([enabled, workspaceId, tasks, lead]) => {
      // Another workspace, or the runner switched off: whatever was in flight stops at its next step.
      if (!enabled || workspaceId !== runningFor) {
        generation += 1
        busy = false
        say(new Map())
        runningFor = enabled ? workspaceId : undefined
      }
      if (!enabled || !workspaceId) return
      if (tasks && lead) dropStaleNotes(tasks, lead.id)
      if (busy) lookAgain = true
      else void step(generation)
      wakeForNext()
    }
  )
  // A start left to the person is looked at again when its conversation moves: they may have
  // started it there, from this window or another device.
  const sequences = new Map<string, number>()
  createEffect(
    () =>
      (options.tasks() ?? []).flatMap(({ id, conversation: { channelId } }) => {
        if (!channelId || notes().get(id)?.text !== TASK_RUN_PAYER_COPY) return []
        const sequence = options.conversationSequence?.(channelId)
        return sequence === undefined ? [] : [{ id, sequence }]
      }),
    (waiting) => {
      let moved = false
      for (const { id, sequence } of waiting) {
        const before = sequences.get(id)
        sequences.set(id, sequence)
        if (before === undefined || before === sequence) continue
        retryAt.delete(id)
        attempts.delete(id)
        moved = true
      }
      if (moved && options.enabled()) void step(generation)
    }
  )
  // A blocked task is tried again once its wait is over, even if nothing else changed.
  const timer = setInterval(() => {
    if (!options.enabled()) return
    void step(generation)
    wakeForNext()
  }, RETRY_MS)
  onCleanup(() => clearInterval(timer))
  // Right after the window opens a due check is looked at before the machine is connected.
  const stopListening = options.client.onMachineLeadTurns?.((workspaceId) => {
    if (workspaceId !== options.workspaceId() || !withoutMachine.size) return
    for (const taskId of withoutMachine) retryAt.delete(taskId)
    withoutMachine.clear()
    void step(generation)
  })
  if (stopListening) onCleanup(stopListening)

  return {
    /** The runner's note for a task's card, if it is doing anything with it. */
    note: (taskId: string) => notes().get(taskId),
  }
}
