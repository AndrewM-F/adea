import {
  ApiClientError,
  type AgentHqApiClient,
  type ApiLeadChildAllowance,
  type ApiLeadTurnMachineQueue,
  type ApiLeadTurnProgress,
  type ApiLeadTurnStatus,
  type ApiLeadTurnProgressResponse,
  type ApiLeadTurnResponse,
} from '@adea-ai/api-client'
import { leadPreparationShort } from '@adea-ai/api-client/lead-turn-observation'
import type {
  ApiModelFundingView,
  ApiModelFundingBinding,
} from '@adea-ai/api-client/model-connections'
import {
  LEAD_PROFILE_NOT_ON_DEVICE,
  LEAD_TURN_MACHINE_MISMATCH,
  LEAD_TURN_MESSAGE_CONFLICT,
} from '@adea-ai/types'
import { projectModelFunding, type ProjectedModelFunding } from './lead-model-state'
import {
  LEAD_TURN_EXPIRED_COPY,
  LEAD_TURN_NEW_ADMISSION_COPY,
  leadTurnMachineMismatchCopy,
  leadTurnMessageConflictCopy,
  leadTurnQueuedCopy,
  leadTurnQueueExpiredCopy,
} from './lead-turn-presentation'
import { LOCAL_MACHINE_ID, machineSelection, turnMachineName } from './machine-selection'
import { LEAD_PROFILE_NOT_ON_DEVICE_DETAIL } from './workspace-lead-setup'

export type LeadTurnScope = Readonly<{
  workspaceId: string
  channelId: string
  audienceEpoch: number
}>
export type LeadTurnView = Readonly<{
  turn: ApiLeadTurnStatus | null
  funding: ProjectedModelFunding | null
  loading: boolean
  busy: boolean
  /** The turn just moved, and its payer has not been read since: nothing to report about it yet. */
  payerUnread?: boolean
  cursor: number
  notice: string | null
  requiresNewAdmission: boolean
  /** Bounded reason of the last refused readiness check; held until the next check or turn change. */
  lastRefusal: string | null
  /** Until when the turn's prepare waits, queued, for its offline machine; absent when it doesn't. */
  machineQueuedUntil?: string | null
  /**
   * This computer's agent host did not answer the turn's prepare, so nothing ran. Kept while the
   * turn stays unprepared, until a prepare gets an answer.
   */
  hostUnreachable?: boolean
  /**
   * The machine left the run undecided because its model provider could not be reached (an
   * `unknown` status with cause `provider_error`). Kept until a later status says otherwise.
   */
  providerUnreachable?: boolean
  /** The machine gave no answer to the last payer read, so it is read again until it does. */
  payerUnanswered?: boolean
  /**
   * Why the last prepare left the turn unprepared, as a bounded code: the machine's own refusal
   * (`machineRefusal`), or this window's failure to reach it (`MACHINE_NOT_CONNECTED`, a relay
   * code). Adea's record says only "runtime unavailable", or nothing, so without this the turn read
   * "Model connection unavailable" whatever the cause (adea#454). Kept while the turn stays
   * unprepared, until a prepare gets an answer.
   */
  setupFailure?: string | null
}>
export type LeadTurnPort = Readonly<{
  latest: (scope: LeadTurnScope) => Promise<{ leadTurn: ApiLeadTurnStatus | null }>
  status: (scope: LeadTurnScope, intentId: string) => Promise<ApiLeadTurnResponse>
  progress: (
    scope: LeadTurnScope,
    intentId: string,
    cursor: number
  ) => Promise<ApiLeadTurnProgressResponse>
  prepare?: (scope: LeadTurnScope, intentId: string) => Promise<ApiLeadTurnResponse>
  /** With `dispatchId`, a poll of a running turn's payer: a ready read moments old may answer it. */
  funding: (
    scope: LeadTurnScope,
    binding: ApiModelFundingBinding,
    dispatchId?: string
  ) => Promise<{ funding: ApiModelFundingView }>
  start: (scope: LeadTurnScope, intentId: string) => Promise<ApiLeadTurnResponse>
  cancel: (scope: LeadTurnScope, intentId: string) => Promise<ApiLeadTurnResponse>
}>

export const emptyLeadTurnView = (turn: ApiLeadTurnStatus | null = null): LeadTurnView => ({
  turn,
  funding: null,
  loading: false,
  busy: false,
  cursor: 0,
  notice: null,
  requiresNewAdmission: false,
  lastRefusal: null,
  machineQueuedUntil: null,
  hostUnreachable: false,
  providerUnreachable: false,
  setupFailure: null,
})
/** A refusal is reported by the check that made it; a new admission result replaces it. */
const refusalOf = (turn: ApiLeadTurnStatus) =>
  turn.reasonCode === 'MODEL_NOT_READY' ? (turn.readinessReason ?? 'READINESS_UNAVAILABLE') : null
/** How long a ready payer read of a running turn answers the polls that follow it. */
const RUNNING_FUNDING_MS = 30_000

/** Repeated ticks render the same timestamps; keep only the last few parsed ones. */
const PARSED_TIMESTAMP_LIMIT = 32
const parsedTimestamps = new Map<string, number>()
function parseTimestamp(value: string): number {
  const cached = parsedTimestamps.get(value)
  if (cached !== undefined) return cached
  const parsed = Date.parse(value)
  if (parsedTimestamps.size >= PARSED_TIMESTAMP_LIMIT) {
    const oldest = parsedTimestamps.keys().next().value
    if (oldest !== undefined) parsedTimestamps.delete(oldest)
  }
  parsedTimestamps.set(value, parsed)
  return parsed
}

/**
 * `read`, asked at most every {@link RUNNING_FUNDING_MS} by the polls of one running turn: each
 * poll re-read a payer that a run keeps. Any other read (before a start, a prepared turn's) and
 * any answer but a ready, unexpired payer always goes through.
 */
export function runningTurnFunding(
  read: LeadTurnPort['funding'],
  now: () => number = Date.now
): LeadTurnPort['funding'] {
  let kept: Readonly<{ key: string; at: number; answer: { funding: ApiModelFundingView } }> | null =
    null
  return async (scope, binding, dispatchId) => {
    if (!dispatchId) return read(scope, binding)
    const key = JSON.stringify([
      scope.workspaceId,
      dispatchId,
      binding.executionId,
      binding.attemptId,
      binding.selectionRef,
      binding.selectionRevision,
    ])
    const at = now()
    if (kept?.key === key && at >= kept.at && at - kept.at < RUNNING_FUNDING_MS) {
      const { funding } = kept.answer
      // The controls read a disclosure again shortly before it lapses: that read goes through.
      if (
        funding.state === 'ready' &&
        parseTimestamp(funding.expiresAt) - at > FUNDING_REFRESH_MARGIN_MS + 1_000
      )
        return kept.answer
    }
    kept = null
    const answer = await read(scope, binding)
    if (answer.funding.state === 'ready') kept = { key, at, answer }
    return answer
  }
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null
/** A bounded code, as a refusal names it: never a sentence, a path or a provider's words. */
const REFUSAL_CODE = /^(?:[A-Z][A-Z0-9_]{2,63}|lead_[a-z_]{2,58})$/

/**
 * The code a refused lead step carries. A relay client names it as `code`; the desktop bridge
 * passes only the error's message on, so there the code is the whole message.
 */
export function leadRefusalCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  if (typeof error.code === 'string') return error.code
  return error instanceof Error && REFUSAL_CODE.test(error.message) ? error.message : undefined
}

