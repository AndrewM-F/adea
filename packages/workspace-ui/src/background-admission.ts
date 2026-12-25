/*
 * The pause contract every unattended source applies at its own admission point (adea#442): kept
 * apart from the card's copy so an admission point loads only this.
 */
import type { BackgroundWorkHold } from './platform'

/**
 * What can start work without a person asking right then. `direct_message` is a person's own
 * message; `task_follow_up` is a one-off check on a task (adea#438), set by the person or proposed
 * by the agent.
 */
export type BackgroundSource =
  | Readonly<{ kind: 'direct_message' }>
  | Readonly<{ kind: 'automation_schedule' }>
  | Readonly<{ kind: 'connector_event' }>
  | Readonly<{ kind: 'kanban_card' }>
  | Readonly<{ kind: 'morning_brief' }>
  | Readonly<{ kind: 'check_in' }>
  | Readonly<{ kind: 'task_follow_up'; scheduledBy: 'person' | 'agent' }>

/**
 * The hold as one admission point read it: the answer, `none` when this host keeps no holds (it
 * predates them, so nothing can be paused there), or `unknown` when it could not be read now.
 */
export type BackgroundHoldRead = BackgroundWorkHold | 'none' | 'unknown'

export type BackgroundAdmission =
  | Readonly<{ admitted: true }>
  | Readonly<{ admitted: false; reason: 'background_paused' | 'background_unknown' }>

/**
 * Whether one start may be admitted. A person's own message and the follow-ups a person set on a
 * task always go through. Every other source starts only while the agent's background work is on:
 * a paused hold suppresses it, and an unreadable one holds it (fail closed) rather than trusting
 * an older answer. Decide at the moment of admission, with the hold read for that decision.
 */
export function backgroundAdmission(
  hold: BackgroundHoldRead,
  source: BackgroundSource
): BackgroundAdmission {
  if (source.kind === 'direct_message') return { admitted: true }
  if (source.kind === 'task_follow_up' && source.scheduledBy === 'person') return { admitted: true }
  if (hold === 'none') return { admitted: true }
  if (hold === 'unknown') return { admitted: false, reason: 'background_unknown' }
  return hold.state === 'paused'
    ? { admitted: false, reason: 'background_paused' }
    : { admitted: true }
}

/** Host refusals that mean the host keeps no holds at all (it predates them). */
export const NO_HOLDS = new Set(['automations_unsupported', 'automations_outdated'])

/** Refusals that mean the agent's host is not reachable right now. */
export const HOST_DOWN = new Set(['pi_device_unavailable'])

/** The code an error from the automations service carries. */
export const backgroundErrorCode = (error: unknown): string =>
  error instanceof Error ? error.message : 'unknown'

/** Reads a hold for one admission decision: never a cached answer. */
export async function readBackgroundHold(
  read: (() => Promise<BackgroundWorkHold>) | undefined
): Promise<BackgroundHoldRead> {
  if (!read) return 'none'
  try {
    return await read()
  } catch (error) {
    return NO_HOLDS.has(backgroundErrorCode(error)) ? 'none' : 'unknown'
  }
}
