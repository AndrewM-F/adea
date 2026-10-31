/*
 * Execution-location provenance for a task's history surface (#671). The
 * policy layer (`@adea-ai/types/execution-location`) decides where work runs
 * and the persistence layer keeps one row per attempt
 * (`TaskSummary.execution`); this is the human-readable projection the task
 * panel renders, so "where did this run, and on which node" is answerable
 * after the fact — including when the location was refused, queued, or
 * changed under authorization.
 */
import type {
  ExecutionAttemptChange,
  ExecutionAttemptSummary,
  ExecutionLocationKind,
  TaskExecutionLocation,
} from '@adea-ai/types'

const LOCATION_LABELS: Readonly<Record<ExecutionLocationKind, string>> = {
  local_device: 'Machine',
}

const CHANGE_LABELS: Readonly<Record<ExecutionAttemptChange, string>> = {
  initial: 'first attempt',
  sticky_retry: 'sticky retry',
  authorized_reroute: 'authorized reroute',
}

export function executionLocationLabel(kind: ExecutionLocationKind): string {
  return LOCATION_LABELS[kind]
}

/** The node id's presentation form: enough to recognize, full id on hover
 *  through the `title` the row carries. */
export function executionNodeLabel(runtimeNodeId: string): string {
  return `node ${runtimeNodeId.slice(0, 8)}…`
}

/** One history line per attempt, naming the machine that ran it. */
export function describeExecutionAttempt(attempt: ExecutionAttemptSummary): string {
  const change = CHANGE_LABELS[attempt.change]
  return `Attempt ${attempt.attempt} — ${LOCATION_LABELS[attempt.locationKind]}, ${executionNodeLabel(attempt.runtimeNodeId)} (${change})`
}

/** The full history, oldest first — the order the persisted attempts carry. */
export function describeExecutionHistory(execution: TaskExecutionLocation): readonly string[] {
  return execution.attempts.map(describeExecutionAttempt)
}