/** The explicit states a refused step reads as, instead of the generic failure. */
export type LeadTurnRefusalState =
  | typeof LEAD_PROFILE_NOT_ON_DEVICE
  | typeof LEAD_TURN_MACHINE_MISMATCH
  | typeof LEAD_TURN_MESSAGE_CONFLICT

/**
 * The state a refused step reads as: the machine can't run the lead's pinned profile (see
 * relay-lead-turn's pin check), or Adea refused a step from a machine other than the one the turn
 * is bound to (409 `LEAD_TURN_MACHINE_MISMATCH`), or the machine already holds another turn for the
 * same message (its 409 `RELAY_MESSAGE_INTENT_CONFLICT`). The desktop bridge passes the code as the
 * error's message alone. Null for any other failure.
 */
export function leadTurnRefusalState(error: unknown): LeadTurnRefusalState | null {
  if (!isRecord(error)) return null
  const code = leadRefusalCode(error)
  if (code === LEAD_PROFILE_NOT_ON_DEVICE) return LEAD_PROFILE_NOT_ON_DEVICE
  if (
    code === LEAD_TURN_MACHINE_MISMATCH ||
    (code === 'LEAD_TURN_MACHINE_MISMATCH' && error.status === 409)
  )
    return LEAD_TURN_MACHINE_MISMATCH
  if (
    code === LEAD_TURN_MESSAGE_CONFLICT ||
    (code === 'RELAY_MESSAGE_INTENT_CONFLICT' && error.status === 409)
  )
    return LEAD_TURN_MESSAGE_CONFLICT
  return null
}
/** A call this computer's agent host never answered: it timed out, or nothing was listening. */
const HOST_UNANSWERED: ReadonlySet<string> = new Set([
  'RELAY_UNAVAILABLE',
  'RELAY_DEVICE_OFFLINE',
  'local_agent_unavailable',
])

/**
 * Whether a refused step means this computer's agent host did not answer. The desktop bridge
 * passes the host's refusal as the error's message; a relay client names it as `code`.
 */
export function leadTurnHostUnanswered(error: unknown): boolean {
  if (!isRecord(error)) return false
  const code =
    typeof error.code === 'string' ? error.code : error instanceof Error ? error.message : undefined
  return code !== undefined && HOST_UNANSWERED.has(code)
}

/** The machine gave no answer: as above, or a payer read, which says so as its readiness. */
const machineUnanswered = (error: unknown) =>
  leadTurnHostUnanswered(error) || leadRefusalCode(error) === 'READINESS_UNAVAILABLE'

/** An answer that reading the same turn again cannot change: it is not there, or not theirs. */
const leadTurnGone = (error: unknown) =>
  error instanceof ApiClientError && [403, 404, 410].includes(error.status)

/** A turn nothing has prepared or started yet. */
const unprepared = (turn: ApiLeadTurnStatus) => turn.state === 'blocked' && !turn.dispatchId

/** A prepared turn whose window passed before anything started it: only a new prepare helps it. */
const lapsedUnstarted = (turn: ApiLeadTurnStatus, now: number) =>
  turn.state === 'prepared' &&
  !turn.dispatchId &&
  /^prep_[a-f0-9]{32}$/.test(turn.preparationRef ?? '') &&
  parseTimestamp(turn.preparationExpiresAt ?? '') <= now

/** The machine no longer takes the preparation a start named; nothing was sent. */
const PREPARATION_STALE = 'PI_LEAD_FUNDING_CONFIRMATION_STALE'

/** A bounded upper-case code, such as `MACHINE_NOT_CONNECTED` or `PI_LEAD_UNAVAILABLE`. */
const SETUP_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

/**
 * How long a read of the turn, and a whole prepare, may take before the controller gives up on it
 * with a code. A step that never answered used to leave the view loading or busy for good: no
 * prepare ran, Review did nothing and no reason showed (adea#454, Dec 19 Mac run).
 */
export const LEAD_TURN_READ_TIMEOUT_MS = 30_000
export const LEAD_TURN_PREPARE_TIMEOUT_MS = 150_000

/** Refuses `work` with `{ code }` once `ms` pass; its own outcome is kept otherwise. */
function within<T>(code: string, ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms)
  })
  return Promise.race([work(), deadline]).finally(() => clearTimeout(timer))
}

/** A turn's status as its machine has it now, refused when the machine does not answer in time. */
export const readLeadTurnStatus = (
  client: Pick<AgentHqApiClient, 'getLeadTurnStatus'>,
  workspaceId: string,
  intentId: string
) =>
  within('LEAD_TURN_READ_TIMEOUT', LEAD_TURN_READ_TIMEOUT_MS, () =>
    client.getLeadTurnStatus(workspaceId, intentId)
  )

/**
 * Why a prepare that threw left the turn unprepared, as a bounded code: the error's own code when
 * it has one (a relay refusal, `MACHINE_NOT_CONNECTED`). Otherwise `PREPARE_FAILED`, followed by
 * what is known of the failure: its lower-case code, its HTTP status or its error class, such as
 * `PREPARE_FAILED_LEAD_TURN_CONFLICT_HTTP_409` (adea#454: a bare `PREPARE_FAILED` said nothing).
 * Never the error's text, which may carry a provider's or a server's words.
 */
export function leadTurnSetupFailure(error: unknown, prefix = 'PREPARE_FAILED'): string {
  const code = leadRefusalCode(error)
  if (code && SETUP_CODE.test(code)) return code
  const word =
    code && /^[A-Za-z][A-Za-z0-9_.-]{1,39}$/.test(code)
      ? code.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()
      : undefined
  const status =
    isRecord(error) && Number.isInteger(error.status) && (error.status as number) > 0
      ? `HTTP_${error.status as number}`
      : undefined
  const name =
    error instanceof Error && error.name !== 'Error' && /^[A-Za-z]{2,32}$/.test(error.name)
      ? error.name.toUpperCase()
      : undefined
  const detail = [word, status].filter(Boolean).join('_') || name
  return detail ? `${prefix}_${detail}`.slice(0, 64).replace(/_+$/, '') : prefix
}

/**
 * Whether the newest status among `events` says the model provider could not be reached; `held`
 * when the events carry no status.
 */
export function leadTurnProviderUnreachable(
  events: readonly ApiLeadTurnProgress[],
  held: boolean
): boolean {
  // Only the newest status event answers this; a long turn's earlier deltas never matter.
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type === 'status' && event.state)
      return event.state === 'unknown' && event.causeCode === 'provider_error'
  }
  return held
}

/**
 * The states a shown turn is re-read in, on the view's poll, because they still change on the
 * machine. `unknown` is one: an undecided run ends at its deadline (or on recovery), and before it
 * was left out, a turn that timed out kept reading "Unknown" until the chat was reopened (Mac
 * re-check on main ac929bbf, Nov 28).
 */
const followed = new Set([
  'dispatch_pending',
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'unknown',
])

/** Whether a turn in `state` is still re-read on the view's poll. */
export function leadTurnFollowed(state: ApiLeadTurnStatus['state'] | undefined): boolean {
  return followed.has(state ?? '')
}

/** How long a finished turn whose answer is not in the chat yet is still re-read. */
const ANSWER_OWED_MS = 2 * 60_000

/**
 * Whether a completed turn still owes its answer to the chat: saving it failed (a dropped
 * connection, say) and nothing refused it for good. Each read saves it again, so the view's poll
 * goes on for a short while instead of leaving the answer out until the chat is reopened.
 */
export function leadTurnAnswerOwed(turn: ApiLeadTurnStatus | null, now: number): boolean {
  if (turn?.state !== 'completed' || turn.publishedMessageId || turn.publicationRefusal)
    return false
  const since = now - parseTimestamp(turn.observedAt ?? '')
  return since < ANSWER_OWED_MS
}

