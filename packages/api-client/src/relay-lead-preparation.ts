import { isRecord } from './record.js'

/** Every field a `pi-lead-preparation/v1` answer may carry; Adea's schema is strict. */
const PREPARATION_FIELDS: ReadonlySet<string> = new Set([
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
])
const REQUIRED_FIELDS = [...PREPARATION_FIELDS].filter((field) => field !== 'childAllowance')
const BINDING = ['executionId', 'attemptId', 'selectionRef', 'selectionRevision'] as const

/** A short upper-case code from an enum word the machine sent, such as `blocked` → `BLOCKED`. */
const codeWord = (value: unknown) =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(value)
    ? value.toUpperCase()
    : 'UNKNOWN'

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
    schemaVersion: typeof data.schemaVersion === 'string' ? data.schemaVersion.slice(0, 40) : null,
    fundingState: funding ? codeWord(funding.state) : null,
    fundingFields: funding ? Object.keys(funding) : null,
  }
}
