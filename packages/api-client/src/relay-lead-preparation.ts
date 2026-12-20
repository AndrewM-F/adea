import { isRecord } from './record.js'

/**
 * The fields the Pi host's relay adds to any lead answer whose turn recorded them (control-plane
 * v10.18.2 `apps/local-control-plane/src/pi-host/relay-lead.ts`): the turn's conversation and its
 * conversation project, as the intent carried them. Optional, and not part of the SDK's
 * `pi-lead-preparation/v1` schema, so Adea drops them before its own strict check.
 */
const RELAY_TURN_FIELDS = {
  conversationRef: /^conv_[a-f0-9]{64}$/,
  conversationProjectId: /^[A-Za-z0-9._:-]{1,128}$/,
} as const

/** Every field a `pi-lead-preparation/v1` answer must carry; Adea's schema is strict. */
const SDK_PREPARATION_FIELDS = [
  'schemaVersion',
  'preparationRef',
  'intentId',
  'executionId',
  'attemptId',
  'selectionRef',
  'selectionRevision',
  'funding',
  'childAllowance',
  'expiresAt',
  'replayed',
] as const
/** Every field a relayed `pi-lead-preparation/v1` answer may carry. */
const PREPARATION_FIELDS: ReadonlySet<string> = new Set([
  ...SDK_PREPARATION_FIELDS,
  ...Object.keys(RELAY_TURN_FIELDS),
])
const REQUIRED_FIELDS = SDK_PREPARATION_FIELDS.filter((field) => field !== 'childAllowance')
const BINDING = ['executionId', 'attemptId', 'selectionRef', 'selectionRevision'] as const

/** A short upper-case code from an enum word the machine sent, such as `blocked` → `BLOCKED`. */
const codeWord = (value: unknown) =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(value)
    ? value.toUpperCase()
    : 'UNKNOWN'

/** A machine refusal code: upper-case words, as the host's typed errors are named. */
const REFUSAL_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

const refusalCode = (value: unknown) =>
  typeof value === 'string' && REFUSAL_CODE.test(value) ? value : undefined

/**
 * The machine's own refusal, when its prepare answer is a refusal rather than a preparation: the
 * host answered the prepare with why it would not prepare the turn (its spend cap, for example)
 * instead of a `pi-lead-preparation/v1` disclosure. Such an answer carries no `preparationRef`, and
 * names its reason as a contract error (`error.code`, `error.details.reasonCode`), a bare `code`, or
 * a blocked state's `machineRefusal` / `reasonCode`. The machine's own code wins over Adea's word
 * for it, so a turn reads as the cap and not as an answer Adea could not check (Dec 20 omarchy
 * run: `PREPARE_ANSWER_UNKNOWN_FIELD` hid `PI_LEAD_SPEND_CAP_REACHED`). Undefined for anything
 * else: a preparation is still checked field by field by {@link relayPreparationIssue}.
 */
export function relayPreparationRefusal(data: unknown): string | undefined {
  if (!isRecord(data) || 'preparationRef' in data) return undefined
  const error = isRecord(data.error) ? data.error : undefined
  const details = error && isRecord(error.details) ? error.details : undefined
  return (
    refusalCode(data.machineRefusal) ??
    refusalCode(error?.code) ??
    refusalCode(data.code) ??
    refusalCode(details?.reasonCode) ??
    (data.state === 'blocked' || data.state === 'refused'
      ? refusalCode(data.reasonCode)
      : undefined)
  )
}

/**
 * Why Adea would call a machine's prepare answer invalid (`RUNTIME_RESPONSE_INVALID`), checked here
 * on the same terms before it is relayed, as a bounded code: `FUNDING_BLOCKED`,
 * `FUNDING_WORKSPACE_MISMATCH`, `UNKNOWN_FIELD`, ... Null when the answer looks valid. Adea says
 * only "the runtime's answer was invalid", so the window names which part (adea#454, Dec 19 Mac
 * run on 1affa0c3b).
 */
export function relayPreparationIssue(
  data: unknown,
  intent: Readonly<{ intentId: string; workspaceId: string }>,
  now: number
): string | null {
  if (!isRecord(data)) return 'NOT_OBJECT'
  if (data.schemaVersion !== 'pi-lead-preparation/v1') return 'SCHEMA_VERSION'
  if (data.intentId !== intent.intentId) return 'INTENT_MISMATCH'
  if (Object.keys(data).some((key) => !PREPARATION_FIELDS.has(key))) return 'UNKNOWN_FIELD'
  if (REQUIRED_FIELDS.some((key) => !(key in data))) return 'MISSING_FIELD'
  for (const [key, shape] of Object.entries(RELAY_TURN_FIELDS)) {
    const value = data[key]
    if (value !== undefined && (typeof value !== 'string' || !shape.test(value)))
      return 'RELAY_FIELD_INVALID'
  }
  const funding = data.funding
  if (!isRecord(funding)) return 'FUNDING_MISSING'
  if (funding.state !== 'ready') return `FUNDING_${codeWord(funding.state)}`
  if (funding.schemaVersion !== 'model-funding-display/v1') return 'FUNDING_SCHEMA_VERSION'
  if (funding.workspaceId !== intent.workspaceId) return 'FUNDING_WORKSPACE_MISMATCH'
  if (BINDING.some((key) => data[key] !== funding[key])) return 'FUNDING_BINDING_MISMATCH'
  const expires = typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : Number.NaN
  if (!Number.isFinite(expires) || expires <= now) return 'EXPIRED'
  const fundingExpires =
    typeof funding.expiresAt === 'string' ? Date.parse(funding.expiresAt) : Number.NaN
  if (!Number.isFinite(fundingExpires) || expires > fundingExpires) return 'FUNDING_EXPIRES_FIRST'
  return null
}

/**
 * The shape of a machine's prepare answer, for the console: field names and enum words only, never
 * a value that could carry a person's or a provider's words.
 */
export function relayPreparationShape(data: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(data)) return { type: data === null ? 'null' : typeof data }
  const funding = isRecord(data.funding) ? data.funding : undefined
  return {
    fields: Object.keys(data),
    // The names a strict check refuses (`UNKNOWN_FIELD`), so a device run can say which they were.
    unknownFields: Object.keys(data).filter((key) => !PREPARATION_FIELDS.has(key)),
    schemaVersion: typeof data.schemaVersion === 'string' ? data.schemaVersion.slice(0, 40) : null,
    fundingState: funding ? codeWord(funding.state) : null,
    fundingFields: funding ? Object.keys(funding) : null,
  }
}
