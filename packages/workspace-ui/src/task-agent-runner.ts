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
  scheduledTaskFollowUps,
  type AgentSummary,
  type TaskFollowUp,
  type TaskSummary,
} from '@adea-ai/types'
import { createEffect, createSignal, onCleanup } from 'solid-js'

import {
  backgroundAdmission,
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
 * machine's lead (Pi host), moved to In progress, run as a lead turn in its own conversation, and
 * moved to In review when the lead finishes (or straight to Done, when the person turned review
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
const RETRY_MS = 30_000
/**
 * The longest a task that keeps not starting waits between attempts. Each attempt is about five
 * requests to Adea, and one that can never succeed (its turn's intent expired) used to repeat every
 * minute for as long as a window stayed open. A day of that is more database queries than
 * octy.ink's daily quota.
 */
export const TASK_RETRY_MAX_MS = 600_000
/** A card held by paused background work is looked at again this often, to start soon on resume. */
const HELD_RETRY_MS = 30_000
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

function storedRuns(workspaceId: string): Run[] {
  try {
    const all = JSON.parse(globalThis.localStorage?.getItem(RUNS_KEY) ?? '{}') as Record<
      string,
      Run[]
    >
    return Array.isArray(all[workspaceId]) ? all[workspaceId]! : []
  } catch {
    return []
  }
}

function saveRuns(workspaceId: string, runs: readonly Run[]) {
  try {
    const all = JSON.parse(globalThis.localStorage?.getItem(RUNS_KEY) ?? '{}') as Record<
      string,
      readonly Run[]
    >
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
    const all = JSON.parse(globalThis.localStorage?.getItem(MODELS_KEY) ?? '{}') as Record<
      string,
      Record<string, ApiRequestedRoleModelSelections | null>
    >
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
    const all = JSON.parse(globalThis.localStorage?.getItem(MODELS_KEY) ?? '{}') as Record<
      string,
      unknown
    >
    // Bounded: the newest keys only, so an old workspace never grows without end.
    all[workspaceId] = Object.fromEntries(Object.entries(models).slice(-64))
    globalThis.localStorage?.setItem(MODELS_KEY, JSON.stringify(all))
  } catch {
    // Without storage a reload resolves again; a refused replay reads the turn already there.
  }
}

/** Drops a task's run once it has nothing left to resume. */
const forget = (workspaceId: string, taskId: string) =>
  saveRuns(
    workspaceId,
    storedRuns(workspaceId).filter((stored) => stored.taskId !== taskId)
  )

/** The next task the lead should take: queued, its own or nobody's, every dependency done. */
export function nextRunnableTask(
  tasks: readonly TaskSummary[],
  leadId: string,
  skip: ReadonlySet<string> = new Set()
): TaskSummary | undefined {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  return tasks
    .filter(
      (task) =>
        task.lifecycleState === 'queued' &&
        !skip.has(task.id) &&
        (!task.agentId || task.agentId === leadId) &&
        task.dependencyIds.every((id) => byId.get(id)?.lifecycleState === 'completed')
    )
    .toSorted(
      (a, b) =>
        PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
        a.createdAt.localeCompare(b.createdAt)
    )[0]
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
    if (task.lifecycleState !== 'in_review' || skip.has(task.id)) continue
    if (task.agentId && task.agentId !== leadId) continue
    const followUp = scheduledTaskFollowUps(task.followUps).find((entry) => !held.has(entry.id))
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
    if (task.lifecycleState !== 'in_progress' || skip.has(task.id)) continue
    if (task.agentId && task.agentId !== leadId) continue
    const last = (task.followUps ?? [])
      .filter((entry) => entry.state === 'fired' && entry.firedAt)
      .toSorted((a, b) => b.firedAt!.localeCompare(a.firedAt!))[0]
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

/** Why paused or unconfirmed background work holds a queued card, in words for the card. */
export function taskRunHeldCopy(
  admission: Extract<BackgroundAdmission, { admitted: false }>
): string {
  return admission.reason === 'background_paused'
    ? 'Background work is paused. Resume to let Octy start it.'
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
      return 'Waiting for the Pi host to start.'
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
   * Done.
   */
  review?: () => boolean
  /** Re-reads the board after the runner moved a task. */
  refresh: () => void
  /**
   * Puts a task the runner just wrote into the shared cache, so its row moves straight to the
   * new state (Working, then Ready for review) instead of showing the stale one until a re-read.
   */
  settle?: (workspaceId: string, task: TaskSummary) => void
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
  sleep?: (ms: number) => Promise<void>
  /** How long one start or read of a turn may take ({@link TASK_TURN_CALL_MS}). */
  turnCallMs?: number
  now?: () => number
}) {
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
  const now = options.now ?? (() => Date.now())
  const [notes, setNotes] = createSignal<ReadonlyMap<string, TaskRunNote>>(new Map())
  // Kept beside the signal: several notes may be written before the signal settles.
  let said: ReadonlyMap<string, TaskRunNote> = new Map()
  const say = (next: ReadonlyMap<string, TaskRunNote>) => {
    said = next
    setNotes(next)
    options.onNotes?.(next)
  }
  const note = (taskId: string, value: TaskRunNote | undefined) => {
    const next = new Map(said)
    if (value) next.set(taskId, value)
    else next.delete(taskId)
    say(next)
  }
  let busy = false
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
  // Starts the person declined (or could not be asked about), by task and turn: never asked again.
  // The person starts those from the task's conversation; a new turn asks again.
  const declined = new Set<string>()
  // Follow-ups the agent proposed that wait on paused background work, by when to look again. Kept
  // apart from the task's own wait, so a check the person set on the same task still fires.
  const heldFollowUps = new Map<string, number>()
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
  ) {
    const read = options.backgroundHold?.()
    const current = await readBackgroundHold(read && (() => read(workspaceId, lead)))
    return backgroundAdmission(current, source)
  }

  /** The same for a due follow-up: the person's own always goes ahead, the agent's asks the hold. */
  const followUpAdmission = (workspaceId: string, lead: AgentSummary, followUp: TaskFollowUp) =>
    followUp.author === 'person'
      ? Promise.resolve<BackgroundAdmission>({ admitted: true })
      : admission(workspaceId, lead, { kind: 'task_follow_up', scheduledBy: 'agent' })

  /** Leaves a held follow-up scheduled, with why, and looks again shortly. */
  function holdFollowUp(
    taskId: string,
    followUpId: string,
    held: Extract<BackgroundAdmission, { admitted: false }>
  ) {
    note(taskId, { tone: 'blocked', text: taskRunHeldCopy(held) })
    heldFollowUps.set(followUpId, now() + HELD_RETRY_MS)
  }

  /** Leaves a held card queued, with why, and looks again shortly. */
  function holdCard(taskId: string, held: Extract<BackgroundAdmission, { admitted: false }>) {
    note(taskId, { tone: 'blocked', text: taskRunHeldCopy(held) })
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
    return (await options.client.getTask(workspaceId, taskId)).task
  }

  /**
   * Posts the lead's message for a task (or a follow-up) once, under `key`, and answers its turn.
   * The turn names its model and payer as a chat turn does. A replay that Adea refuses because the
   * message is already there with another model (a run from before this, or storage lost) reads
   * the conversation's turn instead of asking again.
   */
  async function leadMessage(workspaceId: string, channelId: string, key: string, body: string) {
    let models = storedModels(workspaceId)[key]
    if (models === undefined) {
      models = (await options.modelSelections?.(workspaceId, key).catch(() => undefined)) ?? null
      saveModels(workspaceId, { ...storedModels(workspaceId), [key]: models })
    }
    const payer = options.payer?.(workspaceId)
    try {
      const sent = await options.client.createMessage(workspaceId, channelId, {
        bodyText: body,
        idempotencyKey: key,
        leadTurn: true,
        mentions: [],
        ...(models ? { requestedModelSelections: models } : {}),
        ...(payer ? { requestedPayer: { fundingSource: payer } } : {}),
      })
      return sent.leadTurn?.intentId ?? sent.message.id
    } catch (error) {
      if (!(error instanceof ApiClientError && error.status === 409)) throw error
      const kept = (await options.client.getChannelLeadTurn(workspaceId, channelId)).leadTurn
      if (!kept) throw error
      return kept.intentId
    }
  }

  /** Follows a dispatched turn to its end, then moves the task to review. */
  async function follow(workspaceId: string, run: Run, epoch: number) {
    let turn: ApiLeadTurnStatus | undefined
    let reads = 0
    while (live(epoch)) {
      turn = await readTurn(workspaceId, run.intentId)
      if (turn.dispatchId) attempts.delete(run.taskId)
      if (TERMINAL.has(turn.state)) break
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
        turn = await startTurn(workspaceId, run.intentId)
        continue
      }
      note(run.taskId, {
        tone: 'progress',
        text: turn.state === 'awaiting_input' ? 'Octy needs your answer.' : 'Octy is working.',
      })
      reads += 1
      await sleep(reads > LONG_RUN_AFTER ? LONG_RUN_POLL_MS : POLL_MS)
    }
    if (!live(epoch) || !turn) return
    const task = await latest(workspaceId, run.taskId)
    if (!live(epoch)) return
    const lead = options.lead()
    // Missing lead data can be temporary during a refresh. Keep the marker until
    // we can confirm ownership or the task has left In progress.
    if (turn.state === 'completed' && task.lifecycleState === 'in_progress' && !lead) return
    if (
      turn.state === 'completed' &&
      task.lifecycleState === 'in_progress' &&
      leadHolds(run, task, lead?.id)
    ) {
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
      if (!live(epoch)) return
      note(run.taskId, undefined)
    } else if (turn.state !== 'completed') note(run.taskId, STOPPED_NOTE)
    else note(run.taskId, undefined)
    // A failed review write must leave this run available after reload or retry.
    forget(workspaceId, run.taskId)
    // One that stopped stays on record while its task is In progress, so a reload says so too.
    if (turn.state !== 'completed')
      saveRuns(workspaceId, [...storedRuns(workspaceId), { ...run, stopped: true }])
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
    const intentId = await leadMessage(
      workspaceId,
      channelId,
      `task-follow-up:${followUp.id}`,
      followUpPrompt(task, followUp)
    )
    const read = await readTurn(workspaceId, intentId)
    const turn = await admitted(workspaceId, task, intentId, read, epoch, followUp)
    if (!turn || !live(epoch)) return
    const current = await latest(workspaceId, task.id)
    const still = current.followUps?.find((entry) => entry.id === followUp.id)
    if (current.lifecycleState !== 'in_review' || still?.state !== 'scheduled') {
      note(task.id, undefined)
      return
    }
    // The admission boundary, as for a card: the hold is read again right before the fire claims
    // the check. Held, it stays scheduled and its turn undispatched, for the resume to pick up.
    const claim = await followUpAdmission(workspaceId, lead, followUp)
    if (!claim.admitted) return holdFollowUp(task.id, followUp.id, claim)
    if (!live(epoch)) return
    const run: Run = { taskId: task.id, channelId, intentId, followUpId: followUp.id }
    saveRuns(workspaceId, [
      ...storedRuns(workspaceId).filter((stored) => stored.taskId !== task.id),
      run,
    ])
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
        forget(workspaceId, task.id)
        note(task.id, undefined)
        options.refresh()
        return
      }
      throw error
    }
    if (!turn.dispatchId && !TERMINAL.has(turn.state) && live(epoch))
      await startTurn(workspaceId, intentId)
    attempts.delete(task.id)
    options.refresh()
    await follow(workspaceId, run, epoch)
  }

  /**
   * Finishes a follow-up another machine fired and left: the turn its receipt names, never a new
   * message or turn. One that never started passes the payer gate here and is started; one that
   * ended is taken to review; one that is running is its machine's to follow. Answers whether there
   * was anything to do.
   */
  async function finish(
    workspaceId: string,
    task: TaskSummary,
    followUp: TaskFollowUp,
    intentId: string,
    epoch: number
  ): Promise<boolean> {
    const read = await readTurn(workspaceId, intentId)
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
    const turn = await admitted(workspaceId, task, intentId, read, epoch, followUp)
    if (!turn || !live(epoch)) return true
    // The person may have moved the task, or the first machine come back, while the gate was open.
    const current = await latest(workspaceId, task.id)
    if (current.version !== task.version) {
      note(task.id, undefined)
      options.refresh()
      return true
    }
    const run: Run = { taskId: task.id, channelId, intentId, followUpId: followUp.id }
    saveRuns(workspaceId, [
      ...storedRuns(workspaceId).filter((stored) => stored.taskId !== task.id),
      run,
    ])
    if (!turn.dispatchId && !TERMINAL.has(turn.state)) await startTurn(workspaceId, intentId)
    try {
      await follow(workspaceId, run, epoch)
    } catch (error) {
      // The first machine moved the task on meanwhile: finished either way.
      if (!(error instanceof ApiClientError && error.status === 409)) throw error
      forget(workspaceId, task.id)
      note(task.id, undefined)
      options.refresh()
    }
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
      note(task.id, { tone: 'blocked', text: 'Set up a model for Octy in Settings › Providers.' })
      retryLater(task.id)
      options.refresh()
      return undefined
    }
    return funding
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
    const key = `${task.id}\u0000${intentId}`
    const hold = () => {
      declined.add(key)
      note(task.id, { tone: 'blocked', text: TASK_RUN_PAYER_COPY })
      retryLater(task.id)
      return 'held' as const
    }
    const ask = options.confirmPayer
    if (declined.has(key) || !ask) return hold()
    note(task.id, { tone: 'blocked', text: TASK_RUN_PAYER_COPY })
    const confirmed = await ask(request).catch(() => false)
    if (!confirmed) return hold()
    if (!live(epoch)) return 'held'
    return 'confirmed'
  }

  /**
   * Whether the runner may dispatch the turn: it was already started (by the person, from the
   * conversation), or its funding is ready and the person confirmed the payer for it now.
   */
  async function admitted(
    workspaceId: string,
    task: TaskSummary,
    intentId: string,
    turn: ApiLeadTurnStatus,
    epoch: number,
    followUp?: TaskFollowUp
  ): Promise<ApiLeadTurnStatus | undefined> {
    if (turn.dispatchId || TERMINAL.has(turn.state)) return turn
    const funding = await funded(workspaceId, task, turn)
    if (!funding || !live(epoch)) return undefined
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
    return await readTurn(workspaceId, intentId)
  }

  /** The task's conversation, made (once) when it has none yet. */
  async function conversationOf(
    workspaceId: string,
    task: TaskSummary,
    lead: AgentSummary,
    epoch: number
  ): Promise<string | undefined> {
    let channelId = task.conversation.channelId
    let current = task
    if (!channelId) {
      // A retry may hold the row from before the last attempt wrote its conversation (the board
      // has not re-read since), so read the task again before writing to it: writing with the
      // old version is refused and the task would never get past this step.
      current = await latest(workspaceId, task.id)
      channelId = current.conversation.channelId
    }
    if (!live(epoch)) return undefined
    if (!channelId) {
      channelId = (
        await options.client.createDirectAgentTopic(workspaceId, {
          agentId: lead.id,
          idempotencyKey: `task-run:${task.id}`,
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
    if (!live(epoch)) return
    const intentId = await leadMessage(
      workspaceId,
      channelId,
      `task-run:${task.id}`,
      taskPrompt(current)
    )
    const read = await readTurn(workspaceId, intentId)
    const turn = await admitted(workspaceId, current, intentId, read, epoch)
    if (!turn || !live(epoch)) return
    // Claim the task before Octy starts: it must still be queued and the lead's or nobody's, and
    // each write names the version it read, so a task cancelled, reassigned or edited meanwhile is
    // never run. A refused claim leaves the turn undispatched.
    current = await latest(workspaceId, task.id)
    if (current.lifecycleState !== 'queued' || (current.agentId && current.agentId !== lead.id)) {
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
    saveRuns(workspaceId, [
      ...storedRuns(workspaceId).filter((stored) => stored.taskId !== task.id),
      claimed,
    ])
    current = settle(
      workspaceId,
      (await options.client.startTask(workspaceId, current.id, claimed.start!)).task
    )
    if (!turn.dispatchId && !TERMINAL.has(turn.state) && live(epoch))
      await startTurn(workspaceId, intentId)
    attempts.delete(task.id)
    options.refresh()
    await follow(workspaceId, claimed, epoch)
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
      if (open.length !== runs.length) saveRuns(workspaceId, open)
      for (const run of open)
        if (
          run.stopped &&
          byId.get(run.taskId)?.lifecycleState === 'in_progress' &&
          !said.has(run.taskId)
        )
          note(run.taskId, STOPPED_NOTE)
      const waiting = new Set([...retryAt].filter(([, at]) => at > now()).map(([taskId]) => taskId))
      const resumed = open.find(
        (run) =>
          !run.stopped &&
          !waiting.has(run.taskId) &&
          byId.get(run.taskId)?.lifecycleState === 'in_progress'
      )
      if (resumed) {
        target = byId.get(resumed.taskId)
        await follow(workspaceId, resumed, epoch)
        return
      }
      const left = unfinishedFollowUp(tasks, lead.id, now(), waiting, stoppedFollowUps)
      if (left) {
        target = left.task
        if (await finish(workspaceId, left.task, left.followUp, left.intentId, epoch)) return
      }
      const held = new Set([...heldFollowUps].filter(([, at]) => at > now()).map(([id]) => id))
      // A follow-up that is due comes before new work: it was promised for this time.
      const due = nextDueFollowUp(tasks, lead.id, now(), waiting, held)
      if (due) {
        target = due.task
        await check(workspaceId, due.task, due.followUp, lead, epoch)
        return
      }
      target = nextRunnableTask(tasks, lead.id, waiting)
      if (target) await take(workspaceId, target, lead, epoch)
    } catch (error) {
      if (target) {
        note(target.id, { tone: 'blocked', text: taskRunBlockedCopy(error) })
        // A machine that is not connected is known here, without asking Adea, and starts soon after
        // it is back; every other failure costs requests each time.
        if (error instanceof MachineNotConnectedError) retryAt.set(target.id, now() + RETRY_MS)
        else retryLater(target.id)
      }
    } finally {
      busy = false
    }
  }

  // A check starts when it is due, not at the next look at the board, which may be 30 s later.
  let wake: ReturnType<typeof setTimeout> | undefined
  const wakeForNext = () => {
    clearTimeout(wake)
    const at = now()
    const next = Math.min(
      ...(options.tasks() ?? []).flatMap((task) =>
        task.lifecycleState === 'in_review'
          ? scheduledTaskFollowUps(task.followUps)
              .map((entry) => Date.parse(entry.dueAt))
              .filter((due) => due > at)
          : []
      )
    )
    // Further off than the next look: that look arms it. Timers set far ahead drift over a sleep.
    if (next - at > RETRY_MS) return
    wake = setTimeout(() => void step(generation), next - at + 1)
  }
  onCleanup(() => clearTimeout(wake))

  let runningFor: string | undefined
  createEffect(
    () => [options.enabled(), options.workspaceId(), options.tasks(), options.lead()] as const,
    ([enabled, workspaceId]) => {
      // Another workspace, or the runner switched off: whatever was in flight stops at its next step.
      if (!enabled || workspaceId !== runningFor) {
        generation += 1
        busy = false
        say(new Map())
        runningFor = enabled ? workspaceId : undefined
      }
      if (!enabled || !workspaceId) return
      void step(generation)
      wakeForNext()
    }
  )
  // A blocked task is tried again once its wait is over, even if nothing else changed.
  const timer = setInterval(() => {
    if (!options.enabled()) return
    void step(generation)
    wakeForNext()
  }, RETRY_MS)
  onCleanup(() => clearInterval(timer))

  return {
    /** The runner's note for a task's card, if it is doing anything with it. */
    note: (taskId: string) => notes().get(taskId),
  }
}