const cancellable = new Set(['starting', 'running', 'awaiting_input', 'cancelling'])
const terminal = new Set(['completed', 'failed', 'cancelled', 'timed_out'])

/** Whether a turn has ended: completed, failed, cancelled or timed out. */
export function leadTurnEnded(turn: Pick<ApiLeadTurnStatus, 'state'> | null | undefined): boolean {
  return terminal.has(turn?.state ?? '')
}

/** The turn runs on this computer, whose agent host is the one that did not answer. */
const onThisComputer = (workspaceId: string) =>
  machineSelection(workspaceId)?.choice?.machine?.deviceId === LOCAL_MACHINE_ID

/** The chosen machine, by name, for a turn that waits for it. */
const chosenMachineName = (workspaceId: string) =>
  machineSelection(workspaceId)?.choice?.machine?.name ?? 'Your machine'

export function leadTurnCanCancel(view: Pick<LeadTurnView, 'turn' | 'busy'>): boolean {
  return !view.busy && cancellable.has(view.turn?.state ?? '')
}

/**
 * Whether the person can stop the shown turn. A run left undecided (its agent host died under it)
 * can be stopped too: it is not live, but the chat's next messages wait until it ends.
 */
export function leadTurnCanStop(view: Pick<LeadTurnView, 'turn' | 'busy'>): boolean {
  return (
    leadTurnCanCancel(view) ||
    (!view.busy && view.turn?.state === 'unknown' && Boolean(view.turn.dispatchId))
  )
}

/** Last validated preparation window: the same preparation is checked several times per tick. */
let lastPreparation: Readonly<{
  ref: string | undefined
  expiry: string | undefined
  parsed: number
}> | null = null

function preparationExpiry(turn: ApiLeadTurnStatus | null): number {
  const ref = turn?.preparationRef
  const expiry = turn?.preparationExpiresAt
  if (lastPreparation && lastPreparation.ref === ref && lastPreparation.expiry === expiry)
    return lastPreparation.parsed
  let parsed = Number.NaN
  if (
    /^prep_[a-f0-9]{32}$/.test(ref ?? '') &&
    expiry &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(expiry)
  ) {
    const value = parseTimestamp(expiry)
    if (
      Number.isFinite(value) &&
      new Date(value).toISOString().slice(0, 19) === expiry.slice(0, 19)
    )
      parsed = value
  }
  lastPreparation = { ref, expiry, parsed }
  return parsed
}

export function leadPreparationCurrent(turn: ApiLeadTurnStatus | null, now: number): boolean {
  const parsed = preparationExpiry(turn)
  return Number.isFinite(parsed) && parsed > now
}

/** Exact decimal dollars from integer microunits (1,000,000 microunits = USD 1). */
function usdFromMicrounits(microunits: number): string {
  const whole = Math.floor(microunits / 1_000_000).toLocaleString('en-US')
  const fraction = String(microunits % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '')
    .padEnd(2, '0')
  return `$${whole}.${fraction}`
}

/**
 * A lead plan has to name finite ceilings. One without a limit names a million dollars, far beyond
 * any turn, and that figure must never read as what a turn may cost.
 */
const NO_LIMIT_MICROUNITS = 100_000 * 1_000_000
const unlimitedAllowance = (allowance: Extract<ApiLeadChildAllowance, { state: 'stated' }>) =>
  allowance.maximumMicrounits >= NO_LIMIT_MICROUNITS

/** Display text for the child allowance. Absent means this control plane did not disclose one. */
export function leadChildAllowanceText(allowance: ApiLeadChildAllowance | undefined): string {
  if (!allowance) return 'Child allowance: not disclosed by this control plane.'
  if (allowance.state === 'not_stated') return 'Child allowance: not stated by the lead plan.'
  if (unlimitedAllowance(allowance)) return 'Child allowance: no limit.'
  const tokens = allowance.maximumTokens
  return `Child allowance: up to ${usdFromMicrounits(allowance.maximumMicrounits)} and ${tokens.toLocaleString('en-US')} ${tokens === 1 ? 'token' : 'tokens'} for child executions.`
}

/** The allowance as a short chip: "$5.00 · 200k tokens", "No limit", "No allowance set", "Allowance hidden". */
export function leadChildAllowanceChip(allowance: ApiLeadChildAllowance | undefined): string {
  if (!allowance) return 'Allowance hidden'
  if (allowance.state === 'not_stated') return 'No allowance set'
  if (unlimitedAllowance(allowance)) return 'No limit'
  const tokens = new Intl.NumberFormat('en-US', { notation: 'compact' })
    .format(allowance.maximumTokens)
    .toLowerCase()
  return `${usdFromMicrounits(allowance.maximumMicrounits)} · ${tokens} ${allowance.maximumTokens === 1 ? 'token' : 'tokens'}`
}

export function leadFundingBinding(
  turn: ApiLeadTurnStatus | null
): ApiModelFundingBinding | undefined {
  if (
    !turn?.executionId ||
    !turn.attemptId ||
    !turn.selectionRef ||
    turn.selectionRevision === undefined
  )
    return undefined
  return {
    executionId: turn.executionId,
    attemptId: turn.attemptId,
    selectionRef: turn.selectionRef,
    selectionRevision: turn.selectionRevision,
  }
}

const FUNDING_FIELDS = [
  'schemaVersion',
  'workspaceId',
  'executionId',
  'attemptId',
  'selectionRef',
  'selectionRevision',
  'state',
  'provider',
  'providerModel',
  'accountRef',
  'authKind',
  'fundingSource',
  'authorityRevision',
  'expiresAt',
] as const
const OWNER_FIELDS = ['ownerRef', 'kind', 'displayName', 'revision'] as const

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

type FundingSnapshot = Readonly<{
  kind: 'none' | 'record'
  keys: readonly string[]
  fields: readonly unknown[]
  ownerKeys: readonly string[] | null
  ownerFields: readonly unknown[] | null
  ownerValue: unknown
}>

type FundingProjectionCache = FundingSnapshot &
  Readonly<{
    workspaceId: string
    executionId: string
    attemptId: string
    selectionRef: string
    selectionRevision: number
    current: boolean
    result: ProjectedModelFunding
    expiresAt: number | null
    timeIndependent: boolean
  }>

/** Last funding projection: unchanged ticks reuse its result and identity. */
let lastFundingProjection: FundingProjectionCache | null = null

function fundingSnapshot(funding: ProjectedModelFunding | null): FundingSnapshot | null {
  if (!funding || typeof funding !== 'object' || Array.isArray(funding))
    return {
      kind: 'none',
      keys: [],
      fields: [],
      ownerKeys: null,
      ownerFields: null,
      ownerValue: undefined,
    }
  if (!isPlainRecord(funding)) return null
  const record = funding as unknown as Record<string, unknown>
  const owner = record.fundingOwner
  if (owner !== null && typeof owner === 'object' && !isPlainRecord(owner)) return null
  const keys = Object.keys(record)
  const fields = FUNDING_FIELDS.map((key) => record[key])
  if (!isPlainRecord(owner))
    return { kind: 'record', keys, fields, ownerKeys: null, ownerFields: null, ownerValue: owner }
  return {
    kind: 'record',
    keys,
    fields,
    ownerKeys: Object.keys(owner),
    ownerFields: OWNER_FIELDS.map((key) => owner[key]),
    ownerValue: undefined,
  }
}

