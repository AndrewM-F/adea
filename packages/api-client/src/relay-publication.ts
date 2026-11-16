import { decodeBase64Url } from '@adea-ai/runtime-gateway-protocol/device-relay'

/**
 * The machine's durable refusal of a lead or child publication that can never succeed: HTTP 409
 * (class `conflict`, not retryable) on `publication-current`. It is final, like 400 and 403, and the
 * machine replays the same refusal, with the same `refusalId`, for the same request and principal.
 */
export const PUBLICATION_REFUSED_CODES = [
  'PI_LEAD_PUBLICATION_REFUSED',
  'PI_CHILD_PUBLICATION_REFUSED',
] as const

/** Why the machine refused, as of Control Plane publication refusals; later reasons pass through. */
export type PublicationRefusalReason =
  | 'RUN_NOT_COMPLETED'
  | 'RESULT_NOT_PUBLISHABLE'
  | 'DELEGATION_NOT_IN_TURN'
  | 'CHILD_NEVER_STARTED'
  | (string & {})

/** A retained publication refusal, to record so the turn stops asking. */
export type PublicationRefusal = Readonly<{
  code: (typeof PUBLICATION_REFUSED_CODES)[number]
  /** `sha256:<64 hex>`, stable for this exact request and principal. */
  refusalId: string
  reasonCode: PublicationRefusalReason
  /** When the machine first refused; the same on every replay. */
  refusedAt?: string
}>

/**
 * What a failed `publication-current` read means for the turn:
 * - `refused`: final, with the refusal to keep;
 * - `final`: final without one (400, 403, a 409 that names no refusal, or another 4xx);
 * - `retry`: ask again later (503, 408, 429, other 5xx, an offline machine or no answer).
 */
export type PublicationReadOutcome =
  | Readonly<{ state: 'refused'; refusal: PublicationRefusal }>
  | Readonly<{ state: 'final'; code: string; status: number }>
  | Readonly<{ state: 'retry' }>

/** A failed relay read: its code and status, and the machine's signed answer when it gave one. */
type FailedRead = Readonly<{
  code?: unknown
  status?: unknown
  answer?: Readonly<{ plaintext?: unknown }>
}>

const REFUSAL_ID = /^sha256:[0-9a-f]{64}$/
const REASON_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The error envelope of the machine's signed answer, or undefined when there is none. */
function answeredError(answer: FailedRead['answer']): Record<string, unknown> | undefined {
  if (typeof answer?.plaintext !== 'string') return undefined
  try {
    const opened: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(answer.plaintext)))
    return isRecord(opened) && isRecord(opened.body) && isRecord(opened.body.error)
      ? opened.body.error
      : undefined
  } catch {
    return undefined
  }
}

/** The refusal a 409 answer carries in `error.details`, or undefined when it names none. */
function refusalOf(code: PublicationRefusal['code'], error: Record<string, unknown> | undefined) {
  const details = isRecord(error?.details) ? error.details : undefined
  const diagnostics = isRecord(details?.diagnostics) ? details.diagnostics : undefined
  const refusalId = diagnostics?.refusalId
  const reasonCode = details?.reasonCode
  if (
    typeof refusalId !== 'string' ||
    !REFUSAL_ID.test(refusalId) ||
    typeof reasonCode !== 'string' ||
    !REASON_CODE.test(reasonCode)
  )
    return undefined
  const refusedAt = diagnostics?.refusedAt
  return {
    code,
    refusalId,
    reasonCode,
    ...(typeof refusedAt === 'string' && Number.isFinite(Date.parse(refusedAt))
      ? { refusedAt }
      : {}),
  } satisfies PublicationRefusal
}

/**
 * Classifies a failed lead or child `publication-current` read (a `RelayLeadError` or a
 * `RelayDeviceError`). Only an outage asks again; a refusal, a 400 or a 403 is final, so a turn
 * never polls a publication that cannot happen.
 */
export function publicationReadOutcome(failure: FailedRead): PublicationReadOutcome {
  const status = typeof failure.status === 'number' ? failure.status : 0
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (
    status === 0 ||
    status === 408 ||
    status === 429 ||
    status >= 500 ||
    code === 'RELAY_DEVICE_OFFLINE'
  )
    return { state: 'retry' }
  if (status === 409 && (PUBLICATION_REFUSED_CODES as readonly string[]).includes(code)) {
    const refusal = refusalOf(code as PublicationRefusal['code'], answeredError(failure.answer))
    if (refusal) return { state: 'refused', refusal }
  }
  return { state: 'final', code, status }
}
