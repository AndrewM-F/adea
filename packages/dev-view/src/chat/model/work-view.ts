// What one turn shows at an output detail: which of its entries are drawn as they are, which fold
// into one summary line, and what the line says. The Agent view and the Dev chat draw the same
// turn from the same plan; only the detail differs.
//
// The rules, from the audit's detail table (bb's completed-turn grouping and T3's tool call
// visibility; see `work-log.ts` for the attribution):
//
// - At every detail: the person's prompt, the final answer (the prose after the turn's last step),
//   approvals, questions, notices, plans, tasks, test results, changed files, failures and failed
//   calls. A reader acts on these, so no setting hides them. A command whose exit code is a plain
//   answer (`rg` found nothing) is an ordinary step; one whose code can't be read keeps its line.
// - `minimal`: the work before the answer (calls, reasoning, interim prose) folds into one "Worked
//   for 2m 14s" line, closed; while the turn runs the line reads "Working for 12s" with the latest
//   step. A failed call keeps a line of its own, closed. Opening the fold shows the turn at
//   `standard`.
// - `standard`: interim prose shows; each run of two or more steps folds into one summary line
//   ("Explored 4 files, ran 2 commands"), closed, that opens to the steps; a failed call keeps a
//   line of its own, closed; reasoning stays closed.
// - `detailed`: every step on its own line with its kind's title; a failure and the command still
//   running open by themselves, and reasoning shows.
//
// A finished turn's edits also add a change summary ("Changed 3 files +40 -12") at `minimal` and
// `standard`, unless the producer already reported the turn's changed files.
import type { OutputDetail } from '../chat-preferences'
import type { ChatCall } from '../presentation'
import type { ChatTerminalResult } from './results'
import type { ChatTurnEntry } from './turns'
import type { WorkEntry as SummaryEntry } from '@adea-ai/ui/components/composites/work-summary'
import { commandEnds, exitMeaning, type ExitMeaning } from './command-exit'
import {
  classifyToolCall,
  summarizeChanges,
  summaryEntries,
  workTitle,
  type ChangedFile,
  type ToolCallFacts,
  type WorkStep,
  type WorkStepStatus,
  type WorkTitle,
} from './work-log'

type Keyed = Readonly<{ key: string }>
export type WorkEntry = ChatTurnEntry & Keyed

export type WorkNode<E extends WorkEntry = WorkEntry> =
  /** A text, notice, approval or question, drawn as it is. */
  | Readonly<{ type: 'entry'; key: string; entry: E }>
  /** A step or a result on its own line. `open`: it opens by itself. */
  | Readonly<{ type: 'step'; key: string; entry: E; open: boolean }>
  /**
   * A run of steps as one summary line (the shared `WorkSummary`, worded from `work`) that opens
   * to them. `active`: the run is the turn's live one.
   */
  | Readonly<{
      type: 'group'
      key: string
      entries: readonly E[]
      work: readonly SummaryEntry[]
      active: boolean
    }>
  /**
   * The turn's work as one "Worked for" line (the shared `TurnFold`) that opens to `nodes`. `work`
   * words what it holds; `latest` is the step a live turn is on.
   */
  | Readonly<{
      type: 'fold'
      key: string
      active: boolean
      work: readonly SummaryEntry[]
      latest?: WorkTitle
      nodes: readonly WorkNode<E>[]
    }>
  /** What the turn's edits changed (the shared `ChangeSummary`). */
  | Readonly<{ type: 'changes'; key: string; files: readonly ChangedFile[] }>

const COLUMN = new Set(['activity', 'call', 'result', 'reasoning', 'method'])

const isColumn = (entry: ChatTurnEntry) => COLUMN.has(entry.type)

/** How a step stands now. A step the producer left mid-flight only runs while the turn does. */
function callStatus(phase: string, live: boolean): WorkStepStatus {
  switch (phase) {
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'requested':
      return live ? 'pending' : 'stopped'
    default:
      return live ? 'running' : 'stopped'
  }
}