function matchesFundingSnapshot(
  cached: FundingProjectionCache,
  funding: ProjectedModelFunding | null
): boolean {
  if (cached.kind === 'none')
    return !funding || typeof funding !== 'object' || Array.isArray(funding)
  if (!isPlainRecord(funding)) return false
  const record = funding as unknown as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== cached.keys.length) return false
  for (let index = 0; index < keys.length; index += 1)
    if (keys[index] !== cached.keys[index]) return false
  for (let index = 0; index < FUNDING_FIELDS.length; index += 1)
    if (record[FUNDING_FIELDS[index]] !== cached.fields[index]) return false
  const owner = record.fundingOwner
  if (cached.ownerKeys === null) return owner === cached.ownerValue
  if (!isPlainRecord(owner)) return false
  const ownerKeys = Object.keys(owner)
  if (ownerKeys.length !== cached.ownerKeys.length) return false
  for (let index = 0; index < ownerKeys.length; index += 1)
    if (ownerKeys[index] !== cached.ownerKeys[index]) return false
  for (let index = 0; index < OWNER_FIELDS.length; index += 1)
    if (owner[OWNER_FIELDS[index]] !== cached.ownerFields![index]) return false
  return true
}

function projectionTimeValid(cached: FundingProjectionCache, now: number): boolean {
  if (cached.result.state === 'ready')
    return Number.isFinite(now) && now >= 0 && cached.expiresAt !== null && now < cached.expiresAt
  if (cached.current !== true) return true
  if (!Number.isFinite(now) || now < 0) return false
  if (cached.timeIndependent) return true
  return cached.expiresAt !== null && now >= cached.expiresAt
}

/**
 * The payer a turn's controls show, or null when there is none to show. An ended turn
 * (completed, failed, cancelled or timed out) shows no payer at all: its payer is no longer read
 * (see the refresh below), so projecting the missing read reported "Payer authorization
 * unavailable" on every ended turn (row 2 of the 2026-11-27 Mac cert). A turn that still waits on
 * its payer keeps the controller's bounded block, and an unverified read still blocks. A turn
 * already under way was admitted with its payer: a read the app could not make right now is not a
 * block, so it shows no payer line, while a named reason still says itself. Neither is a payer that
 * is being read at this moment: every re-read used to flash "Payer authorization unavailable" and
 * take back the person's confirmation of the same payer. A turn that just started can read as ready
 * until its next read, so its payer is not reported before then either.
 */
export function leadTurnFunding(input: {
  workspaceId: string
  turn: ApiLeadTurnStatus | null
  funding: ProjectedModelFunding | null
  loading: boolean
  busy: boolean
  payerUnread?: boolean
  now: number
}): ProjectedModelFunding | null {
  const { turn } = input
  if (!turn || terminal.has(turn.state)) return null
  const executionId = turn.executionId
  const attemptId = turn.attemptId
  const selectionRef = turn.selectionRef
  const selectionRevision = turn.selectionRevision
  if (!executionId || !attemptId || !selectionRef || selectionRevision === undefined) return null
  // An expired preparation never asks who pays, so it has no payer to report.
  const preparationCurrent = turn.state !== 'prepared' || leadPreparationCurrent(turn, input.now)
  if (!preparationCurrent) return null
  const turnFollowed = leadTurnFollowed(turn.state)
  const current = turnFollowed || (!input.loading && !input.busy)
  // The controller already projected a block with its bounded reason; projecting it again
  // would discard that reason, and a block never needs a freshness proof.
  let projected: ProjectedModelFunding
  const cached = lastFundingProjection
  if (input.funding?.state === 'blocked') {
    projected = input.funding
  } else if (
    cached &&
    cached.workspaceId === input.workspaceId &&
    cached.executionId === executionId &&
    cached.attemptId === attemptId &&
    cached.selectionRef === selectionRef &&
    cached.selectionRevision === selectionRevision &&
    cached.current === current &&
    projectionTimeValid(cached, input.now) &&
    matchesFundingSnapshot(cached, input.funding)
  ) {
    projected = cached.result
  } else {
    const snapshot = fundingSnapshot(input.funding)
    projected = projectModelFunding(
      input.funding,
      { workspaceId: input.workspaceId, executionId, attemptId, selectionRef, selectionRevision },
      { current, now: input.now }
    )
    if (!snapshot || (current === true && (!Number.isFinite(input.now) || input.now < 0))) {
      lastFundingProjection = null
    } else {
      let expiresAt: number | null = null
      let timeIndependent = false
      if (projected.state === 'ready') {
        expiresAt = parseTimestamp(projected.expiresAt)
      } else if (current !== true || snapshot.kind === 'none') {
        timeIndependent = true
      } else {
        const expiry = (input.funding as Record<string, unknown>).expiresAt
        const candidate = typeof expiry === 'string' ? parseTimestamp(expiry) : Number.NaN
        if (Number.isFinite(candidate)) expiresAt = candidate
        else timeIndependent = true
      }
      lastFundingProjection = {
        workspaceId: input.workspaceId,
        executionId,
        attemptId,
        selectionRef,
        selectionRevision,
        current,
        ...snapshot,
        result: projected,
        expiresAt,
        timeIndependent,
      }
    }
  }
  if (
    (turnFollowed || input.loading || input.busy || input.payerUnread) &&
    projected.state === 'blocked' &&
    projected.reasonCode === 'READINESS_UNAVAILABLE'
  )
    return null
  return projected
}

/**
 * The last prepare this view asked for, or why it asked for none, for the console and the
 * diagnostics `adea-dev ui eval` reads (adea#454). `code` is bounded: a `PREPARE_SKIPPED_*` reason,
 * the setup failure the turn now reads as, `MACHINE_QUEUE_*`, `UNPREPARED_<reason>` or `PREPARED`.
 */
export type LeadTurnPrepareRecord = Readonly<{
  at: string
  intentId: string | null
  outcome: 'skipped' | 'resolved' | 'threw' | 'superseded'
  code: string
  turnState?: string
  reasonCode?: string | null
  machineQueue?: string | null
  machineRefusal?: string | null
  ms?: number
}>

/** What the last explicit start did: the step that ended it (prepare, payer re-read or start) and why. */
export type LeadTurnStartRecord = Readonly<{
  at: string
  intentId: string
  step: 'prepare' | 'funding' | 'start'
  code: string
  ms: number
}>

/** Why a prepare of the shown turn would not run now, as a bounded code; null when it would. */
export function leadTurnPrepareSkip(
  view: LeadTurnView,
  hasPort: boolean,
  now: number
): string | null {
  const turn = view.turn
  if (!turn) return 'PREPARE_SKIPPED_NO_TURN'
  if (view.busy) return 'PREPARE_SKIPPED_BUSY'
  if (view.loading) return 'PREPARE_SKIPPED_LOADING'
  if (!hasPort) return 'PREPARE_SKIPPED_NO_PORT'
  if (view.requiresNewAdmission) return 'PREPARE_SKIPPED_NEW_ADMISSION'
  if (turn.dispatchId) return 'PREPARE_SKIPPED_DISPATCHED'
  if (
    turn.state === 'prepared' &&
    !leadPreparationCurrent(turn, now) &&
    !lapsedUnstarted(turn, now)
  )
    return 'PREPARE_SKIPPED_PREPARATION_EXPIRED'
  if (turn.state !== 'blocked' && turn.state !== 'prepared')
    return `PREPARE_SKIPPED_STATE_${turn.state.toUpperCase()}`
  return null
}

/**
 * Adea's recorded reasons a prepare can answer with that say why the machine left the turn
 * unprepared. The refresh after the prepare reads Adea's plain record, which says only
 * `ADMISSION_SERVICE_UNAVAILABLE`, so the prepare's own reason is kept as the setup failure.
 */
