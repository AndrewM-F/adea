/*
 * A lead turn's events that arrived but could not be read: the machine sent something this build
 * does not know, or sealed it with a key this window does not hold. An approval may be in there, so
 * it is never silent. Nothing is approved by it: the request stays held on its machine.
 */
import { notifyError } from '@adea-ai/app-ui/lib/notify'

/** The relay lead client's code for a page that is not what the contract allows. */
const UNREADABLE = 'LEAD_TURN_EVENTS_INVALID'

export const LEAD_TURN_UNREADABLE_COPY =
  'ADEA can’t read what Octy sent. If it needs your approval, nothing was approved. Update ADEA, then ask again.'
export const LEAD_TURN_UNREADABLE_KEY = 'lead-turn-unreadable'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/** Whether a failed events read is a page that could not be read, not a machine out of reach. */
export function leadTurnUnreadable(error: unknown): boolean {
  if (!isRecord(error)) return false
  // The desktop bridge keeps only an error's message, which is its code.
  return (
    error.code === UNREADABLE ||
    (typeof error.message === 'string' && error.message.includes(UNREADABLE))
  )
}

/** Turns already named on the console, so a turn read again and again is named once. */
const logged = new Set<string>()
const toasted = new Set<string>()
const LOGGED_MAX = 256

function first(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false
  if (seen.size >= LOGGED_MAX) seen.delete(seen.values().next().value!)
  seen.add(key)
  return true
}

/** Names an unreadable page on the console: the part that failed, never its content. */
export function logUnreadableLeadTurn(error: unknown, dispatchId: string): void {
  const reason = isRecord(error) && typeof error.reason === 'string' ? error.reason : UNREADABLE
  if (first(logged, `${dispatchId}\u0000${reason}`))
    console.error('ADEA lead turn: events could not be read', { dispatchId, reason })
}

/**
 * Says so, once per turn, for a turn that waits on the person and is read where nothing is drawn
 * for it. Returns whether the error was an unreadable page.
 */
export function reportUnreadableLeadTurn(error: unknown, dispatchId: string): boolean {
  if (!leadTurnUnreadable(error)) return false
  logUnreadableLeadTurn(error, dispatchId)
  if (first(toasted, dispatchId))
    notifyError(LEAD_TURN_UNREADABLE_COPY, { key: LEAD_TURN_UNREADABLE_KEY })
  return true
}