/**
 * What a command the harness marked as failed really said, when its exit code tells. Nothing for a
 * call that did not fail, and for a real failure.
 */
export function callEnding(call: ChatCall): ExitMeaning | undefined {
  return call.phase === 'failed' && call.ends !== undefined && call.exit !== undefined
    ? exitMeaning(call.ends, call.exit)
    : undefined
}

/** The same for a terminal result, whose command and code are its own fields. */
export function terminalEnding(result: ChatTerminalResult): ExitMeaning | undefined {
  return result.status === 'failed' &&
    result.command !== undefined &&
    result.exitCode !== undefined &&
    result.exitCode !== 0
    ? exitMeaning(commandEnds(result.command), { code: result.exitCode })
    : undefined
}

function itemStatus(state: string | undefined, live: boolean): WorkStepStatus {
  if (state === 'completed' || state === 'resolved') return 'completed'
  if (state === 'failed') return 'failed'
  if (state === 'expired') return 'cancelled'
  return live ? 'running' : state === undefined ? 'completed' : 'stopped'
}

const THOUGHT: ToolCallFacts = { kind: 'think', paths: [] }

/**
 * A column entry as a step: its facts and where it stands. A result other than terminal output
 * (a plan, a test run, changed files, a failure) is not a step; it is always shown.
 */
export function workStep(entry: ChatTurnEntry, live: boolean): WorkStep | undefined {
  switch (entry.type) {
    case 'call': {
      const call = entry.call
      return {
        facts: classifyToolCall({
          ...(call.name !== undefined ? { name: call.name } : {}),
          ...(call.input?.type === 'inline' ? { input: call.input.text } : {}),
          family: call.family,
        }),
        status: callEnding(call) ? 'completed' : callStatus(call.phase, live),
      }
    }
    case 'activity': {
      const item = entry.item
      return {
        facts: classifyToolCall({
          ...(item.label !== item.kind ? { name: item.label } : {}),
          ...(item.text !== undefined ? { input: item.text } : {}),
          family: item.role === 'subagent' ? 'subagent' : 'tool',
        }),
        status: itemStatus(item.state, live),
      }
    }
    case 'result': {
      const result = entry.result
      if (result.type !== 'terminal') return undefined
      const status: WorkStepStatus =
        result.status === 'succeeded' || terminalEnding(result)
          ? 'completed'
          : result.status === 'failed'
            ? 'failed'
            : result.status === 'cancelled'
              ? 'cancelled'
              : result.status === 'running'
                ? live
                  ? 'running'
                  : 'stopped'
                : 'completed'
      return {
        facts: {
          kind: 'command',
          paths: [],
          ...(result.command !== undefined ? { command: result.command } : {}),
        },
        status,
      }
    }
    case 'reasoning': {
      const status = entry.summary.status
      return {
        facts: THOUGHT,
        status: status === 'streaming' ? (live ? 'running' : 'stopped') : 'completed',
      }
    }
    case 'method':
      return { facts: THOUGHT, status: 'completed' }
    default:
      return undefined
  }
}

/** A column entry every detail shows: a structured result other than output, or a failed call. */
export function alwaysShown(entry: ChatTurnEntry): boolean {
  if (entry.type === 'result') return entry.result.type !== 'terminal'
  if (entry.type === 'call')
    return entry.call.phase === 'failed' && callEnding(entry.call)?.type !== 'answer'
  if (entry.type === 'activity') return entry.item.state === 'failed'
  return false
}

const failedCall = (entry: ChatTurnEntry) =>
  (entry.type === 'call' && entry.call.phase === 'failed' && !callEnding(entry.call)) ||
  (entry.type === 'activity' && entry.item.state === 'failed')

const failedResult = (entry: ChatTurnEntry) =>
  entry.type === 'result' &&
  (entry.result.type === 'failure' ||
    (entry.result.type === 'test_run' && entry.result.status === 'failed'))