const PREPARE_REASONS: ReadonlySet<string> = new Set([
  'AUTHORITY_CHANGED',
  'RUNTIME_UNAVAILABLE',
  'RUNTIME_RESPONSE_INVALID',
  'FUNDING_CONFIRMATION_REQUIRED',
])

/** A bounded code for a machine queue, such as `MACHINE_QUEUE_QUEUED_CONVERSATION`. */
const queueCode = (machineQueue: ApiLeadTurnMachineQueue) =>
  `MACHINE_QUEUE_${machineQueue.state}${'reason' in machineQueue && machineQueue.reason ? `_${machineQueue.reason}` : ''}`.toUpperCase()

/** What a turn whose status could not be read says. */
export const LEAD_TURN_READ_FAILED_COPY = 'Status unavailable. Draft kept.'
/** What a Start, or a Stop, that got no answer says. */
const START_FAILED_COPY = 'Couldn’t start this turn. Try again.'
const STOP_FAILED_COPY = 'Couldn’t stop this turn. Try again.'

/** The waits before a start asks for its payer again, after a read that failed at once. */
export const LEAD_TURN_START_WAITS_MS: readonly number[] = [1_000, 2_000]

/** Failed re-reads in a row before a turn already on show says its status is unavailable. */
const READ_FAILURES_SHOWN = 2

/** The longest wait before a turn whose reads keep failing is read again. */
const READ_AGAIN_MAX_MS = 30_000

