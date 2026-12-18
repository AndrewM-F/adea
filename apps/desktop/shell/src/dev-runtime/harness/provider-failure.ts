// Why a harness turn failed, in classes the host can act on (adea-ai/adea#420).
//
// A failed `turn.result` used to carry only the harness's words: an HTTP status, a usage window
// and its reset time were dropped, so a run stopped by a five-hour cap looked the same as one a
// crash ended. Each failed turn now carries one `RuntimeProviderFailure`:
// - `rate_limited`: the provider refused the request for now (an HTTP 429 or a gateway's
//   cooldown) with no subscription window behind it; `resetAt` when the provider named one;
// - `usage_limit`: a subscription window the harness reported as exhausted (Claude's five-hour or
//   weekly window, Codex's usage cap); `resetAt` only when every exhausted window named its reset,
//   and `scope` says whether only one model is parked or the whole account;
// - `auth_required`: the harness has no usable sign-in; signing in again is the fix;
// - `outcome_unknown`: the harness went away while the prompt was in flight, so nobody knows
//   whether the provider ran it; resending could run it twice;
// - `provider_error`: anything else the provider reported.
// Only what the harness itself reported is classified. Provider text that rides along is
// redacted (credentials in URLs, bearer tokens, key/token/secret values) and bounded.
//
// Portions adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.):
// - `packages/provider-core/src/server/failure.ts` at a4eb11a6 (redaction and bounds, and the
//   failure builder);
// - `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` at upstream main 0674346 (the
//   Claude result, retry and rate-limit classification, with a model's cooldown kept apart from
//   the account's reset).
// Rewritten as plain TypeScript; T3's `usage_limit` is split into `rate_limited` and
// `usage_limit`, and `auth_required` and `outcome_unknown` are Adea's own.
import type { DevErrorCode } from '../../../../../../packages/types/src/dev-runtime-errors'
import type {
  RuntimeProviderFailure,
  RuntimeProviderFailureClass,
} from '../../../../../../packages/types/src/dev-runtime-assistant'

type Json = Record<string, unknown>

const PROVIDER_FAILURE_CODE_MAX = 128
/** The latest reset this host accepts: about 285,616 years from 1970, as JavaScript dates allow. */
const MAX_DATE_MS = 8.64e15

/** The Dev error code each class reads as, so callers that know DevError need no new table. */
const DEV_ERROR_CODES: Readonly<Record<RuntimeProviderFailureClass, DevErrorCode>> = {
  rate_limited: 'rate_limited',
  usage_limit: 'limit_exceeded',
  auth_required: 'auth_required',
  outcome_unknown: 'delivery_ambiguous',
  provider_error: 'unavailable',
}

const CLASSES = new Set<string>(Object.keys(DEV_ERROR_CODES))

/**
 * The error a driver answers a prompt with when its harness process ends first. Compared by
 * identity, so a harness's own -32000 (ACP's "authentication required") is never mistaken for it.
 */
export const HARNESS_PROCESS_ENDED_ERROR: Readonly<{ code: number; message: string }> =
  Object.freeze({ code: -32000, message: 'the harness process ended' })

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function redactUrl(match: string): string {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? ''
  const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length)
  try {
    const url = new URL(candidate)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return `${url.toString()}${trailing}`
  } catch {
    return '[REDACTED_URL]'
  }
}

/**
 * Provider text with its credentials taken out: a URL's user, password, query and fragment,
 * bearer and basic tokens, key, token, secret and password values, and `sk-` keys. Control
 * characters become spaces.
 */
export function redactProviderText(value: string): string {
  return value
    .toWellFormed()
    .replace(/[\p{Cc}]/gu, (character) =>
      character === '\n' || character === '\t' ? character : ' '
    )
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, '$1 [REDACTED]')
    .replace(
      /(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu,
      '$1[REDACTED]$2'
    )
    .replace(
      /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      '$1[REDACTED]'
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED]')
    .trim()
}

/** Redacted text cut to `max` UTF-16 units on a grapheme boundary, with an ellipsis when cut. */
export function boundedProviderText(value: string, max: number): string {
  const redacted = redactProviderText(value)
  if (redacted.length <= max) return redacted
  const limit = Math.max(0, max - 1)
  let prefix = ''
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
    redacted
  )) {
    if (prefix.length + segment.length > limit) break
    prefix += segment
  }
  return `${prefix}…`
}

/** An instant as the wire's UTC timestamp, or undefined when it is not a real date. */
function isoAt(ms: number): string | undefined {
  return Number.isFinite(ms) && ms > 0 && ms < MAX_DATE_MS ? new Date(ms).toISOString() : undefined
}