/** The latest step a running turn is on, in the present tense, or its last one. */
function latestStep(steps: readonly WorkStep[]): WorkTitle | undefined {
  const step =
    steps.findLast(
      (candidate) => candidate.status === 'running' || candidate.status === 'pending'
    ) ?? steps.at(-1)
  return step && step.facts.kind !== 'think' ? workTitle(step.facts, step.status) : undefined
}

export type PlanTurnOptions = Readonly<{
  detail: OutputDetail
  /** The turn is the newest one and its session is working. */
  live: boolean
  /**
   * Leave the turn's answer (the message after its last step) out: a host that shows the reply as a
   * message of its own. Prose between steps stays.
   */
  hideAnswer?: boolean
  /** A message of the person's joined the run after this turn, so the answer comes later. */
  continued?: boolean
}>

function stepsOf<E extends WorkEntry>(entries: readonly E[], live: boolean): WorkStep[] {
  return entries.flatMap((entry) => {
    const step = workStep(entry, live)
    return step ? [step] : []
  })
}

/** Steps a group counts; reasoning alone never makes a group. */
const countedSteps = (steps: readonly WorkStep[]) =>
  steps.filter((step) => step.facts.kind !== 'think').length

function standardNodes<E extends WorkEntry>(entries: readonly E[], live: boolean): WorkNode<E>[] {
  const nodes: WorkNode<E>[] = []
  let run: E[] = []
  const flush = (last: boolean) => {
    if (run.length === 0) return
    const steps = stepsOf(run, live)
    if (countedSteps(steps) >= 2) {
      const active =
        live && last && steps.some((step) => step.status === 'running' || step.status === 'pending')
      nodes.push({
        type: 'group',
        key: run[0]!.key,
        entries: run,
        work: summaryEntries(steps),
        active,
      })
    } else for (const entry of run) nodes.push({ type: 'step', key: entry.key, entry, open: false })
    run = []
  }
  for (const entry of entries) {
    if (isColumn(entry) && !alwaysShown(entry)) {
      run.push(entry)
      continue
    }
    flush(false)
    if (isColumn(entry))
      nodes.push({
        type: 'step',
        key: entry.key,
        entry,
        open: failedResult(entry),
      })
    else nodes.push({ type: 'entry', key: entry.key, entry })
  }
  flush(true)
  return nodes
}

function detailedNodes<E extends WorkEntry>(entries: readonly E[], live: boolean): WorkNode<E>[] {
  const lastRunning = entries.findLast((entry) => {
    const step = workStep(entry, live)
    return step?.facts.kind === 'command' && step.status === 'running'
  })
  return entries.map((entry) =>
    isColumn(entry)
      ? {
          type: 'step',
          key: entry.key,
          entry,
          open:
            failedCall(entry) ||
            failedResult(entry) ||
            entry === lastRunning ||
            entry.type === 'reasoning',
        }
      : { type: 'entry', key: entry.key, entry }
  )
}

/** The turn's prose after its last step: its answer. */
function finalTextStart(entries: readonly WorkEntry[]): number {
  const last = entries.findLastIndex(isColumn)
  return last + 1
}

/**
 * What a turn shows at a detail, in its order. Keys are the entries' own, so a node keeps its
 * place (and its open state) while the turn streams; a fold or group is keyed by its first entry.
 */