/** Owns view state only. Canonical intent/execution/session authority stays on the server. */
export function createLeadTurnViewController(options: {
  scope: () => LeadTurnScope
  port: LeadTurnPort
  changed: (view: LeadTurnView) => void
  now?: () => number
  /** Overrides {@link LEAD_TURN_READ_TIMEOUT_MS} and {@link LEAD_TURN_PREPARE_TIMEOUT_MS}, for tests. */
  deadlines?: Readonly<{ readMs?: number; prepareMs?: number }>
  /** Overrides {@link LEAD_TURN_START_WAITS_MS}, for tests. */
  startWaitsMs?: readonly number[]
  /** Where this window would send a prepare (route, machine), logged beside each prepare. */
  describe?: () => Readonly<Record<string, unknown>>
}) {
  let generation = 0
  let view = emptyLeadTurnView()
  let lastPrepare: LeadTurnPrepareRecord | null = null
  /** The last read of the turn that failed: which step, and its bounded code. */
  let lastReadFailure: Readonly<{ at: string; step: string; code: string }> | null = null
  /** Failed re-reads in a row; one is not shown (see refresh). */
  let readFailures = 0
  /** When reading the turn again by itself is worth it; never, once it is known to be gone. */
  let readAgainAt = 0
  /** The last explicit start: which step ended it, and its bounded code (adea#454). */
  let lastStart: LeadTurnStartRecord | null = null
  const noteStart = (record: Omit<LeadTurnStartRecord, 'at'>) => {
    lastStart = { at: new Date(now()).toISOString(), ...record }
    console.info(`ADEA lead turn: start ${record.step} ${record.code}`, {
      workspaceId: options.scope().workspaceId,
      ...lastStart,
      ...options.describe?.(),
    })
  }
  /** Keeps the prepare's record and says it on the console, once per outcome. */
  const note = (record: Omit<LeadTurnPrepareRecord, 'at'>) => {
    lastPrepare = { at: new Date(now()).toISOString(), ...record }
    console.info(`ADEA lead turn: prepare ${record.outcome} ${record.code}`, {
      workspaceId: options.scope().workspaceId,
      ...lastPrepare,
      ...options.describe?.(),
    })
  }
  let disposed = false
  const now = options.now ?? Date.now
  const read = <T>(work: () => Promise<T>) =>
    within('LEAD_TURN_READ_TIMEOUT', options.deadlines?.readMs ?? LEAD_TURN_READ_TIMEOUT_MS, work)
  const update = (patch: Partial<LeadTurnView>) => {
    view = { ...view, ...patch }
    options.changed(view)
  }
  const capture = () => ({ ...options.scope(), generation })
  const current = (scope: ReturnType<typeof capture>) => {
    const active = options.scope()
    return (
      !disposed &&
      scope.generation === generation &&
      scope.workspaceId === active.workspaceId &&
      scope.channelId === active.channelId &&
      scope.audienceEpoch === active.audienceEpoch
    )
  }
  const accepts = (turn: ApiLeadTurnStatus, intentId: string) =>
    turn.schemaVersion === 'adea-lead-turn/v1' &&
    turn.intentId === intentId &&
    turn.messageId === view.turn?.messageId
  const finishAction = (scope: ReturnType<typeof capture>) => {
    if (current(scope)) update({ busy: false })
  }
  /** A status read does not repeat a refusal, so keep it only while the turn is still unprepared. */
  const carried = (turn: ApiLeadTurnStatus) =>
    refusalOf(turn) ?? (unprepared(turn) ? view.lastRefusal : null)
  const accept = (turn: ApiLeadTurnStatus, setupFailure: string | null = null) =>
    update({
      turn,
      funding: null,
      payerUnread: true,
      lastRefusal: refusalOf(turn),
      hostUnreachable: false,
      providerUnreachable: false,
      payerUnanswered: false,
      setupFailure: unprepared(turn) || lapsedUnstarted(turn, now()) ? setupFailure : null,
    })
  /** Whether the host's silence is still what the turn reads as: only while nothing prepared it. */
  const unreachableStill = (turn: ApiLeadTurnStatus) =>
    Boolean(view.hostUnreachable) && unprepared(turn)
  /** The machine the turn is bound to, by name, for a refusal that names it. */
  const boundMachine = (workspaceId: string) =>
    turnMachineName(view.turn?.runtimeNodeRefId, machineSelection(workspaceId)?.machines ?? []) ??
    'the machine it started on'
  /** Shows where the turn's prepare waits on its machine, or that the wait ended with nothing run. */
  const queue = (machineQueue: ApiLeadTurnMachineQueue | undefined) => {
    const workspaceId = options.scope().workspaceId
    if (!machineQueue) {
      if (view.machineQueuedUntil) update({ machineQueuedUntil: null, notice: null })
      return
    }
    // A follow-up held behind its conversation's earlier turn is re-read until it prepares; its
    // record says why it waits, and the machine is not offline.
    if (machineQueue.state === 'queued') {
      const { expiresAt, reason } = machineQueue
      update({
        machineQueuedUntil: expiresAt,
        notice:
          reason === 'conversation'
            ? null
            : leadTurnQueuedCopy(
                chosenMachineName(workspaceId),
                new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              ),
      })
    } else {
      update({
        machineQueuedUntil: null,
        notice: leadTurnQueueExpiredCopy(chosenMachineName(workspaceId)),
        // The browser forgets an expired command once it says so: the turn keeps the reason.
        setupFailure:
          view.turn && unprepared(view.turn) ? 'RELAY_INTENT_EXPIRED' : (view.setupFailure ?? null),
      })
    }
  }
  const fail = (error?: unknown, otherwise = LEAD_TURN_READ_FAILED_COPY) => {
    const refusal = leadTurnRefusalState(error)
    update({
      funding: null,
      // An explicit refusal says why nothing ran, never "unavailable".
      notice:
        refusal === LEAD_PROFILE_NOT_ON_DEVICE
          ? `${LEAD_PROFILE_NOT_ON_DEVICE_DETAIL} Your saved message and draft are preserved.`
          : refusal === LEAD_TURN_MACHINE_MISMATCH
            ? leadTurnMachineMismatchCopy(boundMachine(options.scope().workspaceId))
            : refusal === LEAD_TURN_MESSAGE_CONFLICT
              ? leadTurnMessageConflictCopy(chosenMachineName(options.scope().workspaceId))
              : otherwise,
    })
  }

  async function refresh() {
    if (view.loading || view.busy || disposed) return
    const scope = capture()
    // A read that keeps failing keeps saying so until one succeeds, instead of blinking off at
    // every re-read and on again when it fails (Dec 21 walk: "Status unavailable" flickered). A turn
    // queued for its machine keeps saying that too, until the read says where it waits now.
    update({
      loading: true,
      // A turn under way keeps its payer line; one still to start drops it until it is read again.
      funding: leadTurnFollowed(view.turn?.state) ? view.funding : null,
      notice:
        view.notice === LEAD_TURN_READ_FAILED_COPY ||
        view.notice === STOP_FAILED_COPY ||
        view.machineQueuedUntil
          ? view.notice
          : null,
    })
    // Which read failed, and how, for the console and the diagnostics (adea#454: a refresh after a
    // prepare read "Status unavailable" with no trace of why).
    let step = 'latest'
    const rejected = () => {
      lastReadFailure = { at: new Date(now()).toISOString(), step, code: `READ_REJECTED_${step}` }
      console.info(`ADEA lead turn: ${step} read answered another turn`, { ...lastReadFailure })
      fail()
    }
    try {
      if (!view.turn) {
        const result = await read(() => options.port.latest(scope))
        if (!current(scope)) return
        update({
          turn: result.leadTurn,
          cursor: 0,
          lastRefusal: result.leadTurn ? carried(result.leadTurn) : null,
        })
      }
      const turn = view.turn
      if (!turn) return
      step = 'status'
      const result = await read(() => options.port.status(scope, turn.intentId))
      if (!current(scope)) return
      if (!accepts(result.leadTurn, turn.intentId)) {
        rejected()
        return
      }
      update({
        turn: result.leadTurn,
        lastRefusal: carried(result.leadTurn),
        hostUnreachable: unreachableStill(result.leadTurn),
        setupFailure:
          unprepared(result.leadTurn) || lapsedUnstarted(result.leadTurn, now())
            ? (view.setupFailure ?? null)
            : null,
        // A turn that is no longer undecided no longer reads as stopped by its provider.
        providerUnreachable:
          Boolean(view.providerUnreachable) && result.leadTurn.state === 'unknown',
      })
      queue(result.machineQueue)
      // An ended turn's status is final, and says why its answer is missing; its progress does not,
      // and its machine may no longer answer for it.
      if (result.leadTurn.dispatchId && !terminal.has(result.leadTurn.state)) {
        step = 'progress'
        const progress = await read(() => options.port.progress(scope, turn.intentId, view.cursor))
        if (!current(scope)) return
        if (
          !accepts(progress.leadTurn, turn.intentId) ||
          !Number.isSafeInteger(progress.nextSequence) ||
          progress.nextSequence < view.cursor
        ) {
          rejected()
          return
        }
        update({
          turn: progress.leadTurn,
          cursor: progress.nextSequence,
          lastRefusal: carried(progress.leadTurn),
          providerUnreachable: leadTurnProviderUnreachable(
            progress.events,
            Boolean(view.providerUnreachable)
          ),
        })
      }
      const binding = leadFundingBinding(view.turn)
      // The payer shows while a turn is prepared or live. An ended turn has none to show, and its
      // machine may refuse to answer for it; a refused read used to fail the whole refresh, so a
      // stopped turn read "Status unavailable" over a clean ledger (adea#4, the 2026-11-27 cert).
      // A run its provider could not answer holds no permission to run or spend again, so it has
      // no payer to show either: its refused read hid the provider state for five minutes (Mac
      // cert G1, Nov 28).
      const providerStopped = view.turn?.state === 'unknown' && Boolean(view.providerUnreachable)
      if (
        binding &&
        !terminal.has(view.turn!.state) &&
        !providerStopped &&
        (view.turn?.state !== 'prepared' || leadPreparationCurrent(view.turn, now()))
      ) {
        step = 'funding'
        // The payer line is extra: the turn's status above is already read. A payer read the
        // machine refuses (a running turn whose disclosure has lapsed) shows no payer line, never
        // "Status unavailable" over a turn that is fine.
        try {
          const dispatchId = view.turn?.dispatchId
          const fundingResponse = await read(() => options.port.funding(scope, binding, dispatchId))
          if (!current(scope)) return
          const funding = projectModelFunding(
            fundingResponse.funding,
            { workspaceId: scope.workspaceId, ...binding },
            { current: true, now: now() }
          )
          update({ funding, payerUnread: false, payerUnanswered: false })
        } catch (error) {
          if (!current(scope)) return
          console.info('ADEA lead turn: funding read failed', {
            code: leadTurnSetupFailure(error, 'READ_FAILED'),
            workspaceId: scope.workspaceId,
            intentId: view.turn?.intentId ?? null,
          })
          update({
            funding: null,
            payerUnread: false,
            payerUnanswered: machineUnanswered(error),
          })
        }
      } else if (view.funding || view.payerUnanswered)
        update({ funding: null, payerUnanswered: false })
      readFailures = 0
      readAgainAt = 0
      if (
        view.notice === LEAD_TURN_READ_FAILED_COPY ||
        // The stop did arrive, or the turn ended by itself.
        (view.notice === STOP_FAILED_COPY &&
          (view.turn?.state === 'cancelling' || !leadTurnCanStop({ turn: view.turn, busy: false })))
      )
        update({ notice: null })
    } catch (error) {
      if (current(scope)) {
        if (view.payerUnread) update({ payerUnread: false })
        readFailures += 1
        readAgainAt =
          readFailures < READ_FAILURES_SHOWN
            ? 0
            : leadTurnGone(error)
              ? Number.POSITIVE_INFINITY
              : now() +
                Math.min(5_000 * 2 ** (readFailures - READ_FAILURES_SHOWN), READ_AGAIN_MAX_MS)
        lastReadFailure = {
          at: new Date(now()).toISOString(),
          step,
          code: leadTurnSetupFailure(error, 'READ_FAILED'),
        }
        console.info(`ADEA lead turn: ${step} read failed ${lastReadFailure.code}`, {
          workspaceId: scope.workspaceId,
          intentId: view.turn?.intentId ?? null,
          ...lastReadFailure,
        })
        // One failed re-read of a turn already on show is a blip: the last status stays until
        // the next read. A refusal, or a second failure in a row, says so.
        if (
          readFailures >= READ_FAILURES_SHOWN ||
          !view.turn ||
          leadTurnRefusalState(error) !== null
        )
          fail(error)
      }
    } finally {
      if (current(scope)) update({ loading: false })
    }
  }

  /** Prepares the shown turn. Resolves false when it was not tried (nothing to prepare, or busy). */
  async function prepare(): Promise<boolean> {
    const turn = view.turn
    const port = options.port.prepare
    const skip = leadTurnPrepareSkip(view, Boolean(port), now())
    if (skip || !turn || !port) {
      note({
        outcome: 'skipped',
        code: skip ?? 'PREPARE_SKIPPED_NO_TURN',
        intentId: turn?.intentId ?? null,
        turnState: turn?.state,
        reasonCode: turn?.reasonCode ?? null,
      })
      return false
    }
    const startedAt = now()
    const scope = capture()
    update({ busy: true, funding: null, notice: null, hostUnreachable: false, setupFailure: null })
    // An explicit refusal changes nothing on the machine; a refresh would only hide why.
    let refused = false
    try {
      const { leadTurn, machineQueue, machineRefusal } = await within(
        'PREPARE_TIMEOUT',
        options.deadlines?.prepareMs ?? LEAD_TURN_PREPARE_TIMEOUT_MS,
        () => port(scope, turn.intentId)
      )
      const outcome = {
        intentId: turn.intentId,
        turnState: leadTurn.state,
        reasonCode: leadTurn.reasonCode ?? null,
        machineQueue: machineQueue ? queueCode(machineQueue) : null,
        machineRefusal: machineRefusal ?? null,
        ms: now() - startedAt,
      }
      if (!current(scope)) {
        note({ ...outcome, outcome: 'superseded', code: 'PREPARE_SUPERSEDED' })
        return true
      }
      if (!accepts(leadTurn, turn.intentId)) {
        note({ ...outcome, outcome: 'resolved', code: 'PREPARE_ANSWER_REJECTED' })
        fail()
        return true
      }
      // An intent too old to send never reached the machine. Its notice goes with the refresh
      // below, so the turn keeps saying why, not "not handed to the machine" (adea#454).
      // A prepare that came back with the turn still unprepared and no reason (Adea's own "nothing
      // prepared it" reason, no refusal, nothing queued) says so, instead of reading as never tried.
      const unrecorded =
        !machineQueue &&
        unprepared(leadTurn) &&
        leadTurn.reasonCode === 'ADMISSION_SERVICE_UNAVAILABLE'
      // Any other reason the prepare answered with is kept too: the refresh below reads Adea's
      // plain record, which would hide it behind "didn't hand the turn to the machine" (adea#454).
      const reason = leadTurn.reasonCode
      // A host that keeps no window open for a turn it never started refuses to prepare it again
      // without saying why: the window that passed is the reason, and only sending again helps.
      const lapsed = lapsedUnstarted(turn, now()) && machineRefusal === 'PI_LEAD_UNAVAILABLE'
      const failure =
        (lapsed ? 'PI_LEAD_DEADLINE_EXPIRED' : machineRefusal) ??
        (machineQueue?.state === 'expired'
          ? 'RELAY_INTENT_EXPIRED'
          : unrecorded
            ? 'PREPARE_NOT_RECORDED'
            : !machineQueue && reason && PREPARE_REASONS.has(reason)
              ? reason
              : null)
      note({
        ...outcome,
        outcome: 'resolved',
        code: !unprepared(leadTurn)
          ? 'PREPARED'
          : (failure ?? outcome.machineQueue ?? `UNPREPARED_${reason ?? 'NO_REASON'}`),
      })
      accept(leadTurn, failure)
      queue(machineQueue)
    } catch (error) {
      note({
        outcome: 'threw',
        code: leadTurnRefusalState(error) ?? leadTurnSetupFailure(error),
        intentId: turn.intentId,
        ms: now() - startedAt,
      })
      // This computer's agent host did not answer: nothing ran and nothing went anywhere else. It
      // says so now, not after the settle wait, and a refresh would only hide why.
      if (leadTurnHostUnanswered(error) && onThisComputer(scope.workspaceId)) {
        refused = true
        if (current(scope)) update({ funding: null, notice: null, hostUnreachable: true })
        return true
      }
      refused = leadTurnRefusalState(error) !== null
      if (current(scope)) {
        fail(error)
        // The refresh below clears the notice; the turn keeps saying why it did not prepare.
        if (!refused) update({ setupFailure: leadTurnSetupFailure(error) })
      }
    } finally {
      finishAction(scope)
    }
    if (current(scope) && !refused) await refresh()
    return true
  }

  /**
   * The payer read a start begins with. It changes nothing, so while the machine reconnects it is
   * asked again instead of dropping the start the person asked for.
   */
  async function startFunding(
    scope: ReturnType<typeof capture>,
    binding: NonNullable<ReturnType<typeof leadFundingBinding>>
  ) {
    for (const waitMs of options.startWaitsMs ?? LEAD_TURN_START_WAITS_MS) {
      try {
        return await read(() => options.port.funding(scope, binding))
      } catch (error) {
        if (!current(scope) || !machineUnanswered(error)) throw error
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
        if (!current(scope)) throw error
      }
    }
    return read(() => options.port.funding(scope, binding))
  }

  /**
   * Starts the prepared turn with the payer the person confirmed. A preparation about to run out, or
   * one its machine no longer takes, is prepared again first: only the same payer goes on.
   */
  async function start(confirmedFunding: ApiModelFundingView) {
    const shown = view.turn
    const shownBinding = leadFundingBinding(shown)
    if (
      !shown ||
      !shownBinding ||
      view.busy ||
      view.loading ||
      view.requiresNewAdmission ||
      !leadPreparationCurrent(shown, now()) ||
      confirmedFunding.state !== 'ready' ||
      shown.availability !== 'available' ||
      shown.state !== 'prepared' ||
      shown.dispatchId ||
      terminal.has(shown.state)
    )
      return
    const scope = capture()
    const displayed = projectModelFunding(
      confirmedFunding,
      { workspaceId: scope.workspaceId, ...shownBinding },
      { current: true, now: now() }
    )
    if (displayed.state !== 'ready') return
    const { intentId } = shown
    update({ busy: true, notice: null })
    const startedAt = now()
    let step: LeadTurnStartRecord['step'] = 'funding'
    let lost: unknown
    const ended = (code: string) => noteStart({ intentId, step, code, ms: now() - startedAt })
    const renew = async (): Promise<boolean> => {
      step = 'prepare'
      const answer = await within(
        'PREPARE_TIMEOUT',
        options.deadlines?.prepareMs ?? LEAD_TURN_PREPARE_TIMEOUT_MS,
        () => options.port.prepare!(scope, intentId)
      )
      if (!current(scope)) {
        ended('START_SUPERSEDED')
        return false
      }
      if (!accepts(answer.leadTurn, intentId)) {
        ended('START_ANSWER_REJECTED')
        fail(undefined, START_FAILED_COPY)
        return false
      }
      accept(answer.leadTurn, answer.machineRefusal ?? null)
      queue(answer.machineQueue)
      if (
        !answer.machineRefusal &&
        !answer.machineQueue &&
        answer.leadTurn.state === 'prepared' &&
        answer.leadTurn.availability === 'available' &&
        leadPreparationCurrent(answer.leadTurn, now()) &&
        leadFundingBinding(answer.leadTurn)
      )
        return true
      ended(answer.machineRefusal ?? 'START_NOT_PREPARED')
      return false
    }
    try {
      if (options.port.prepare && leadPreparationShort(shown, now()) && !(await renew())) return
      for (let attempt = 0; ; attempt += 1) {
        step = 'funding'
        const turn = view.turn!
        const binding = leadFundingBinding(turn)!
        // Re-read the exact recorded payer before explicit start. Changed payer,
        // authorization, model, revision or expiry requires a new disclosure.
        const result = await startFunding(scope, binding)
        if (!current(scope)) return ended('START_SUPERSEDED')
        if (!leadPreparationCurrent(turn, now())) {
          ended('START_PREPARATION_EXPIRED')
          update({ funding: null, notice: LEAD_TURN_EXPIRED_COPY })
          return
        }
        const fresh = projectModelFunding(
          result.funding,
          { workspaceId: scope.workspaceId, ...binding },
          { current: true, now: now() }
        )
        const confirmed = turn === shown ? displayed : confirmedAgain(displayed, binding, fresh)
        if (fresh.state !== 'ready' || !sameFundingDisclosure(fresh, confirmed)) {
          ended(
            fresh.state !== 'ready'
              ? `START_FUNDING_${fresh.state.toUpperCase()}`
              : 'START_FUNDING_CHANGED'
          )
          update({
            funding: fresh,
            requiresNewAdmission: true,
            notice: LEAD_TURN_NEW_ADMISSION_COPY,
          })
          return
        }
        step = 'start'
        const started = await within(
          'START_TIMEOUT',
          options.deadlines?.prepareMs ?? LEAD_TURN_PREPARE_TIMEOUT_MS,
          () => options.port.start(scope, intentId)
        )
        if (!current(scope)) return ended('START_SUPERSEDED')
        if (!accepts(started.leadTurn, intentId)) {
          ended('START_ANSWER_REJECTED')
          fail(undefined, START_FAILED_COPY)
          return
        }
        // The machine said it did not start this one, so preparing it again cannot send it twice.
        if (
          attempt === 0 &&
          options.port.prepare &&
          !started.leadTurn.dispatchId &&
          started.machineRefusal === PREPARATION_STALE
        ) {
          if (!(await renew())) return
          continue
        }
        ended(
          started.leadTurn.dispatchId
            ? 'STARTED'
            : (started.machineRefusal ??
                `START_ANSWERED_${String(started.leadTurn.state).toUpperCase()}`)
        )
        accept(started.leadTurn, started.machineRefusal ?? null)
        // Another turn of the conversation went first: this one waits, and is read again until then.
        queue(started.machineQueue)
        return
      }
    } catch (error) {
      const refusal = leadTurnRefusalState(error)
      ended(refusal ?? leadTurnSetupFailure(error, 'START_FAILED'))
      // The machine may have started the turn though its answer never came back: the read below says.
      if (step === 'start' && refusal === null) {
        lost = error
        if (current(scope)) update({ funding: null, notice: null })
      } else if (current(scope)) fail(error, START_FAILED_COPY)
    } finally {
      finishAction(scope)
    }
    if (lost === undefined || !current(scope)) return
    await refresh()
    if (!current(scope) || view.turn?.state !== 'prepared') return
    // The read failed as well: whether the turn began is not known.
    if (readFailures > 0) {
      if (!view.notice) fail()
      return
    }
    // It did not. The payer just read stays, so the turn can be started again.
    if (!view.notice) {
      const { funding } = view
      fail(lost, START_FAILED_COPY)
      update({ funding })
    }
  }

  async function cancel() {
    const turn = view.turn
    if (!turn || !leadTurnCanStop(view)) return
    // A read already out answers with the turn as it was before the stop: it is dropped.
    generation += 1
    const scope = capture()
    update({ busy: true, loading: false, notice: null })
    try {
      const result = await read(() => options.port.cancel(scope, turn.intentId))
      if (!current(scope)) return
      if (!accepts(result.leadTurn, turn.intentId)) {
        fail(undefined, STOP_FAILED_COPY)
        return
      }
      accept(result.leadTurn)
    } catch (error) {
      if (current(scope)) fail(error, STOP_FAILED_COPY)
    } finally {
      finishAction(scope)
    }
  }

  return {
    get view() {
      return view
    },
    /** The last prepare asked for, or why none ran; null before the first. */
    get lastPrepare() {
      return lastPrepare
    },
    /** The last read of the turn that failed, by step and bounded code; null when none has. */
    get lastReadFailure() {
      return lastReadFailure
    },
    /** The last explicit start, by the step that ended it and a bounded code; null before one. */
    get lastStart() {
      return lastStart
    },
    /** Why a prepare would not run now, as a `PREPARE_SKIPPED_*` code; null when it would. */
    prepareSkip: () => leadTurnPrepareSkip(view, Boolean(options.port.prepare), now()),
    refresh,
    /**
     * Whether the turn may be read again by itself. Reads that keep failing come further and further
     * apart, and one that answered twice that the turn is not there (or not this person's) ends them.
     */
    readDue: () => now() >= readAgainAt,
    prepare,
    start,
    cancel,
    canCancel: () => leadTurnCanStop(view),
    reset: (turn: ApiLeadTurnStatus | null = null) => {
      generation += 1
      readFailures = 0
      readAgainAt = 0
      view = emptyLeadTurnView(turn)
      options.changed(view)
    },
    dispose: () => {
      disposed = true
      generation += 1
    },
  }
}

