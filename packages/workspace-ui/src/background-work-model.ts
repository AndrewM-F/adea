/*
 * Pause background work (adea#442): one agent's unattended starts, held at admission by the agent
 * host's Control Plane (`automation.background.*`), which also admits Automations' due schedules
 * and webhook deliveries. Pausing keeps data, lets a person's own messages and the follow-ups they
 * set on a task through, and lets work already admitted finish (each keeps its own Stop). Every
 * other unattended start waits until the person resumes. The hold carries a revision: a command
 * names the one it was decided against, so a stale view never reopens admission.
 *
 * This module is the contract every source applies at its own admission point
 * (`backgroundAdmission`), the card's states (`backgroundWorkStatus`), and the scope the confirm
 * lists before a pause applies (`backgroundWorkScope`).
 */

import { NO_HOLDS, backgroundErrorCode } from './background-admission'
import type { BackgroundWorkHold } from './platform'

export type { BackgroundWorkHold }

/** The agent a hold belongs to. */
export type BackgroundWorkAgent = Readonly<{ id: string; name: string; isWorkspaceLead?: boolean }>

export {
  backgroundAdmission,
  backgroundErrorCode,
  readBackgroundHold,
  type BackgroundAdmission,
  type BackgroundHoldRead,
  type BackgroundSource,
} from './background-admission'

/** Refusals that mean the agent's host is not reachable right now. */
const HOST_DOWN = new Set(['pi_device_unavailable'])

export type BackgroundWorkStatus =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'on'; hold: BackgroundWorkHold }>
  | Readonly<{ kind: 'paused'; hold: BackgroundWorkHold }>
  /** Paused, with admitted work still finishing. */
  | Readonly<{ kind: 'finishing'; hold: BackgroundWorkHold }>
  | Readonly<{ kind: 'waiting_on_host' }>
  | Readonly<{ kind: 'unknown' }>

/** The card's state from the latest read: the hold, or why there is none to show. */
export function backgroundWorkStatus(
  read: Readonly<{ hold?: BackgroundWorkHold; error?: string }> | undefined
): BackgroundWorkStatus {
  if (read === undefined) return { kind: 'loading' }
  if (read.hold) {
    const hold = read.hold
    if (hold.state === 'running') return { kind: 'on', hold }
    return hold.finishing > 0 ? { kind: 'finishing', hold } : { kind: 'paused', hold }
  }
  if (read.error !== undefined && HOST_DOWN.has(read.error)) return { kind: 'waiting_on_host' }
  return { kind: 'unknown' }
}

/** What the workspace has that a pause would hold, for the confirm's list. */
export type BackgroundWorkSources = Readonly<{
  /** Automations with a schedule approved to run unattended. */
  automationsOn: number
  /** Automations with a webhook (starts from connector events). */
  eventStarts: number
  /** The morning brief and check-ins exist for this agent (adea#446). */
  builtIns?: boolean
  /** Task follow-ups exist (adea#438). */
  followUps?: boolean
}>

/** What stops and what keeps going, listed before a pause applies. */
export function backgroundWorkScope(
  agent: BackgroundWorkAgent,
  sources: BackgroundWorkSources
): Readonly<{ stops: readonly string[]; keepsGoing: readonly string[] }> {
  const lead = agent.isWorkspaceLead === true
  const stops = [
    ...(lead && sources.builtIns ? ['Morning brief and check-ins'] : []),
    ...(lead && sources.automationsOn > 0
      ? [
          sources.automationsOn === 1
            ? 'Your automation that is on'
            : `Your ${sources.automationsOn} automations that are on`,
        ]
      : []),
    ...(lead && sources.eventStarts > 0 ? ['Starts from connector events'] : []),
    ...(lead ? [`Cards queued for ${agent.name} on Kanban`] : []),
    ...(sources.followUps ? [`Follow-ups ${agent.name} proposed`] : []),
  ]
  const keepsGoing = [
    `Your messages to ${agent.name}`,
    ...(sources.followUps ? ['Follow-ups you set on a task'] : []),
    'Tasks already running (stop them in Tasks)',
  ]
  return { stops, keepsGoing }
}

/** The card's one-line title and its detail, by state. */
export function backgroundWorkCopy(
  status: BackgroundWorkStatus,
  options: Readonly<{ next?: string; since?: (iso: string) => string }> = {}
): Readonly<{ title: string; detail: string }> {
  switch (status.kind) {
    case 'loading':
      return { title: 'Background work', detail: 'Checking…' }
    case 'on':
      return {
        title: 'Background work on',
        detail: options.next ? `Next: ${options.next}` : 'Starts on its own when something is due',
      }
    case 'paused':
    case 'finishing': {
      const since =
        status.hold.pausedAt && options.since
          ? `Since ${options.since(status.hold.pausedAt)} · `
          : ''
      return {
        title: 'Background work paused',
        detail:
          status.kind === 'finishing'
            ? `${since}${status.hold.finishing === 1 ? '1 run' : `${status.hold.finishing} runs`} finishing`
            : `${since}your messages still go through`,
      }
    }
    case 'waiting_on_host':
      return { title: 'Background work', detail: 'Waiting on host · open ADEA on that machine' }
    case 'unknown':
      return { title: 'Background work unknown', detail: 'Can’t read it from the host right now' }
  }
}

/** The toast after a change, and the text for a refused one. */
export const BACKGROUND_TOASTS = Object.freeze({
  paused: (name: string) =>
    Object.freeze({
      title: 'Background work paused',
      description: `${name} won’t start anything on its own until you resume.`,
    }),
  resumed: Object.freeze({ title: 'Background work on' }),
})

/** A refusal of a pause or resume, in words. */
export function backgroundWorkErrorMessage(error: unknown): string {
  const code = backgroundErrorCode(error)
  if (code === 'AUTOMATION_BACKGROUND_REVISION_CONFLICT')
    return 'Changed on another device. Showing the latest.'
  if (HOST_DOWN.has(code)) return 'The host isn’t reachable. Try again when it’s back.'
  if (NO_HOLDS.has(code)) return 'This host can’t pause background work. Update ADEA there.'
  return 'Couldn’t change background work. Try again.'
}