export function planTurnWork<E extends WorkEntry>(
  all: readonly E[],
  options: PlanTurnOptions
): readonly WorkNode<E>[] {
  const answerStart = finalTextStart(all)
  // A run that took a message while it answered wrote two answers: only the last one is posted, so
  // the finished one before it stays.
  const posted = options.continued
    ? all.length
    : all.findLastIndex((entry) => entry.type === 'text')
  const entries = options.hideAnswer
    ? all.filter(
        (entry, index) =>
          entry.type !== 'text' ||
          index < answerStart ||
          (index < posted && entry.source === 'message')
      )
    : all
  const { detail, live } = options
  if (detail === 'detailed') return detailedNodes(entries, live)

  const reported = entries.some((entry) => entry.type === 'result' && entry.result.type === 'files')
  // While the turn runs, its latest step already says what it edits.
  const changes = live || reported ? undefined : summarizeChanges(stepsOf(entries, live))
  const answerAt = finalTextStart(entries)
  const changeNode = (): WorkNode<E>[] =>
    changes
      ? [{ type: 'changes', key: `${entries[0]?.key ?? 'turn'}:changes`, files: changes }]
      : []

  if (detail === 'standard') {
    const nodes = standardNodes(entries.slice(0, answerAt), live)
    return [...nodes, ...changeNode(), ...standardNodes(entries.slice(answerAt), live)]
  }

  // minimal: the work and the prose between it fold; what every detail shows stays out.
  const nodes: WorkNode<E>[] = []
  const folded: E[] = []
  let foldAt = -1
  for (const [index, entry] of entries.entries()) {
    const answer = index >= answerAt
    if (
      answer ||
      entry.type === 'notice' ||
      entry.type === 'approval' ||
      entry.type === 'question'
    ) {
      nodes.push({ type: 'entry', key: entry.key, entry })
      continue
    }
    if (isColumn(entry) && alwaysShown(entry)) {
      nodes.push({
        type: 'step',
        key: entry.key,
        entry,
        open: failedResult(entry),
      })
      continue
    }
    if (foldAt < 0) foldAt = nodes.length
    folded.push(entry)
  }
  const steps = stepsOf(folded, live)
  if (foldAt < 0 || steps.length === 0) {
    // Prose with no work to fold reads as it is; with no work there is no change either.
    if (foldAt >= 0)
      nodes.splice(
        foldAt,
        0,
        ...folded.map((entry): WorkNode<E> => ({ type: 'entry', key: entry.key, entry }))
      )
    return nodes
  }
  const latest = live ? latestStep(steps) : undefined
  const fold: WorkNode<E> = {
    type: 'fold',
    key: `${folded[0]!.key}:fold`,
    active: live,
    work: summaryEntries(steps),
    ...(latest ? { latest } : {}),
    nodes: standardNodes(folded, live),
  }
  nodes.splice(foldAt, 0, fold, ...changeNode())
  return nodes
}

/** The event ids an entry was built from, for its time. */
export function entryEventIds(entry: ChatTurnEntry): readonly string[] {
  switch (entry.type) {
    case 'activity':
    case 'approval':
    case 'question':
    case 'notice':
      return [entry.item.id]
    default:
      return entry.eventIds
  }
}

/**
 * How long a turn worked: from its prompt (or its first event) to its last event, by the times the
 * events carry. Nothing when fewer than two times are known.
 */
export function turnWorkSpan(
  turn: Readonly<{
    user?: Readonly<{ event?: Readonly<{ occurredAt?: string }> }>
    entries: readonly ChatTurnEntry[]
  }>,
  occurredAt: (eventId: string) => string | undefined
): Readonly<{ start: number; end: number }> | undefined {
  let start = Number.POSITIVE_INFINITY
  let end = Number.NEGATIVE_INFINITY
  let count = 0
  let lastValue: string | undefined
  let lastTime = Number.NaN
  const add = (value: string | undefined) => {
    if (value === undefined) return
    let time: number
    if (value === lastValue) time = lastTime
    else {
      lastValue = value
      lastTime = time = Date.parse(value)
    }
    if (!Number.isFinite(time)) return
    if (time < start) start = time
    if (time > end) end = time
    count += 1
  }
  add(turn.user?.event?.occurredAt)
  for (const entry of turn.entries) for (const id of entryEventIds(entry)) add(occurredAt(id))
  if (count === 0) return undefined
  return { start, end }
}