/** Builds a failure; `resetAt` is kept only for the two limit classes and only when it parses. */
export function providerFailure(input: {
  readonly class: RuntimeProviderFailureClass
  readonly providerCode?: string | undefined
  readonly retryable?: boolean | undefined
  readonly resetAt?: string | undefined
  readonly scope?: 'model' | 'account' | undefined
}): RuntimeProviderFailure {
  const limit = input.class === 'rate_limited' || input.class === 'usage_limit'
  const resetAt =
    limit && input.resetAt !== undefined ? isoAt(Date.parse(input.resetAt)) : undefined
  const providerCode =
    input.providerCode === undefined
      ? undefined
      : boundedProviderText(input.providerCode, PROVIDER_FAILURE_CODE_MAX) || undefined
  return {
    class: input.class,
    code: DEV_ERROR_CODES[input.class],
    ...(providerCode !== undefined ? { providerCode } : {}),
    // A limit clears with time; a lost outcome, a sign-in or an unknown error does not by itself.
    retryable: input.retryable ?? limit,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(limit && input.scope !== undefined ? { scope: input.scope } : {}),
  }
}

/** Whether a value is a failure this module would build, before it is written to the log. */
export function isProviderFailure(value: unknown): value is RuntimeProviderFailure {
  if (!isRecord(value)) return false
  const known = new Set(['class', 'code', 'providerCode', 'retryable', 'resetAt', 'scope'])
  if (Object.keys(value).some((key) => !known.has(key))) return false
  const kind = value['class']
  if (typeof kind !== 'string' || !CLASSES.has(kind)) return false
  if (value['code'] !== DEV_ERROR_CODES[kind as RuntimeProviderFailureClass]) return false
  if (typeof value['retryable'] !== 'boolean') return false
  const code = value['providerCode']
  if (
    code !== undefined &&
    (typeof code !== 'string' || code.length === 0 || code.length > PROVIDER_FAILURE_CODE_MAX)
  )
    return false
  const limit = kind === 'rate_limited' || kind === 'usage_limit'
  const reset = value['resetAt']
  if (
    reset !== undefined &&
    (!limit || typeof reset !== 'string' || isoAt(Date.parse(reset)) !== reset)
  )
    return false
  const scope = value['scope']
  return scope === undefined || (limit && (scope === 'model' || scope === 'account'))
}

/** The failure of a prompt whose harness process ended before it answered. */
export function processEndedFailure(): RuntimeProviderFailure {
  return providerFailure({ class: 'outcome_unknown', providerCode: 'process_ended' })
}

/** Seconds in a provider's "(reset after 1h 2m 3s)" or "(retry after 45s)" cooldown text. */
function cooldownSeconds(match: RegExpExecArray | null): number | undefined {
  if (match === null) return undefined
  const seconds = Number(match[1] ?? 0) * 3_600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
  return seconds > 0 ? seconds : undefined
}

function cooldownResetAt(match: RegExpExecArray | null, nowMs: number): string | undefined {
  const seconds = cooldownSeconds(match)
  return seconds === undefined ? undefined : isoAt(nowMs + seconds * 1_000)
}

