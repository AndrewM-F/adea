import type {
  ApiLeadTurnProgress,
  LeadTurnRuntimeState,
  LeadTurnUnknownCause,
} from './lead-turns.js'
import { isRecord } from './record.js'

/**
 * How long a live turn's recorded observation may stand while its machine keeps reporting the same
 * state. The session relays an unchanged answer again only after this long, and Adea rewrites the
 * stored instant only then.
 */
export const LEAD_OBSERVATION_REFRESH_MS = 30_000

const STATES: ReadonlySet<unknown> = new Set<LeadTurnRuntimeState>([
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'unknown',
])
/** The Control Plane's fixed words for why a run was left `unknown`; anything else is dropped. */
const UNKNOWN_CAUSES: ReadonlySet<unknown> = new Set<LeadTurnUnknownCause>([
  'sqlite_busy',
  'sqlite_error',
  'admission_changed',
  'clock_regressed',
  'provider_error',
  'model_unanswered',
  'aborted',
  'other',
])
const EVENT_TYPES: ReadonlySet<unknown> = new Set<ApiLeadTurnProgress['type']>([
  'status',
  'output',
  'interaction',
  'usage',
  'artifact',
])

/** Whether a machine's word is one of the states a lead turn runs through. */
export const isLeadTurnRuntimeState = (value: unknown): value is LeadTurnRuntimeState =>
  STATES.has(value)

/**
 * A machine's page of progress after `afterSequence`, as Adea exposes it: allowlisted fields only.
 * Null when it is not a valid page. Adea and the session that read the page both use it.
 */
export function projectLeadTurnProgress(
  value: unknown,
  afterSequence: number
): Readonly<{ events: ApiLeadTurnProgress[]; nextSequence: number }> | null {
  if (!isRecord(value) || !Array.isArray(value.events) || value.events.length > 256) return null
  let sequence = afterSequence
  const events: ApiLeadTurnProgress[] = []
  for (const event of value.events as readonly unknown[]) {
    if (
      !isRecord(event) ||
      !Number.isSafeInteger(event.sequence) ||
      (event.sequence as number) <= sequence ||
      typeof event.occurredAt !== 'string' ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      !EVENT_TYPES.has(event.type)
    )
      return null
    sequence = event.sequence as number
    const state =
      event.type === 'status' && isRecord(event.data) && isLeadTurnRuntimeState(event.data.state)
        ? event.data.state
        : undefined
    const cause = state === 'unknown' && isRecord(event.data) ? event.data.causeCode : undefined
    events.push({
      sequence,
      occurredAt: event.occurredAt,
      type: event.type as ApiLeadTurnProgress['type'],
      ...(state ? { state } : {}),
      // An undecided run says why it stopped, as one word from the fixed list only.
      ...(UNKNOWN_CAUSES.has(cause) ? { causeCode: cause as LeadTurnUnknownCause } : {}),
    })
  }
  return value.nextSequence === sequence ? { events, nextSequence: sequence } : null
}