/**
 * When the payer window of a prepared turn closes: the turn's own preparation deadline, which is
 * how long Start works. The payer disclosure's expiry is only how long that read of it holds; it is
 * read again before then (`fundingRefreshAt`). Counting down to the disclosure read "2m left"
 * seconds after sending (Dec 21 walk) while the turn could still start for minutes.
 */
export function payerWindowEnd(
  turn: ApiLeadTurnStatus | null | undefined,
  funding: Readonly<{ expiresAt: string }> | null | undefined
): string | undefined {
  const preparation = turn?.preparationExpiresAt
  if (preparation && Number.isFinite(parseTimestamp(preparation))) return preparation
  return funding?.expiresAt
}

/** Read the payer disclosure again this long before it lapses, so the card never shows it lapsed. */
export const FUNDING_REFRESH_MARGIN_MS = 15_000

/**
 * When the shown payer disclosure should be read again: shortly before it lapses, if the turn's own
 * window outlasts it. Undefined when the turn's window ends first (nothing to read again for).
 */
export function fundingRefreshAt(
  turn: ApiLeadTurnStatus | null | undefined,
  funding: Readonly<{ expiresAt: string }> | null | undefined
): number | undefined {
  const disclosure = parseTimestamp(funding?.expiresAt ?? '')
  if (!Number.isFinite(disclosure)) return undefined
  const window = parseTimestamp(turn?.preparationExpiresAt ?? '')
  if (Number.isFinite(window) && window <= disclosure) return undefined
  return disclosure - FUNDING_REFRESH_MARGIN_MS
}