const COOLDOWN = /\((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/
// A gateway that answers Anthropic's 429 as its own 503 names its cooldown in the text.
const GATEWAY_COOLDOWN =
  /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/
// CLIProxyAPI parks one model's credentials; its own cooldown is the one that counts, never an
// upstream error it nests.
const MODEL_COOLDOWN_PREFIX = 'API Error: Request rejected (429) · All credentials for model '
const MODEL_COOLDOWN =
  /^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/
const MODEL_COOLDOWN_NESTED =
  /^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(last error: [\s\S]*\) \((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)$/

/** Claude's `resetsAt` (epoch seconds) as a UTC timestamp. */
function claudeResetAt(resetsAt: unknown): string | undefined {
  return typeof resetsAt === 'number' ? isoAt(resetsAt * 1_000) : undefined
}

/** What one Claude turn has said about its limits and sign-in so far. */
export type ClaudeLimitState = {
  /** Rejected window types, each with its reset (null when Claude named none). */
  rejected: Map<string, string | null>
  /** The window a blocked assistant message named, when it named one. */
  assistant: { type: string | null; resetAt: string | null } | undefined
  authFailed: boolean
}

export function newClaudeLimitState(): ClaudeLimitState {
  return { rejected: new Map(), assistant: undefined, authFailed: false }
}

function overageAllowed(info: Json): boolean {
  return (
    info['overageStatus'] === 'allowed' ||
    info['overageStatus'] === 'allowed_warning' ||
    info['isUsingOverage'] === true ||
    info['overageInUse'] === true
  )
}

/**
 * Reads what a Claude stream message says about the turn's limits: a `rate_limit_event` that
 * rejects or clears a window, or an assistant message Claude marked `rate_limit` or
 * `authentication_failed`. Every other message leaves the state as it was.
 */
export function observeClaudeMessage(state: ClaudeLimitState, message: unknown): void {
  if (!isRecord(message)) return
  if (message['type'] === 'rate_limit_event' && isRecord(message['rate_limit_info'])) {
    const info = message['rate_limit_info']
    const type = typeof info['rateLimitType'] === 'string' ? info['rateLimitType'] : 'unknown'
    if (info['status'] === 'rejected' && !overageAllowed(info))
      state.rejected.set(type, claudeResetAt(info['resetsAt']) ?? null)
    else if (
      info['status'] === 'allowed' ||
      info['status'] === 'allowed_warning' ||
      overageAllowed(info)
    )
      state.rejected.delete(type)
    return
  }
  if (message['type'] !== 'assistant' || typeof message['parent_tool_use_id'] === 'string') return
  const error = message['error']
  if (error === 'authentication_failed') state.authFailed = true
  if (error !== 'rate_limit') {
    state.assistant = undefined
    return
  }
  state.assistant = { type: null, resetAt: null }
  const params = message['api_error_params']
  const info =
    isRecord(params) && isRecord(params['rate_limit_info']) ? params['rate_limit_info'] : undefined
  if (info?.['status'] === 'rejected' && !overageAllowed(info))
    state.assistant = {
      type: typeof info['rateLimitType'] === 'string' ? info['rateLimitType'] : 'unknown',
      resetAt: claudeResetAt(info['resetsAt']) ?? null,
    }
}

/** Claude's own words for a failed result: its result text, or the first error it listed. */
export function claudeResultText(message: Json): string | undefined {
  if (message['subtype'] === 'success' || message['subtype'] === undefined)
    return typeof message['result'] === 'string' && message['result'].trim()
      ? message['result']
      : undefined
  const errors = Array.isArray(message['errors']) ? message['errors'] : []
  return errors.find(
    (error): error is string =>
      typeof error === 'string' && error.trim().length > 0 && !error.startsWith('[ede_diagnostic]')
  )
}

/**
 * The class of a failed Claude `result`, read with what the turn's messages said before it.
 * Undefined for a result that did not fail. The state is cleared for the next turn.
 */
export function claudeResultFailure(
  state: ClaudeLimitState,
  message: Json,
  nowMs: number
): RuntimeProviderFailure | undefined {
  const limits = [...state.rejected]
  const assistant = state.assistant
  const authFailed = state.authFailed
  state.rejected = new Map()
  state.assistant = undefined
  state.authFailed = false
  const subtype = typeof message['subtype'] === 'string' ? message['subtype'] : 'success'
  if (message['is_error'] !== true && subtype === 'success') return undefined
  const status =
    typeof message['api_error_status'] === 'number' && Number.isInteger(message['api_error_status'])
      ? message['api_error_status']
      : null
  const terminal =
    typeof message['terminal_reason'] === 'string' ? message['terminal_reason'] : null
  const text = typeof message['result'] === 'string' ? message['result'] : ''
  const providerCode =
    status !== null
      ? `api_error_${status}`
      : (terminal ?? (subtype === 'success' ? 'sdk_result_error' : subtype))

  // Claude also labels a 403 authentication_failed, but signing in again cannot grant access.
  if (status === 403)
    return providerFailure({ class: 'provider_error', providerCode, retryable: false })
  if (status === 401 || authFailed) return providerFailure({ class: 'auth_required', providerCode })

  if (assistant?.type != null && !limits.some(([type]) => type === assistant.type))
    limits.push([assistant.type, assistant.resetAt])
  const windowed =
    (limits.length > 0 || assistant !== undefined) &&
    (status === null || status === 429) &&
    (terminal === null || terminal === 'api_error' || terminal === 'blocking_limit')
  if (windowed && limits.length > 0) {
    // A model's own weekly window parks only that model; the account's windows park all of them.
    // The reset is unknown when any window named none, else the later of the two.
    let modelResetAt: string | undefined
    let accountResetAt: string | undefined
    let accountSeen = false
    for (const [type, time] of limits) {
      if (type === 'model' || type.startsWith('seven_day_')) {
        if (time && (!modelResetAt || time > modelResetAt)) modelResetAt = time
      } else {
        accountSeen = true
        if (time && (!accountResetAt || time > accountResetAt)) accountResetAt = time
      }
    }
    const unknown = limits.some(([, time]) => time === null)
    const modelWins =
      modelResetAt !== undefined && (!accountResetAt || modelResetAt > accountResetAt)
    return providerFailure({
      class: 'usage_limit',
      providerCode,
      resetAt: unknown ? undefined : modelWins ? modelResetAt : accountResetAt,
      scope: !accountSeen || modelWins ? 'model' : 'account',
    })
  }
  if (windowed)
    // Claude marked the reply rate-limited but named no window: a cooldown, not a used-up plan.
    return providerFailure({
      class: 'rate_limited',
      providerCode,
      resetAt: cooldownResetAt(COOLDOWN.exec(text), nowMs),
    })

  if (status === 503 && terminal === 'api_error') {
    const resetAt = cooldownResetAt(GATEWAY_COOLDOWN.exec(text), nowMs)
    if (resetAt !== undefined)
      return providerFailure({ class: 'rate_limited', providerCode: 'api_error_429', resetAt })
  }
  if (status === 429) {
    const scoped = text.startsWith(MODEL_COOLDOWN_PREFIX)
    const match = scoped
      ? (MODEL_COOLDOWN.exec(text) ?? MODEL_COOLDOWN_NESTED.exec(text))
      : COOLDOWN.exec(text)
    return providerFailure({
      class: 'rate_limited',
      providerCode,
      resetAt: cooldownResetAt(match, nowMs),
      ...(scoped ? { scope: 'model' as const } : {}),
    })
  }
  return providerFailure({
    class: 'provider_error',
    providerCode,
    // Overloaded and server errors pass; anything else fails the same way again.
    retryable: status !== null && status >= 500,
  })
}

/** The first key of an object, or the string itself: how Codex names its error kind. */
function errorKind(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (isRecord(value)) return Object.keys(value)[0]
  return undefined
}

function httpStatusOf(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined
  const detail = Object.values(value)[0]
  if (isRecord(detail) && typeof detail['httpStatusCode'] === 'number')
    return detail['httpStatusCode']
  return typeof value['httpStatusCode'] === 'number' ? value['httpStatusCode'] : undefined
}

/** A reset the error's data names: epoch seconds (`resetsAt`) or a timestamp (`resetAt`). */
function dataResetAt(data: Json | undefined): string | undefined {
  if (!data) return undefined
  if (typeof data['resetsAt'] === 'number') return claudeResetAt(data['resetsAt'])
  return typeof data['resetAt'] === 'string' ? isoAt(Date.parse(data['resetAt'])) : undefined
}

/**
 * The class of a JSON-RPC error an ACP harness (Codex, Gemini, OpenCode) answered a prompt with.
 * ACP's -32000 is "authentication required"; Codex names its usage cap and rate limit in the
 * error's data (`codexErrorInfo`) or, failing that, in its words.
 */
export function acpErrorFailure(error: unknown, nowMs: number): RuntimeProviderFailure {
  if (error === HARNESS_PROCESS_ENDED_ERROR) return processEndedFailure()
  const record = isRecord(error) ? error : {}
  const code =
    typeof record['code'] === 'number' && Number.isInteger(record['code'])
      ? record['code']
      : undefined
  const message = typeof record['message'] === 'string' ? record['message'] : ''
  const data = isRecord(record['data']) ? record['data'] : undefined
  const info = data?.['codexErrorInfo'] ?? data?.['errorInfo']
  const kind = errorKind(info)
  const status = httpStatusOf(info)
  const providerCode = kind ?? (code !== undefined ? `acp_${code}` : undefined)
  if (
    code === -32000 ||
    kind === 'unauthorized' ||
    /\b401\b|not (?:logged|signed) in\b/i.test(message)
  )
    return providerFailure({ class: 'auth_required', providerCode })
  if (kind === 'usageLimitExceeded' || /\busage limit\b/i.test(message))
    return providerFailure({ class: 'usage_limit', providerCode, resetAt: dataResetAt(data) })
  if (
    kind === 'rateLimitExceeded' ||
    status === 429 ||
    /\b429\b|\brate limit|too many requests/i.test(message)
  )
    return providerFailure({
      class: 'rate_limited',
      providerCode,
      resetAt: dataResetAt(data) ?? cooldownResetAt(COOLDOWN.exec(message), nowMs),
    })
  return providerFailure({
    class: 'provider_error',
    providerCode,
    retryable:
      kind === 'responseStreamDisconnected' ||
      kind === 'responseStreamConnectionFailed' ||
      kind === 'httpConnectionFailed' ||
      (status !== undefined && status >= 500),
  })
}
