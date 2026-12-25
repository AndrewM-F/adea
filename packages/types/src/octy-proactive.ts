/**
 * What Octy says on its own in its main conversation (adea#446): the morning brief, a check-in
 * that found something, and a suggested task. Each is a message in the lead's own conversation from
 * a product sender (`octy.brief`, `octy.check_in`, `octy.suggestion`), sealed like any other body.
 * Its idempotency key names the occurrence (the brief's day, the check-in's run, the suggestion's
 * source item), so the same one is never posted twice, from any machine, and a suggestion the
 * person took down (deleted) stays away for a week before the same source may suggest it again.
 */

export const OCTY_PROACTIVE_KINDS = ['brief', 'check_in', 'suggestion'] as const
export type OctyProactiveKind = (typeof OCTY_PROACTIVE_KINDS)[number]

/** One occurrence: its kind, and the key that names it within the conversation. */
export type OctyProactiveRef = Readonly<{ kind: OctyProactiveKind; key: string }>

const PROACTIVE_KEY = /^[A-Za-z0-9._:-]{1,96}$/
const SENDER_PREFIX = 'octy.'

/** The occurrence a request names, or undefined when it is not a well-formed one. */
export function parseOctyProactive(value: unknown): OctyProactiveRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  if (Object.keys(candidate).toSorted().join() !== 'key,kind') return undefined
  if (!OCTY_PROACTIVE_KINDS.includes(candidate.kind as OctyProactiveKind)) return undefined
  if (typeof candidate.key !== 'string' || !PROACTIVE_KEY.test(candidate.key)) return undefined
  return { kind: candidate.kind as OctyProactiveKind, key: candidate.key }
}

/** The product sender an occurrence is posted as. */
export const octyProactiveSenderId = (kind: OctyProactiveKind): string => `${SENDER_PREFIX}${kind}`

/** The kind a product sender stands for, or undefined for any other sender. */
export function octyProactiveKindOf(systemId: string | undefined): OctyProactiveKind | undefined {
  if (!systemId?.startsWith(SENDER_PREFIX)) return undefined
  const kind = systemId.slice(SENDER_PREFIX.length)
  return OCTY_PROACTIVE_KINDS.includes(kind as OctyProactiveKind)
    ? (kind as OctyProactiveKind)
    : undefined
}

/** The message's idempotency key: one message per occurrence in a conversation. */
export const octyProactiveIdempotencyKey = (ref: OctyProactiveRef): string =>
  `octy-${ref.kind}:${ref.key}`

/** A suggested task, as Octy wrote it: what, why, and the first step it would take. */
export type OctySuggestion = Readonly<{
  title: string
  why: string
  firstStep?: string
}>

const SUGGESTION_TITLE_LIMIT = 200
const SUGGESTION_TEXT_LIMIT = 1000

/** The sealed text of a suggestion message. */
export function encodeOctySuggestion(suggestion: OctySuggestion): string {
  return JSON.stringify({
    title: suggestion.title.trim().slice(0, SUGGESTION_TITLE_LIMIT),
    why: suggestion.why.trim().slice(0, SUGGESTION_TEXT_LIMIT),
    ...(suggestion.firstStep?.trim()
      ? { firstStep: suggestion.firstStep.trim().slice(0, SUGGESTION_TEXT_LIMIT) }
      : {}),
  })
}

/** A suggestion message's opened text, or undefined when it is not one. */
export function decodeOctySuggestion(text: string | undefined): OctySuggestion | undefined {
  if (!text) return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.title !== 'string' || !candidate.title.trim()) return undefined
  if (typeof candidate.why !== 'string') return undefined
  if (candidate.firstStep !== undefined && typeof candidate.firstStep !== 'string') return undefined
  return {
    title: candidate.title.trim().slice(0, SUGGESTION_TITLE_LIMIT),
    why: candidate.why.trim().slice(0, SUGGESTION_TEXT_LIMIT),
    ...(typeof candidate.firstStep === 'string' && candidate.firstStep.trim()
      ? { firstStep: candidate.firstStep.trim().slice(0, SUGGESTION_TEXT_LIMIT) }
      : {}),
  }
}