type ReadyFunding = Extract<ProjectedModelFunding, { state: 'ready' }>

/**
 * The payer a person confirmed, as a turn prepared again must state it. That turn has ids of its
 * own, and a machine's host ends its payer's reference with the preparation's grant
 * (`payer:<account>/<grant>`): only that ending may differ, and only for the same account.
 */
function confirmedAgain(
  displayed: ReadyFunding,
  binding: ApiModelFundingBinding,
  fresh: ProjectedModelFunding
): ReadyFunding {
  const account = `payer:${displayed.accountRef}/`
  const granted =
    fresh.state === 'ready' &&
    [displayed, fresh].every(
      ({ fundingOwner: { ownerRef } }) =>
        ownerRef.startsWith(account) && !ownerRef.slice(account.length).includes('/')
    )
  const { fundingOwner } = displayed
  return {
    ...displayed,
    ...binding,
    fundingOwner: granted
      ? { ...fundingOwner, ownerRef: fresh.fundingOwner.ownerRef }
      : fundingOwner,
  }
}

/**
 * Whether two payer disclosures name the same payer for the same turn: everything the person
 * confirmed (model, account, payer, authorization, revision) is the same, and only how long the
 * read holds differs. A read again of the same payer keeps the person's confirmation; any other
 * change still needs a new one.
 */
export function sameFundingDisclosure(left: unknown, right: unknown): boolean {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object')
    return left === right
  const { expiresAt: _left, ...leftRest } = left as Record<string, unknown>
  const { expiresAt: _right, ...rightRest } = right as Record<string, unknown>
  return JSON.stringify(leftRest) === JSON.stringify(rightRest)
}
